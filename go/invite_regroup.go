package alligator

// Other groups for a single redemption (SPEC 2, PLANUNG GR1): admin.invites.regroup at the inviting node A,
// and node.invite.changed, with which A tells the peer B to ask for its new token. Same behaviour as
// js/src/invite-regroup.ts and rust/src/invite_regroup.rs.

import (
	"bytes"
	"context"
	"encoding/hex"
	"path/filepath"
	"slices"
	"time"
)

const (
	// InviteChangedMethod is node.invite.changed (ID 98): A tells B that its groups were changed.
	InviteChangedMethod = "node.invite.changed"
	// MaxRedemptionTokens: so many tokens a redemption keeps; an older one that still holds is revoked.
	MaxRedemptionTokens = 4
)

// regrouped is what regroupRedemption did: the number of revocation entries, whether something is different,
// and whether a group was taken away.
type regrouped struct {
	count          int
	changed, taken bool
}

// regroupArg reads the groups for regroupRedemption: 1 to 4 names, none twice, each in invite.groups.
func regroupArg(n *NodeSetup, v any) ([]string, error) {
	if n.Invite == nil || n.InviteRoot == nil {
		return nil, badRequest("invitations are off (no invite in node.json)")
	}
	list, ok := v.([]any)
	if !ok || len(list) == 0 || len(list) > MaxInviteGroups {
		return nil, badRequest("args[2]: 1 to %d groups", MaxInviteGroups)
	}
	var groups []string
	for i, x := range list {
		g, ok := x.(string)
		switch {
		case !ok || g == "" || !namePattern.MatchString(g):
			return nil, badRequest("args[2][%d]: not a valid group name", i)
		case slices.Contains(groups, g):
			return nil, badRequest("args[2][%d]: duplicate", i)
		case !slices.Contains(n.Invite.Groups, g):
			return nil, badRequest("args[2][%d]: scope", i)
		}
		groups = append(groups, g)
	}
	return groups, nil
}

// regroupRedemption gives the running redemption of peer in the record r these groups, from regroupArg: a new
// token, which counts here at once. If a group is taken away, all tokens before it are revoked first and the
// invitation is closed, for the peer knows its text. If the new token cannot be kept afterwards, the peer has
// none, never the old rights. Under n.mu, r as it is stored.
func regroupRedemption(n *NodeSetup, r InviteRecord, peer []byte, groups []string, conns []*RPCConn, now time.Time) (regrouped, error) {
	dir, nowS := filepath.Dir(n.Path), uint64(now.Unix())
	i := redemptionOf(r, PeerID(peer), nowS, nil)
	if i < 0 {
		return regrouped{}, NewCallError(CodeNotFound, "peer has no running redemption")
	}
	if len(r.Via) > 0 {
		return regrouped{}, badRequest("renewed for another device: change it there")
	}
	if r.Flags&InviteDevice != 0 || slices.ContainsFunc(LoadInviteDevices(dir).Devices, func(x OwnDevice) bool { return !x.Lost && bytes.Equal(x.Peer, peer) }) {
		return regrouped{}, badRequest("an own device has all groups")
	}
	d := &r.Redeemed[i]
	before := redemptionGroups(r, *d)
	taken := slices.ContainsFunc(before, func(g string) bool { return !slices.Contains(groups, g) })
	if !taken && len(groups) == len(before) {
		return regrouped{}, nil
	}
	g := InviteGrant{Holder: peer, Groups: groups, ValidS: r.ValidS}
	if !r.Anywhere {
		g.Node = []byte(n.Identity.PeerID)
	}
	issued, err := IssueInviteToken(n.InviteRoot, g, now)
	if err != nil {
		return regrouped{}, err
	}
	out := regrouped{changed: true, taken: taken}
	if taken {
		if out.count, err = revokeTokens(n, d.Tokens, d.Until, now); err != nil {
			return out, err
		}
		r.Uses = 0
	}
	old, err := addRedemptionToken(n, d, TokenBundle{Token: issued.Token, Seal: issued.Seal}, now)
	out.count += old
	if err != nil {
		return out, err
	}
	d.Until, d.Groups = nowS+r.ValidS, groups
	if err := SaveInviteRecord(dir, r); err != nil {
		return out, err
	}
	if n.RPC.Audit != nil {
		Audit(n.RPC.Audit, "invite", peer, "", "regroup "+r.ID(), now)
	}
	refreshChanged(n)
	if slices.ContainsFunc(conns, func(c *RPCConn) bool { return !Closed(c) && string(c.Peer) == string(peer) }) {
		tok := withRootKey(n.InviteRoot, d.Tokens[len(d.Tokens)-1])
		if AddToken(n.Authorizer, peer, tok) == "ok" && n.RPC.Access != nil && n.RPC.Access.Store != nil {
			_ = StorePut(n.RPC.Access.Store, tok)
		}
	}
	return out, nil
}

