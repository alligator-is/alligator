package alligator

// Renewing the tokens of invitations (EL17, step 4c.6). Part of invites.go.

import (
	"bytes"
	"context"
	"encoding/hex"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

// ---------------------------------------------------------------------------
// Renewing (EL17, step 4c.6)

const (
	// InviteRenewMethod is node.invite.renew (ID 66, PLANUNG EL17, IR1).
	InviteRenewMethod = "node.invite.renew"
	// MethodInviteRenew is its ID (EL21).
	MethodInviteRenew = 66
	// InviteRenewRetry: at most one attempt per token and hour at B (EL17).
	InviteRenewRetry = time.Hour
	// InviteRenewCheck: how often a running node looks for due tokens.
	InviteRenewCheck = 10 * time.Minute
)

var inviteRenewDescribe = map[string]any{
	"desc": "renews the caller's token of an invitation in the last third of its validity",
	"args": map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "bytes", "opt": true, "desc": "token-ref"}}},
	"result": map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "bytes", "desc": "root-id"}, map[string]any{"t": "array", "desc": "token-result"},
		map[string]any{"t": "array", "items": map[string]any{"t": "bytes"}, "opt": true, "desc": "devices"}}},
}

// IsFreeMethod: methods every admitted peer may call without a right, the method checks the
// caller itself: node.nat.* (12.2), node.invite.renew (EL17), node.devices.revoke/lost and
// node.invite.gone (EL24, EL25), node.invite.changed (GR1), node.conn.hold (PLANUNG VM10), node.dht.info (DH17), node.key.sync
// (2.6).
func IsFreeMethod(name string) bool {
	switch name {
	case InviteRenewMethod, "node.devices.revoke", "node.devices.lost", "node.invite.gone", InviteChangedMethod, HoldName, DHTInfoName, KeySync:
		return true
	}
	return IsNatMethod(name)
}

// inviteRenewDue: is until − now at most a third of validS (EL17)?
func inviteRenewDue(until, validS, nowS uint64) bool {
	return until <= nowS || (until-nowS)*3 <= validS
}

// inviteRenewMethod is node.invite.renew [? token-ref] (EL17, PLANUNG IR1–IR4): for every
// admitted peer without a right, only on nodes with invite. The caller needs a redemption in
// a record that is not over, with the given token (or, without token-ref, the due one that
// ends first), and at most a third of valid-s left; otherwise 403 (no redemption, not due). Who names one that
// is not the last of its redemption gets the last: the answer was lost, or the groups were changed (PLANUNG GR1).
// With the token of another own device the caller gets one here (EL24, renewForDevice). Like $invite,
// the new token counts as presented.
func inviteRenewMethod(n *NodeSetup, id uint64, now func() time.Time) ServiceMethod {
	dir := filepath.Dir(n.Path)
	return ServiceMethod{Name: InviteRenewMethod, ID: id, Describe: inviteRenewDescribe, Handler: func(_ context.Context, q Request) (any, error) {
		var ref []byte
		if len(q.Args) > 1 {
			return nil, badRequest("[? token-ref]")
		}
		if len(q.Args) == 1 {
			b, ok := q.Args[0].([]byte)
			if !ok || len(b) != 16 {
				return nil, badRequest("[? token-ref]")
			}
			ref = b
		}
		root := n.InviteRoot
		if root == nil || q.Peer == "" {
			return nil, NewCallError(CodeForbidden, "no redemption")
		}
		n.mu.Lock()
		defer n.mu.Unlock()
		t := now()
		nowS := uint64(t.Unix())
		// without token-ref: the due redemption that ends first, else any (then 403 not due)
		var best *InviteRecord
		bi := -1
		better := func(r InviteRecord, i int) bool {
			if best == nil {
				return true
			}
			d, bd := r.Redeemed[i], best.Redeemed[bi]
			due, bdue := inviteRenewDue(d.Until, r.ValidS, nowS), inviteRenewDue(bd.Until, best.ValidS, nowS)
			return due && !bdue || due == bdue && d.Until < bd.Until
		}
		for _, r := range LoadInviteRecords(dir) {
			if i := redemptionOf(r, q.Peer, nowS, ref); i >= 0 && better(r, i) {
				r := r
				best, bi = &r, i
			}
		}
		answer := func(tok TokenBundle) (any, error) {
			if AddToken(n.Authorizer, []byte(q.Peer), tok) == "ok" && n.RPC.Access != nil && n.RPC.Access.Store != nil {
				_ = StorePut(n.RPC.Access.Store, tok)
			}
			if devices := ownDevices(dir, []byte(q.Peer)); len(devices) > 0 {
				return []any{root.ID, BundleValue(tok), devices[:min(len(devices), MaxInviteDevices)]}, nil
			}
			return []any{root.ID, BundleValue(tok)}, nil
		}
		if best == nil {
			// a token of another own device (EL24); one with changed groups goes first, for it is newer (GR1)
			if ref != nil {
				if waiting := changedFor(n, q.Peer, q.Conn); len(waiting) > 0 {
					return answer(waiting[0])
				}
				tok, err := renewForDevice(n, q.Peer, ref, t)
				if err != nil {
					return nil, err
				}
				return answer(tok)
			}
			return nil, NewCallError(CodeForbidden, "no redemption")
		}
		tokens := best.Redeemed[bi].Tokens
		if last := tokens[len(tokens)-1]; ref != nil && !bytes.Equal(TokenRef(last.Token), ref) {
			return answer(withRootKey(root, last))
		}
		tok, err := renewRedemption(n, *best, bi, false, t)
		if err != nil {
			return nil, err
		}
		return answer(tok)
	}}
}

