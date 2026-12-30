package alligator

// Redeeming at A: $invite with its brakes and the invitation hook (EL9–EL12, EL14,
// step 4c.4). Part of invites.go.

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// Redeeming at A: $invite (EL9–EL12, step 4c.4)

// Brakes of $invite (EL11, SPEC 9.2): fixed, not in limits.
const (
	InviteFailures   = 5                // failed attempts per IPv4 address, IPv6 /64 or relay peer (a valid code still goes through, RF5, IW7) …
	InviteWindow     = 10 * time.Minute // … within this window, then 429 until it ends
	InviteConcurrent = 4                // redemptions at the same time in the node, and at each relay on its own
	InvitePerMinute  = 60               // attempts with a valid code per minute in the node, and at each relay on its own
	InviteArgsMax    = 32               // CBOR size of the arguments without back
	InviteArgsBack   = 12_288           // with back (token, seal and root-pq-key in profile pq)
	// InviteRefused is the one text of every refusal (EL10): no oracle.
	InviteRefused = "invite"
	// InviteTooMany is the text of 429 (EL11).
	InviteTooMany = "too many invite attempts"
)

// InviteBack is the counter-token of back (EL15, PLANUNG IC1): root ID of B's invitation
// root and the token.
type InviteBack struct {
	RootID []byte
	Bundle TokenBundle
}

// InviteArgs checks the arguments of $invite (EL10, EL11, IC1): [code: bstr .size 16, ? back:
// [root-id, token-result]]. The same messages in TS, Go and Rust (11.1).
func InviteArgs(args []any) (code []byte, back *InviteBack, err error) {
	if len(args) < 1 || len(args) > 2 {
		return nil, nil, badRequest("[code, ? back]")
	}
	limit := InviteArgsMax
	if len(args) > 1 {
		limit = InviteArgsBack
	}
	if raw, err := EncodeValue(args); err != nil || len(raw) > limit {
		return nil, nil, badRequest("arguments too large")
	}
	code, ok := args[0].([]byte)
	if !ok || len(code) != InviteCodeLen {
		return nil, nil, badRequest("code must be %d bytes", InviteCodeLen)
	}
	if len(args) == 1 {
		return code, nil, nil
	}
	if x, isList := args[1].([]any); isList && len(x) == 2 {
		if root, isBytes := x[0].([]byte); isBytes {
			if bundle, ok := BundleFromValue(x[1]); ok {
				return code, &InviteBack{RootID: root, Bundle: bundle}, nil
			}
		}
	}
	return nil, nil, badRequest("back must be [root-id, token-result]")
}

// inviteBrake: failed attempts per source; the share of the node and one of its own per relay
// (RF5).
type inviteBrake struct {
	mu     sync.Mutex
	fails  map[string]*inviteFails
	shares map[string]*inviteShare
}

func newInviteBrake() *inviteBrake {
	return &inviteBrake{fails: map[string]*inviteFails{}, shares: map[string]*inviteShare{}}
}

// sweepInviteBrake removes what brakes nothing any more (13.3): failed attempts whose window is
// over and shares without a running redemption whose minute is over. Whoever is braked now stays
// braked.
func sweepInviteBrake(b *inviteBrake, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	maps.DeleteFunc(b.fails, func(_ string, f *inviteFails) bool { return now.Sub(f.start) >= InviteWindow })
	maps.DeleteFunc(b.shares, func(_ string, s *inviteShare) bool { return s.running == 0 && now.Sub(s.minute) >= time.Minute })
}

// inviteShare: redemptions running and attempts in this minute.
type inviteShare struct {
	running int
	minute  time.Time
	count   int
}

type inviteFails struct {
	start time.Time
	n     int
}

// failed counts a failed attempt. Under b.mu.
func (b *inviteBrake) failed(from string, now time.Time) {
	if f := b.fails[from]; f != nil {
		f.n++
	} else {
		b.fails[from] = &inviteFails{start: now, n: 1}
	}
}

