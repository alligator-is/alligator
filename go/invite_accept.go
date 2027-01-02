package alligator

// Accepting an invitation at B (EL16, step 4c.4). Part of invites.go.

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// ---------------------------------------------------------------------------
// Accepting at B (EL16, step 4c.4)

// InviteAccepted is what AcceptInvite gives back; Conn is the connection to A, where B is
// admitted. Back says whether A got a counter-token (EL15).
type InviteAccepted struct {
	Conn   *RPCConn
	Peer   PeerID
	RootID []byte
	Ref    []byte
	Bundle TokenBundle
	Back   bool
	// Device: B became an own device of A (EL23); Devices: the other own devices of A.
	Device  bool
	Devices []PeerID
}

// InviteDial dials a peer with the node's identity and tokens (D4).
type InviteDial func(ctx context.Context, peer PeerID, addrs [][]byte) (*RPCConn, error)

// backGroupsArg checks the groups of the counter-token: names from the own invite.groups
// (EL15).
func backGroupsArg(n *NodeSetup, groups []string) error {
	if n.Invite == nil || n.InviteRoot == nil {
		return badRequest("invitations are off (no invite in node.json)")
	}
	if len(groups) == 0 || len(groups) > MaxInviteGroups {
		return badRequest("back-groups: 1 to %d groups", MaxInviteGroups)
	}
	for i, g := range groups {
		if slices.Index(groups, g) != i {
			return badRequest("back-groups[%d]: duplicate", i)
		}
		if !slices.Contains(n.Invite.Groups, g) {
			return badRequest("back-groups[%d]: scope", i)
		}
	}
	return nil
}

// backToken is the counter-token for A (EL15, PLANUNG IC4): issued with the own invitation
// root, kept in a record of its own in invites/ (bit mutual, no uses, the code never shown),
// so that admin.invites.ls, .revoke and privacy see it. A still valid one with the same
// groups is used again. Under n.mu.
func backToken(n *NodeSetup, a PeerID, groups []string, now time.Time, device bool) (r InviteRecord, fresh bool, err error) {
	dir := filepath.Dir(n.Path)
	nowS := uint64(now.Unix())
	// for an own device the token holds on all own devices (EL23)
	flags := uint64(InviteMutual)
	if device {
		flags |= InviteDevice
	}
	for _, r := range LoadInviteRecords(dir) {
		if r.Flags != flags || r.Uses != 0 {
			continue
		}
		for _, x := range r.Redeemed {
			if bytes.Equal(x.Peer, []byte(a)) && x.Until > nowS && len(x.Tokens) > 0 && slices.Equal(redemptionGroups(r, x), groups) {
				return r, false, nil
			}
		}
	}
	code := make([]byte, InviteCodeLen)
	if _, err := rand.Read(code); err != nil {
		return r, false, err
	}
	g := InviteGrant{Holder: []byte(a), Groups: groups, ValidS: DefaultInviteValidS}
	if !device {
		g.Node = []byte(n.Identity.PeerID)
	}
	issued, err := IssueInviteToken(n.InviteRoot, g, time.Unix(int64(nowS), 0))
	if err != nil {
		return r, false, err
	}
	r = InviteRecord{CodeHash: InviteCodeHash(code), Groups: groups, Expires: nowS, ValidS: DefaultInviteValidS, Flags: flags, Anywhere: device, Created: nowS,
		Redeemed: []InviteRedemption{{Peer: []byte(a), Time: nowS, Until: nowS + DefaultInviteValidS, Tokens: []TokenBundle{{Token: issued.Token, Seal: issued.Seal}}}}}
	return r, true, SaveInviteRecord(dir, r)
}

// backBundle is the counter-token of the record for A, with the root-pq-key in profile pq.
func backBundle(n *NodeSetup, r InviteRecord, a PeerID) TokenBundle {
	for _, x := range r.Redeemed {
		if bytes.Equal(x.Peer, []byte(a)) && len(x.Tokens) > 0 {
			t := x.Tokens[len(x.Tokens)-1]
			b := TokenBundle{Token: t.Token, Seal: t.Seal}
			if t.Seal != nil {
				b.RootPQKey = bytes.Clone(n.InviteRoot.PQKey)
			}
			return b
		}
	}
	return TokenBundle{}
}