// redemptionOf is the index of the redemption of peer in a record that is not over, with the token ref
// if one is given; -1: there is none.
func redemptionOf(r InviteRecord, peer PeerID, nowS uint64, ref []byte) int {
	return slices.IndexFunc(r.Redeemed, func(d InviteRedemption) bool {
		return bytes.Equal(d.Peer, []byte(peer)) && d.Until > nowS && len(d.Tokens) > 0 &&
			(ref == nil || slices.ContainsFunc(d.Tokens, func(t TokenBundle) bool { return bytes.Equal(TokenRef(t.Token), ref) }))
	})
}

// renewRedemption is a new token for the redemption i of the record r, with its groups, as far as the node
// still gives them, the same checks and a new expiry; the redemption keeps all that have not ended, so a
// revocation hits them. If it is not due yet: 403 not due, or with again its last token. Under n.mu, r as
// it is stored.
func renewRedemption(n *NodeSetup, r InviteRecord, i int, again bool, now time.Time) (TokenBundle, error) {
	root, d, nowS := n.InviteRoot, &r.Redeemed[i], uint64(now.Unix())
	last := d.Tokens[len(d.Tokens)-1]
	if !inviteRenewDue(d.Until, r.ValidS, nowS) {
		if again {
			return withRootKey(root, last), nil
		}
		return TokenBundle{}, NewCallError(CodeForbidden, "not due")
	}
	g := InviteGrant{Holder: d.Peer, Groups: inviteGroupsNow(n, redemptionGroups(r, *d)), ValidS: r.ValidS, Via: r.Via}
	if len(g.Groups) == 0 {
		return TokenBundle{}, NewCallError(CodeForbidden, "no redemption")
	}
	if !r.Anywhere {
		g.Node = []byte(n.Identity.PeerID)
	}
	issued, err := IssueInviteToken(root, g, now)
	if err != nil {
		return TokenBundle{}, err
	}
	tok := TokenBundle{Token: issued.Token, Seal: issued.Seal}
	if _, err := addRedemptionToken(n, d, tok, now); err != nil {
		return TokenBundle{}, err
	}
	d.Until = nowS + r.ValidS
	if err := SaveInviteRecord(filepath.Dir(n.Path), r); err != nil {
		return TokenBundle{}, err
	}
	if d.Groups != nil {
		refreshChanged(n)
	}
	if n.RPC.Audit != nil {
		Audit(n.RPC.Audit, "invite", d.Peer, "", "renew "+r.ID(), now)
	}
	return withRootKey(root, tok), nil
}

// withRootKey is a token of the invitation root as it is sent: in profile pq with the key of the root.
func withRootKey(root *RootKey, t TokenBundle) TokenBundle {
	if t.Seal != nil {
		t.RootPQKey = bytes.Clone(root.PQKey)
	}
	return t
}

// authorityText is the authority block of a token as text; String shows it first (Code leaves it
// out). Also from a timer (RenewHeldInvites), so guarded.
func authorityText(token []byte) (string, error) {
	return guarded(func() (string, error) {
		tok, err := biscuit.Unmarshal(token)
		if err != nil {
			return "", err
		}
		text, _, _ := strings.Cut(tok.String(), "blocks:")
		return text, nil
	})
}

// RenewHeldInvites renews own tokens of invitations at B (EL17, PLANUNG IR5, IR6): every
// token in held/ with held/<ref>.from (the inviting node and when the token came) whose
// remaining time is at most a third of the time it had, if a connection to that node is in
// conns; at most once per hour per token (attempts). The new token replaces the old one in
// held/ and is shown on the open connections. Returns how many were renewed.
func RenewHeldInvites(ctx context.Context, n *NodeSetup, conns []*RPCConn, attempts map[string]time.Time, now time.Time) int {
	return renewHeld(ctx, n, conns, attempts, now, "")
}