// addRedemptionToken gives a redemption a new token (EL17): it keeps those that have not ended, so that a
// revocation hits them all. Returns the number of revocation entries for older ones, of which there were too
// many. Under n.mu.
func addRedemptionToken(n *NodeSetup, d *InviteRedemption, tok TokenBundle, now time.Time) (int, error) {
	var left []TokenBundle
	for _, t := range d.Tokens {
		if end, ok := TokenEndOf(t.Token); !ok || end > now.Unix() {
			left = append(left, t)
		}
	}
	over := max(0, len(left)+1-MaxRedemptionTokens)
	d.Tokens = append(slices.Clone(left[over:]), tok)
	return revokeTokens(n, left[:over], d.Until, now)
}

// refreshChanged reads from the records whose groups were changed here: the last token of such a redemption
// counts as shown on every connection of its peer (8.10), for with the revoked one it could not come and
// fetch it. Under n.mu.
func refreshChanged(n *NodeSetup) {
	a := n.RPC.Access
	if a == nil || n.InviteRoot == nil {
		return
	}
	changed, now := map[string][]TokenBundle{}, uint64(time.Now().Unix())
	for _, r := range LoadInviteRecords(filepath.Dir(n.Path)) {
		for _, d := range r.Redeemed {
			if len(d.Groups) > 0 && d.Until > now && len(d.Tokens) > 0 {
				key := hex.EncodeToString(d.Peer)
				changed[key] = append(changed[key], withRootKey(n.InviteRoot, d.Tokens[len(d.Tokens)-1]))
			}
		}
	}
	a.mu.Lock()
	a.changed = changed
	a.mu.Unlock()
}

// changedTokens are the last tokens of the redemptions of peer whose groups were changed here (GR1).
func changedTokens(a *Access, peer []byte) []TokenBundle {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.changed[hex.EncodeToString(peer)]
}

// changedFor: the tokens with changed groups that peer has not named in the HELLO of this connection.
func changedFor(n *NodeSetup, peer PeerID, c *RPCConn) []TokenBundle {
	if n.RPC.Access == nil {
		return nil
	}
	var shown [][]byte
	if c != nil {
		shown = c.SC.RemoteHello.TokenRefs
	}
	var out []TokenBundle
	for _, t := range changedTokens(n.RPC.Access, []byte(peer)) {
		if !hasID(shown, TokenRef(t.Token)) {
			out = append(out, t)
		}
	}
	return out
}

// tellChanged tells the peers on these connections that a token with other groups waits for them. The call
// says no more than "ask"; an older node does not know it, one that does not answer hears it again on the next
// connection.
func tellChanged(n *NodeSetup, conns []*RPCConn) {
	for _, c := range conns {
		if Closed(c) || len(changedFor(n, c.Peer, c)) == 0 {
			continue
		}
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_, _ = InvokeName(ctx, c, InviteChangedMethod, nil)
		}()
	}
}

// inviteChangedMethod is node.invite.changed [] (98) at B: every admitted peer may call it, but only a node
// that invited this one or renewed a token for it is heard. B then asks there for its tokens, also if none is due.
func inviteChangedMethod(n *NodeSetup, id uint64) ServiceMethod {
	return ServiceMethod{Name: InviteChangedMethod, ID: id, Describe: map[string]any{
		"desc": "the inviting node says that the groups of this node were changed: ask for the new token",
		"args": map[string]any{"t": "tuple", "elems": []any{}}, "result": map[string]any{"t": "null"},
	}, Handler: func(ctx context.Context, q Request) (any, error) {
		if len(q.Args) != 0 {
			return nil, badRequest("[]")
		}
		dir := HeldDir(n.Path)
		n.mu.Lock()
		mine := q.Peer != "" && slices.ContainsFunc(n.held, func(b TokenBundle) bool {
			f, ok := loadHeldFrom(dir, TokenRef(b.Token))
			return ok && (f.Peer == q.Peer || inviterOf(f) == q.Peer)
		})
		n.mu.Unlock()
		if !mine {
			return nil, NewCallError(CodeForbidden, "not your inviting node")
		}
		if q.Conn != nil {
			renewHeld(ctx, n, []*RPCConn{q.Conn}, nil, time.Now(), q.Peer)
		}
		return nil, nil
	}}
}