// inviteAnswerOf checks the answer to $invite: root ID, a token of it for this node, the other devices
// of A (EL16).
func inviteAnswerOf(n *NodeSetup, v any) (rootID []byte, b TokenBundle, devices []PeerID, err error) {
	bad := NewCallError(CodeInternal, "invalid answer to $invite")
	a, ok := v.([]any)
	if !ok || len(a) < 2 || len(a) > 3 {
		return nil, b, nil, bad
	}
	rootID, ok = a[0].([]byte)
	if !ok {
		return nil, b, nil, bad
	}
	if _, err := ParseRootID(rootID); err != nil {
		return nil, b, nil, bad
	}
	if b, ok = BundleFromValue(a[1]); !ok {
		return nil, b, nil, bad
	}
	if r := CheckForeignToken(n.Authorizer, rootID, []byte(n.Identity.PeerID), b); r != "ok" {
		return nil, b, nil, NewCallError(CodeInternal, "token of the invitation rejected: "+r)
	}
	if len(a) == 3 {
		devices = devicesArg(a[2])
	}
	return rootID, b, devices, nil
}

// acceptInviteWith accepts an invitation (EL9, EL14–EL16): dials A, calls $invite with the
// code (with the bit mutual and backGroups also with a counter-token), checks the token
// (precheck, signature with the key from the root ID, seal in profile pq, holder = own peer
// ID) and keeps it in held/ with held/<token-ref>.root. Errors of A come back unchanged (403
// invite, 429, 404); whenever accepting fails, also after an answer that is not valid, a new
// counter-token is revoked again (PLANUNG IW9). asDevice: take the inviting node as an own device
// (EL23). That is for the caller to decide, not for the invitation: it may use all groups here from
// then on and report other devices as lost (PLANUNG IW5). follow: from now on this node takes the key of
// the network from A, whoever it followed before (2.6, PLANUNG NS5).
func acceptInviteWith(ctx context.Context, dial InviteDial, n *NodeSetup, text string, backGroups []string, asDevice, follow bool) (InviteAccepted, error) {
	inv, err := ParseInvite(text)
	if err != nil {
		return InviteAccepted{}, badRequest("%s", strings.TrimPrefix(err.Error(), "alligator: "))
	}
	other, founder := badRequest("invitation for another network"), badRequest("this node renews the network key itself, it follows nobody")
	n.mu.Lock()
	leads, orphan := n.KeyTodo.Founder, isOrphan(n)
	n.mu.Unlock()
	if follow && leads {
		return InviteAccepted{}, founder
	}
	// whoever followed somebody who is gone may have missed the newer keys: then the handshake decides
	missed := inv.Net != "" && !slices.Contains(NodeKeysNow(n.Keys).Accept, inv.Net)
	if missed && !follow && !orphan {
		return InviteAccepted{}, other
	}
	// an own device sends its root with all own invite.groups (EL23, PLANUNG IG1)
	device := inv.Flags&InviteDevice != 0
	switch {
	case device && !asDevice:
		return InviteAccepted{}, badRequest("an invitation for an own device: accept it only with device")
	case !device && asDevice:
		return InviteAccepted{}, badRequest("not an invitation for an own device")
	case device:
		if n.Invite == nil || n.InviteRoot == nil {
			return InviteAccepted{}, badRequest("invitations are off (no invite in node.json)")
		}
		backGroups = slices.Clone(n.Invite.Groups)
	case backGroups != nil:
		if err := backGroupsArg(n, backGroups); err != nil {
			return InviteAccepted{}, err
		}
	}
	conn, err := dial(ctx, inv.PeerID, inv.Addrs)
	if err != nil {
		if missed {
			return InviteAccepted{}, other
		}
		text := "inviting node unreachable"
		if why := relayReason(err); why != nil {
			text = why.Error() // only the relay was in the way (RF6), now or at the last attempt (RF17)
		}
		return InviteAccepted{}, NewCallError(CodeUnreachable, text)
	}
	args := []any{inv.Code}
	var back *InviteRecord
	fresh := false
	n.mu.Lock()
	// before the own record of back: does this node come into the network through this invitation (2.6)?
	first := false
	if err = noteRole(n); err == nil {
		first, err = followsInviter(n, inv.PeerID)
		first = first || follow
	}
	if err == nil && follow && n.KeyTodo.Founder {
		err = founder
	}
	if err == nil && backGroups != nil && inv.Flags&InviteMutual != 0 {
		var r InviteRecord
		if r, fresh, err = backToken(n, inv.PeerID, backGroups, time.Now(), device); err == nil {
			back = &r
			args = append(args, []any{n.InviteRoot.ID, BundleValue(backBundle(n, r, inv.PeerID))})
		}
	}
	n.mu.Unlock()
	if err != nil {
		return InviteAccepted{}, err
	}
	failed := func(err error) (InviteAccepted, error) {
		if fresh {
			n.mu.Lock()
			if _, e := revokeRedemptions(n, back, func(InviteRedemption) bool { return true }); e == nil {
				_ = storeInviteRecord(filepath.Dir(n.Path), *back, time.Now())
			}
			n.mu.Unlock()
		}
		return InviteAccepted{}, err
	}
	v, err := Invoke(ctx, conn, MethodInvite, args)
	var ce *CallError
	if err != nil && errors.As(err, &ce) && ce.Code == CodeGoingAway {
		// the connection was being closed ($goaway, e.g. a duplicate after SPEC 5.2): the
		// handler did not run; once more over the preferred one (PLANUNG ZBB5)
		if conn, err = dial(ctx, inv.PeerID, inv.Addrs); err == nil {
			v, err = Invoke(ctx, conn, MethodInvite, args)
		}
	}
	if err != nil {
		return failed(err)
	}
	rootID, b, devices, err := inviteAnswerOf(n, v)
	if err != nil {
		return failed(err)
	}
	n.mu.Lock()
	key := first && (follow || !followsAnother(n, inv.PeerID))
	// a node that others came in through never becomes a guest, also not of one it follows already
	guest := key && !n.KeyTodo.Founder && (!device || inv.Flags&InviteGuest != 0)
	ref, err := keepInviteToken(n, rootID, b, heldFrom{Peer: inv.PeerID, At: uint64(time.Now().Unix()), Devices: devices, Key: key, Guest: guest, Settled: true})
	if err == nil && key {
		err = followOnly(n, inv.PeerID)
	}
	if err == nil {
		if guest {
			n.KeyTodo.Guest = true
		}
		err = SaveKeyTodo(filepath.Dir(n.Path), n.KeyTodo)
	}
	if err == nil && device {
		err = addDevice(n, inv.PeerID, rootID, b.RootPQKey)
	}
	refreshKnownPeers(n)
	if err == nil {
		presentHeld(n, b, conn) // another connection to A may be there already, e.g. a direct one (PLANUNG CI45)
	}
	n.mu.Unlock()
	if err != nil {
		return failed(err)
	}
	if back != nil {
		// A may call at once: the counter-token counts as presented by A (EL15, IC4)
		bb := backBundle(n, *back, inv.PeerID)
		if AddToken(n.Authorizer, []byte(inv.PeerID), bb) == "ok" && n.RPC.Access != nil && n.RPC.Access.Store != nil {
			_ = StorePut(n.RPC.Access.Store, bb)
		}
		admitIfTokens(conn)
		if n.Conns != nil { // and on the others to A, which wait for a token as well (PLANUNG CI45)
			for _, c := range n.Conns() {
				if c.Peer == inv.PeerID {
					admitIfTokens(c)
				}
			}
		}
	}
	go fetchTokens(conn) // it shows its own only now
	if n.OnAccepted != nil {
		// only now does this node follow the one that invited it (2.6)
		n.OnAccepted(conn)
	}
	return InviteAccepted{Conn: conn, Peer: inv.PeerID, RootID: rootID, Ref: ref, Bundle: b, Back: back != nil, Device: device, Devices: devices}, nil
}