// renewHeld is RenewHeldInvites. With only, a node that says the groups were changed (PLANUNG GR1), it asks
// there for every token from it, whether due or not. One after the other: two at once would replace the same token.
func renewHeld(ctx context.Context, n *NodeSetup, conns []*RPCConn, attempts map[string]time.Time, now time.Time, only PeerID) int {
	n.renewing.Lock()
	defer n.renewing.Unlock()
	dir := HeldDir(n.Path)
	n.mu.Lock()
	held := slices.Clone(n.held)
	n.mu.Unlock()
	nowS := uint64(now.Unix())
	renewed := 0
	for _, b := range held {
		ref := TokenRef(b.Token)
		key := hex.EncodeToString(ref)
		from, ok := loadHeldFrom(dir, ref)
		rootID, ok2 := loadHeldRoot(dir, ref)
		if !ok || !ok2 || only != "" && from.Peer != only && inviterOf(from) != only {
			continue
		}
		exp, ok := tokenExpiry(b.Token)
		if !ok {
			continue
		}
		e := uint64(exp.Unix())
		if only == "" {
			if e <= nowS || e < from.At || !inviteRenewDue(e, e-from.At, nowS) {
				continue
			}
			if last, tried := attempts[key]; tried && now.Sub(last) < InviteRenewRetry {
				continue
			}
		}
		// first the inviting node, then its other own devices (EL24); a counter-token only who gave it
		group := fromGroup(from)
		if from.Back != "" {
			group = []PeerID{from.Peer}
		}
		var candidates []*RPCConn
		for _, p := range group {
			for _, c := range conns {
				if c.Peer == p && !Closed(c) && (only == "" || p == only) {
					candidates = append(candidates, c)
				}
			}
		}
		if len(candidates) == 0 {
			continue
		}
		if only == "" {
			attempts[key] = now
		}
		for _, c := range candidates {
			if renewHeldAt(ctx, n, c, ref, rootID, from, nowS) {
				delete(attempts, key)
				renewed++
				break
			}
		}
	}
	return renewed
}

// renewHeldAt asks one node for a new token (EL17, EL24); another own device of the inviting
// node issues with its own root. Refused or gone: false.
func renewHeldAt(ctx context.Context, n *NodeSetup, c *RPCConn, ref, rootID []byte, from heldFrom, nowS uint64) bool {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	v, err := Invoke(cctx, c, MethodInviteRenew, []any{ref})
	cancel()
	if err != nil {
		return false
	}
	a, isList := v.([]any)
	if !isList || len(a) < 2 || len(a) > 3 {
		return false
	}
	got, isBytes := a[0].([]byte)
	nb, isBundle := BundleFromValue(a[1])
	if !isBytes || !isBundle || c.Peer == from.Peer && !bytes.Equal(got, rootID) || CheckForeignToken(n.Authorizer, got, []byte(n.Identity.PeerID), nb) != "ok" {
		return false
	}
	var devices []PeerID
	if len(a) == 3 {
		devices = devicesArg(a[2])
	}
	next := heldFrom{Peer: c.Peer, At: nowS, Devices: devices, Lost: from.Lost, Key: from.Key, Guest: from.Guest, Settled: true}
	if p := inviterOf(from); p != c.Peer {
		next.Inviter = p
	}
	if from.Back != "" {
		next = heldFrom{Peer: from.Peer, At: nowS, Back: from.Back}
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	// this node has it already, perhaps for another invitation: then the asked one stays
	if slices.ContainsFunc(n.held, func(x TokenBundle) bool { return bytes.Equal(TokenRef(x.Token), TokenRef(nb.Token)) }) {
		return false
	}
	if _, err := keepInviteToken(n, got, nb, next); err != nil {
		return false
	}
	removeHeld(n, ref)
	refreshKnownPeers(n)
	presentHeld(n, nb, c)
	return true
}

// RenewInvites renews due tokens of invitations of a running node now (PLANUNG EL17, IR5,
// IR6); the node does it by itself every 10 minutes. now moves the clock (tests). Returns
// how many were renewed.
func RenewInvites(ctx context.Context, n *RunningNode, now time.Time) int {
	n.renewMu.Lock()
	defer n.renewMu.Unlock()
	if n.renewAttempts == nil {
		n.renewAttempts = map[string]time.Time{}
	}
	return RenewHeldInvites(ctx, n.Setup, n.Admin.Conns(), n.renewAttempts, now)
}