// enterInviteBrake lets an attempt pass or not (EL11, RF5, PLANUNG IW7). One with a valid code gets the
// share it runs in, whatever others behind its address have sent; one with a wrong code counts as failed
// at once, so that many at the same time are not more than InviteFailures either.
func enterInviteBrake(b *inviteBrake, from string, valid bool, now time.Time) (*inviteShare, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	f := b.fails[from]
	if f != nil && now.Sub(f.start) >= InviteWindow {
		delete(b.fails, from)
		f = nil
	}
	if !valid {
		if f != nil && f.n >= InviteFailures {
			return nil, false
		}
		b.failed(from, now)
		return nil, true
	}
	key := ""
	if strings.HasPrefix(from, "relay:") {
		key = from
	}
	s := b.shares[key]
	if s == nil {
		s = &inviteShare{}
		b.shares[key] = s
	}
	if s.running >= InviteConcurrent {
		return nil, false
	}
	if now.Sub(s.minute) >= time.Minute {
		s.minute, s.count = now, 0
	}
	if s.count >= InvitePerMinute {
		return nil, false
	}
	s.count++
	s.running++
	return s, true
}

// inviteGroupsNow are those of groups that invite.groups of node.json allows today (PLANUNG IW6).
func inviteGroupsNow(n *NodeSetup, groups []string) []string {
	var out []string
	for _, g := range groups {
		if n.Invite != nil && slices.Contains(n.Invite.Groups, g) {
			out = append(out, g)
		}
	}
	return out
}

// inviteRecordOf is the record of an invitation by its code hash; false if there is none.
func inviteRecordOf(dir, id string, hash []byte) (InviteRecord, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, InviteDir, id))
	if err != nil {
		return InviteRecord{}, false
	}
	r, err := DecodeInviteRecord(raw)
	return r, err == nil && subtle.ConstantTimeCompare(r.CodeHash, hash) == 1
}

// redeemedBy is what peer got for this invitation, as long as it is valid; otherwise nil.
func redeemedBy(r InviteRecord, peer PeerID, nowS uint64) *InviteRedemption {
	for i, x := range r.Redeemed {
		if bytes.Equal(x.Peer, []byte(peer)) && x.Until > nowS && len(x.Tokens) > 0 {
			return &r.Redeemed[i]
		}
	}
	return nil
}

// redeemable: would peer get a token for this code now, confirmation aside (RF5)? A used or
// expired one counts as wrong.
func redeemable(n *NodeSetup, id string, hash []byte, peer PeerID, now time.Time) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	r, ok := inviteRecordOf(filepath.Dir(n.Path), id, hash)
	nowS := uint64(now.Unix())
	return ok && (r.Expires > nowS && r.Uses > 0 || redeemedBy(r, peer, nowS) != nil)
}

// NewInviteHook is the handler of $invite for a node with invite (EL9–EL11, EL13–EL15, EL19):
// order arguments, brake, code hash, expiry, uses, excluded, back, confirmation, issue. The same
// peer gets its token again without a new use while the record exists. Record and tokens change
// under n.mu, so of two redemptions with uses 1 exactly one wins; the wait for a human runs
// outside, and after it the record is checked again. An invitation that somebody redeemed who is
// excluded from the network, or is to be, is closed: that one knows its text and could come back
// with a new key pair (2.6).
func NewInviteHook(n *NodeSetup, now func() time.Time) InviteHook {
	return newInviteHook(n, now, InviteConfirmWait)
}