// AcceptInvite accepts an invitation (PLANUNG EL9, EL14–EL16): the node takes its preferred
// connection to the inviting node like NodeConnect (dialing the addresses of the invitation
// only without one, ZBB5), redeems the code with $invite (with the bit mutual and backGroups
// with a counter-token for A), checks the token and keeps it in held/ with
// held/<token-ref>.root. The returned connection belongs to the node's pool (do not close
// it) and is admitted at once (EL12). An invitation for an own device is refused, see AcceptDevice.
func AcceptInvite(ctx context.Context, n *RunningNode, text string, backGroups []string) (InviteAccepted, error) {
	return acceptInviteWith(ctx, inviteConnect(n), n.Setup, text, backGroups, false, false)
}

// AcceptFollowing accepts an invitation like AcceptInvite, and from now on this node takes the key of the
// network from the inviting node, instead of the one through whom it came in (2.6): for a guest whose
// inviting node is excluded. A node that renews the key itself refuses.
func AcceptFollowing(ctx context.Context, n *RunningNode, text string, backGroups []string) (InviteAccepted, error) {
	return acceptInviteWith(ctx, inviteConnect(n), n.Setup, text, backGroups, false, true)
}

// AcceptDevice accepts an invitation for an own device (EL23): each node takes the other as a device of
// the same person. It may use all groups of invite.groups here from then on and report other devices as
// lost, so ask before calling this. AcceptInvite refuses such an invitation.
func AcceptDevice(ctx context.Context, n *RunningNode, text string) (InviteAccepted, error) {
	return acceptInviteWith(ctx, inviteConnect(n), n.Setup, text, nil, true, false)
}

// inviteConnect is the dialing of AcceptInvite, AcceptDevice and admin.invites.accept: the preferred
// connection of the node; a new one of its own could be closed at once as a duplicate
// (SPEC 5.2, PLANUNG ZBB5).
func inviteConnect(n *RunningNode) InviteDial {
	return func(ctx context.Context, p PeerID, a [][]byte) (*RPCConn, error) {
		return NodeConnect(ctx, n, p, ConnectOptions{Addrs: a})
	}
}