func newInviteHook(n *NodeSetup, now func() time.Time, confirmWait time.Duration) InviteHook {
	dir := filepath.Dir(n.Path)
	br := n.brake
	log := func(peer PeerID, detail string) {
		if n.RPC.Audit != nil {
			Audit(n.RPC.Audit, "invite", []byte(peer), "", detail, now())
		}
	}
	// excluded from the network, or waiting for the next key to be: then only an invitation made after
	// that is for it (2.6). Under n.mu.
	out := func(r InviteRecord, p PeerID) bool {
		return IsExcluded(NodeRing(n.Keys), []byte(p)) || slices.ContainsFunc(n.KeyTodo.Peers, func(x KeyTodoPeer) bool {
			return x.State != KeyTodoDone && x.Peer == p && r.Created*1000 <= x.Since
		})
	}
	return func(ctx context.Context, q InviteQuery) (any, TokenBundle, error) {
		code, back, err := InviteArgs(q.Args)
		if err != nil {
			return nil, TokenBundle{}, err
		}
		t := now()
		hash := InviteCodeHash(code)
		id := hex.EncodeToString(hash[:8])
		// everyone behind an address or a relay is one source: the wrong codes of one must not lock
		// out the valid code of another, nor use up the share of the node (RF5, PLANUNG IW7)
		valid := redeemable(n, id, hash, q.Peer, t)
		share, ok := enterInviteBrake(br, q.From, valid, t)
		if !ok {
			log(q.Peer, "rate")
			return nil, TokenBundle{}, NewCallError(CodeTooMany, InviteTooMany)
		}
		if share != nil {
			defer func() {
				br.mu.Lock()
				share.running--
				br.mu.Unlock()
			}()
		}
		refuse := func(reason string) (any, TokenBundle, error) {
			if valid { // a wrong one was counted at once
				br.mu.Lock()
				br.failed(q.From, t)
				br.mu.Unlock()
			}
			log(q.Peer, reason)
			return nil, TokenBundle{}, NewCallError(CodeForbidden, InviteRefused)
		}
		root := n.InviteRoot
		// with the other own devices, so that B reaches them and takes their reports (EL23)
		result := func(b TokenBundle) (any, TokenBundle, error) {
			if b.Seal != nil {
				b.RootPQKey = bytes.Clone(root.PQKey)
			}
			if devices := ownDevices(dir, []byte(q.Peer)); len(devices) > 0 {
				return []any{root.ID, BundleValue(b), devices[:min(len(devices), MaxInviteDevices)]}, b, nil
			}
			return []any{root.ID, BundleValue(b)}, b, nil
		}
		// step checks under n.mu; wait is set when a human has to confirm first
		step := func(confirmed bool) (v any, tok TokenBundle, wait *InviteRecord, err error) {
			n.mu.Lock()
			defer n.mu.Unlock()
			r, ok := inviteRecordOf(dir, id, hash)
			if !ok {
				v, tok, err = refuse("unknown")
				return
			}
			nowS := uint64(now().Unix())
			// without the bit mutual, back is ignored (EL15)
			b := back
			if r.Flags&InviteMutual == 0 {
				b = nil
			}
			// an own device: the roots are swapped (EL23)
			device := r.Flags&InviteDevice != 0
			keep := func() error {
				if b == nil {
					return nil
				}
				if err := keepBack(n, b, id, q.Peer, nowS); err != nil {
					return err
				}
				if device {
					return addDevice(n, q.Peer, b.RootID, b.Bundle.RootPQKey)
				}
				return nil
			}
			if x := redeemedBy(r, q.Peer, nowS); x != nil {
				if err = keep(); err != nil {
					return
				}
				log(q.Peer, "ok "+id)
				v, tok, err = result(x.Tokens[len(x.Tokens)-1])
				return
			}
			switch {
			case r.Expires <= nowS:
				v, tok, err = refuse("expired " + id)
				return
			case r.Uses == 0:
				v, tok, err = refuse("used " + id)
				return
			case out(r, q.Peer) || slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return out(r, PeerID(x.Peer)) }):
				r.Uses = 0
				if err = SaveInviteRecord(dir, r); err == nil {
					v, tok, err = refuse("closed " + id)
				}
				return
			}
			// the groups may have been taken out of node.json since it was created
			groups := inviteGroupsNow(n, r.Groups)
			if len(groups) == 0 {
				v, tok, err = refuse("scope " + id)
				return
			}
			if b != nil {
				if err = checkBack(n, b); err != nil {
					return
				}
			}
			if device && b == nil {
				err = badRequest("device needs back")
				return
			}
			if r.Flags&InviteConfirm != 0 && !confirmed {
				return nil, TokenBundle{}, &r, nil
			}
			g := InviteGrant{Holder: []byte(q.Peer), Groups: groups, ValidS: r.ValidS}
			if !r.Anywhere {
				g.Node = []byte(n.Identity.PeerID)
			}
			issued, err := IssueInviteToken(root, g, time.Unix(int64(nowS), 0))
			if err != nil {
				return
			}
			tk := TokenBundle{Token: issued.Token, Seal: issued.Seal}
			r.Uses--
			r.Redeemed = append(r.Redeemed, InviteRedemption{Peer: []byte(q.Peer), Time: nowS, Until: nowS + r.ValidS, Tokens: []TokenBundle{tk}})
			if err = SaveInviteRecord(dir, r); err != nil {
				return
			}
			// somebody came into the network through this node: it never becomes a guest (2.6)
			if err = noteFounder(dir, &n.KeyTodo); err != nil {
				return
			}
			if err = keep(); err != nil {
				return
			}
			log(q.Peer, "ok "+id)
			v, tok, err = result(tk)
			return
		}
		v, tok, r, err := step(false)
		if r == nil {
			return v, tok, err
		}
		p := InvitePending{ID: id, Peer: q.Peer, Label: r.Label, Groups: r.Groups, Since: now()}
		if !n.waiting.wait(ctx, p, confirmWait) {
			return refuse("declined " + id)
		}
		v, tok, r, err = step(true)
		if r != nil {
			return refuse("declined " + id)
		}
		return v, tok, err
	}
}

// checkBack checks back like admin.tokens.put with a root ID (EL15, EL16): holder = A.
func checkBack(n *NodeSetup, b *InviteBack) error {
	if r := CheckForeignToken(n.Authorizer, b.RootID, []byte(n.Identity.PeerID), b.Bundle); r != "ok" {
		return badRequest("back rejected: %s", r)
	}
	return nil
}

// keepBack keeps the checked counter-token of peer in held/ with .root (EL15), one per redemption: a new
// one takes the place of the one before. .from binds it to the peer that gave it, so that it takes nobody
// else's place among the 8 of a connection (PLANUNG IW3). One that is there already for another reason
// stays as it is. Under n.mu.
func keepBack(n *NodeSetup, b *InviteBack, id string, peer PeerID, nowS uint64) error {
	if err := checkBack(n, b); err != nil {
		return err
	}
	dir := HeldDir(n.Path)
	ref := TokenRef(b.Bundle.Token)
	is := func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), ref) }
	if bound, _ := loadHeldFrom(dir, ref); bound.Back == "" && slices.ContainsFunc(n.held, is) {
		return nil
	}
	for _, x := range n.held {
		if is(x) {
			continue
		}
		old := TokenRef(x.Token)
		if f, ok := loadHeldFrom(dir, old); ok && f.Back == id && f.Peer == peer {
			removeHeld(n, old)
		}
	}
	_, err := keepInviteToken(n, b.RootID, b.Bundle, heldFrom{Peer: peer, At: nowS, Back: id})
	return err
}

// revokeRedemptions revokes the tokens of the redemptions `which` of a record with the
// invitation root (EL18): one entry per token (seq after the highest of the root, until =
// expiry of the redemption), taken over at once, then the redemptions leave the record and the
// invitation is closed: who was revoked still knows the code, and a new peer ID costs nothing
// (PLANUNG IW4). Returns the number of entries. Under n.mu.
func revokeRedemptions(n *NodeSetup, r *InviteRecord, which func(InviteRedemption) bool) (int, error) {
	if n.InviteRoot == nil || n.RPC.Revocations == nil {
		return 0, nil
	}
	count := 0
	if slices.ContainsFunc(r.Redeemed, which) {
		r.Uses = 0
	}
	var keep []InviteRedemption
	for _, x := range r.Redeemed {
		if !which(x) {
			keep = append(keep, x)
			continue
		}
		k, err := revokeTokens(n, x.Tokens, x.Until, time.Now())
		count += k
		if err != nil {
			return count, err
		}
	}
	if len(keep) < len(r.Redeemed) {
		r.Uses = 0
	}
	r.Redeemed = keep
	return count, nil
}

// revokeTokens revokes these tokens of the invitation root at once, those that are not revoked yet: one entry
// each (seq after the highest of the root, until as given). Returns the number of entries. Under n.mu.
func revokeTokens(n *NodeSetup, tokens []TokenBundle, until uint64, now time.Time) (int, error) {
	root, store := n.InviteRoot, n.RPC.Revocations
	if root == nil || store == nil || len(tokens) == 0 {
		return 0, nil
	}
	known := RevokedIDs(store)
	_, seq, _ := RevocationsSince(store, root.ID, 0)
	count := 0
	for _, t := range tokens {
		ids, err := TokenRevocationIDs(t.Token)
		if err != nil || len(ids) == 0 || hasID(known, ids[0]) {
			continue
		}
		seq++
		entry, err := SignRevocation(root, seq, ids[0], until)
		if err != nil {
			return count, err
		}
		if res, rev := AddRevocation(store, entry, now); res == "ok" {
			RevokeBy(n.Authorizer, revokedBy([]Revocation{rev}))
		}
		count++
	}
	return count, nil
}

// storeInviteRecord writes the record back, or deletes it when it is done (EL19).
func storeInviteRecord(dir string, r InviteRecord, now time.Time) error {
	if InviteRecordDone(r, now) {
		err := os.Remove(filepath.Join(dir, InviteDir, r.ID()))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	return SaveInviteRecord(dir, r)
}

// inviteRedemptionsOf: the peer's redemptions for admin.privacy.export (EL19):
// {id, label, time, until, ? groups}.
func inviteRedemptionsOf(dir string, peer []byte) []any {
	out := []any{}
	for _, r := range LoadInviteRecords(dir) {
		for _, x := range r.Redeemed {
			if bytes.Equal(x.Peer, peer) {
				e := map[string]any{"id": r.ID(), "label": textOrNil(r.Label), "time": x.Time, "until": x.Until}
				if x.Groups != nil {
					e["groups"] = namesValue(x.Groups)
				}
				out = append(out, e)
			}
		}
	}
	return out
}

// forgetInviteRedemptions: deletion for admin.privacy.delete (EL19); the peer's redemptions
// leave the records, their tokens are revoked first; with via also all that were renewed for this
// own device (EL24), and with of only those renewed for that one (PLANUNG GR1). Returns the number of
// redemptions and of revocations. Under n.mu.
func forgetInviteRedemptions(n *NodeSetup, peer []byte, via bool, of []byte) (found, revoked int, err error) {
	dir := filepath.Dir(n.Path)
	defer func() {
		if found > 0 {
			refreshChanged(n)
		}
	}()
	for _, r := range LoadInviteRecords(dir) {
		if of != nil && !renewedFor(r, of) {
			continue
		}
		all := via && renewedFor(r, peer)
		its := func(x InviteRedemption) bool { return all || bytes.Equal(x.Peer, peer) }
		k := 0
		for _, x := range r.Redeemed {
			if its(x) {
				k++
			}
		}
		if k == 0 {
			continue
		}
		found += k
		count, err := revokeRedemptions(n, &r, its)
		revoked += count
		if err != nil {
			return found, revoked, err
		}
		if err := storeInviteRecord(dir, r, time.Now()); err != nil {
			return found, revoked, err
		}
	}
	return found, revoked, nil
}
