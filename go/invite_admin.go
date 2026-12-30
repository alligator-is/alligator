package alligator

// Admin API of the invitations: admin.invites.* (EL21). Part of invites.go.

import (
	"bytes"
	"context"
	"iter"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// ---------------------------------------------------------------------------
// Admin API (EL21)

// AdminInviteMethodIDs are the IDs of admin.invites.* (EL21).
type AdminInviteMethodIDs struct {
	Renew, Ls, Create, Remove, Revoke, Pending, Confirm, Accept, Root uint64
	DevicesRevoke, DevicesLost, InviteGone, Lost, Devices, Close      uint64
	Regroup, Changed                                                  uint64
}

// AdminInviteIDs: the IDs from PLANUNG EL21.
var AdminInviteIDs = AdminInviteMethodIDs{Renew: 66, Ls: 67, Create: 68, Remove: 69, Revoke: 70, Pending: 71, Confirm: 72, Accept: 73, Root: 74,
	DevicesRevoke: 75, DevicesLost: 76, InviteGone: 77, Lost: 78, Devices: 79, Close: 80, Regroup: 97, Changed: 98}

func inviteCreateArg(m map[any]any) (InviteCreate, error) {
	c := InviteCreate{}
	for k, v := range m {
		ks, _ := k.(string)
		u := func() (uint64, error) {
			if x, ok := v.(uint64); ok && x > 0 {
				return x, nil
			}
			return 0, badRequest("args[0].%s: positive uint", ks)
		}
		b := func() (bool, error) {
			if x, ok := v.(bool); ok {
				return x, nil
			}
			return false, badRequest("args[0].%s: bool", ks)
		}
		var err error
		switch ks {
		case "groups":
			list, ok := v.([]any)
			if !ok {
				return c, badRequest("args[0].groups: list")
			}
			for i, g := range list {
				s, ok := g.(string)
				if !ok || s == "" || !namePattern.MatchString(s) {
					return c, badRequest("args[0].groups[%d]: not a valid group name", i)
				}
				c.Groups = append(c.Groups, s)
			}
		case "uses":
			c.Uses, err = u()
		case "expiresS":
			c.ExpiresS, err = u()
		case "validS":
			c.ValidS, err = u()
		case "confirm":
			c.Confirm, err = b()
			c.ConfirmSet = true
		case "mutual":
			c.Mutual, err = b()
		case "device":
			c.Device, err = b()
		case "net":
			c.Net, err = b()
		case "anywhere":
			c.Anywhere, err = b()
			c.AnywhereSet = true
		case "label":
			s, ok := v.(string)
			if !ok {
				return c, badRequest("args[0].label: string")
			}
			c.Label = s
		default:
			return c, badRequest("args[0].%v: unknown", k)
		}
		if err != nil {
			return c, err
		}
	}
	return c, nil
}

// AdminInviteMethods are admin.invites.ls, .create, .remove and .root of a node from node.json.
// recordArg reads invites/<id> for an admin method: 400 for a bad ID, 404 if missing; valid
// is false for a record that cannot be read.
func recordArg(dir string, v any) (InviteRecord, bool, error) {
	id, ok := v.(string)
	if !ok || !inviteIDPattern.MatchString(id) {
		return InviteRecord{}, false, badRequest("id must be 16 lowercase hex characters")
	}
	b, err := os.ReadFile(filepath.Join(dir, InviteDir, id))
	if err != nil {
		return InviteRecord{}, false, NewCallError(CodeNotFound, "unknown invitation")
	}
	r, err := DecodeInviteRecord(b)
	return r, err == nil, nil
}

// AdminInviteMethods returns admin.invites.* of a node from node.json with the IDs in ids, plus
// node.invite.renew and node.devices.* on a node with invite, and node.invite.gone. dial is the
// node's own dialing for admin.invites.accept; with nil, .accept answers 503.
func AdminInviteMethods(n *NodeSetup, s *AdminState, ids AdminInviteMethodIDs, dial InviteDial) []ServiceMethod {
	dir := filepath.Dir(n.Path)
	call := func(name string, id uint64, argc int, usage string, f func(args []any) (any, error)) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Describe: AdminDescribe[name], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != argc && (argc >= 0 || len(r.Args) < 1 || len(r.Args) > 2) {
				return nil, badRequest("%s", usage)
			}
			n.mu.Lock()
			defer n.mu.Unlock()
			return f(r.Args)
		}}
	}
	methods := []ServiceMethod{
		call("admin.invites.ls", ids.Ls, 0, "[]", func([]any) (any, error) {
			now := time.Now()
			out := []any{}
			for _, r := range LoadInviteRecords(dir) {
				if InviteRecordDone(r, now) {
					os.Remove(filepath.Join(dir, InviteDir, r.ID()))
					continue
				}
				out = append(out, InviteInfo(r))
			}
			return out, nil
		}),
		call("admin.invites.create", ids.Create, 1, "[{groups, ? uses, ? expiresS, ? validS, …}]", func(a []any) (any, error) {
			m, ok := a[0].(map[any]any)
			if !ok {
				return nil, badRequest("argument must be a map")
			}
			c, err := inviteCreateArg(m)
			if err != nil {
				return nil, err
			}
			candidates := s.InviteCandidates()
			r, text, err := CreateInvite(dir, n.Invite, n.Identity.PeerID, ActiveKey(n.Keys), candidates, c, time.Now(), nil)
			if err != nil {
				return nil, err
			}
			res := map[string]any{"id": r.ID(), "text": text, "expires": r.Expires}
			omitted, err := OmittedAddrs(text, candidates)
			if err != nil {
				return nil, err
			}
			if len(omitted) > 0 {
				res["omitted"] = multiaddrTexts(omitted)
			}
			return res, nil
		}),
		call("admin.invites.remove", ids.Remove, 1, "[id]", func(a []any) (any, error) {
			r, valid, err := recordArg(dir, a[0])
			if err != nil {
				return nil, err
			}
			now := uint64(time.Now().Unix())
			if valid && slices.ContainsFunc(r.Redeemed, func(x InviteRedemption) bool { return x.Until > now }) {
				return nil, badRequest("redeemed: close or revoke it instead")
			}
			return nil, os.Remove(filepath.Join(dir, InviteDir, a[0].(string)))
		}),
		call("admin.invites.close", ids.Close, 1, "[id]", func(a []any) (any, error) {
			r, valid, err := recordArg(dir, a[0])
			if err != nil {
				return nil, err
			}
			if !valid {
				return nil, badRequest("invalid invite record")
			}
			r.Uses = 0
			return nil, storeInviteRecord(dir, r, time.Now())
		}),
		// argc -1: one or two arguments
		{Name: "admin.invites.revoke", ID: ids.Revoke, Describe: AdminDescribe["admin.invites.revoke"], Handler: func(ctx context.Context, q Request) (any, error) {
			if len(q.Args) < 1 || len(q.Args) > 2 {
				return nil, badRequest("[id, ? peer-id]")
			}
			n.mu.Lock()
			count, err := revokeInvite(n, q.Args)
			n.mu.Unlock()
			if err != nil {
				return nil, err
			}
			// the other own devices revoke them too (EL24)
			SyncInvites(ctx, n, s.Conns())
			return count, nil
		}},
		{Name: "admin.invites.regroup", ID: ids.Regroup, Describe: AdminDescribe["admin.invites.regroup"], Handler: func(ctx context.Context, q Request) (any, error) {
			if len(q.Args) != 3 {
				return nil, badRequest("[id, peer-id, [1*4 group]]")
			}
			n.mu.Lock()
			done, peer, err := regroupInvite(n, q.Args, s.Conns())
			n.mu.Unlock()
			if err != nil {
				return nil, err
			}
			if done.changed {
				tellChanged(n, slices.DeleteFunc(slices.Clone(s.Conns()), func(c *RPCConn) bool { return string(c.Peer) != string(peer) }))
			}
			if done.taken {
				SyncInvites(ctx, n, s.Conns())
			}
			return uint64(done.count), nil
		}},
		{Name: "admin.invites.accept", ID: ids.Accept, Describe: AdminDescribe["admin.invites.accept"], Handler: func(ctx context.Context, r Request) (any, error) {
			if len(r.Args) < 1 || len(r.Args) > 4 {
				return nil, badRequest("[invite-text, ? back-groups / null, ? device, ? follow]")
			}
			text, ok := r.Args[0].(string)
			if !ok {
				return nil, badRequest("invite-text must be tstr")
			}
			var back []string
			if len(r.Args) > 1 && r.Args[1] != nil {
				list, ok := r.Args[1].([]any)
				back = []string{}
				for _, g := range list {
					x, isText := g.(string)
					if !isText || x == "" || !namePattern.MatchString(x) {
						ok = false
					}
					back = append(back, x)
				}
				if !ok {
					return nil, badRequest("back-groups must be a list of group names")
				}
			}
			device, follow := false, false
			if len(r.Args) > 2 {
				if device, ok = r.Args[2].(bool); !ok {
					return nil, badRequest("device must be bool")
				}
			}
			if len(r.Args) > 3 {
				if follow, ok = r.Args[3].(bool); !ok {
					return nil, badRequest("follow must be bool")
				}
			}
			if dial == nil {
				return nil, NewCallError(CodeUnreachable, "node cannot dial")
			}
			// without n.mu: dialing reads the own tokens under it
			acc, err := acceptInviteWith(ctx, dial, n, text, back, device, follow)
			if err != nil {
				return nil, err
			}
			return map[string]any{"peer": []byte(acc.Peer), "root": acc.RootID, "ref": acc.Ref, "back": acc.Back, "device": acc.Device}, nil
		}},
		{Name: "admin.invites.pending", ID: ids.Pending, Kind: KindOutput, Describe: AdminDescribe["admin.invites.pending"], Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			if len(r.Args) != 1 {
				return nil, badRequest("[live]")
			}
			live, isBool := r.Args[0].(bool)
			if !isBool {
				return nil, badRequest("live must be bool")
			}
			var now []InvitePending
			f := newFeed()
			if live {
				var stop func()
				now, stop = n.waiting.watch(func(p InvitePending, end int64) { f.push(InvitePendingValue(p, end)) })
				defer stop()
			} else {
				now = n.waiting.list()
			}
			for _, p := range now {
				if err := out(InvitePendingValue(p, 0)); err != nil {
					return nil, err
				}
			}
			if !live {
				return uint64(len(now)), nil
			}
			return follow(ctx, f, out)
		}},
		{Name: "admin.invites.confirm", ID: ids.Confirm, Describe: AdminDescribe["admin.invites.confirm"], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 3 {
				return nil, badRequest("[id, peer-id, ok]")
			}
			id, isText := r.Args[0].(string)
			if !isText || !inviteIDPattern.MatchString(id) {
				return nil, badRequest("id must be 16 lowercase hex characters")
			}
			peer, isBytes := r.Args[1].([]byte)
			if !isBytes {
				return nil, badRequest("peer-id must be bstr")
			}
			ok, isBool := r.Args[2].(bool)
			if !isBool {
				return nil, badRequest("ok must be bool")
			}
			if !ConfirmInvite(n, id, peer, ok) {
				return nil, NewCallError(CodeNotFound, "no waiting redemption")
			}
			return nil, nil
		}},
		call("admin.invites.root", ids.Root, 0, "[]", func([]any) (any, error) {
			if n.InviteRoot == nil {
				return nil, badRequest("invitations are off (no invite in node.json)")
			}
			out := []any{n.InviteRoot.ID}
			if n.InviteRoot.PQKey != nil {
				out = append(out, n.InviteRoot.PQKey)
			}
			return out, nil
		}),
	}
	// node.invite.renew only on nodes with invite (EL17)
	if n.Invite != nil && n.InviteRoot != nil {
		methods = append(methods, inviteRenewMethod(n, ids.Renew, time.Now))
	}
	methods = append(methods, inviteChangedMethod(n, ids.Changed))
	methods = append(methods, inviteDeviceMethods(n, ids)...)
	return append(methods, adminDeviceMethods(n, s, ids)...)
}

// peerIDArg reads a peer ID as an argument of an admin method.
func peerIDArg(v any) ([]byte, error) {
	p, ok := v.([]byte)
	if !ok {
		return nil, badRequest("peer-id must be bstr")
	}
	if _, err := ParsePeerID(p); err != nil {
		return nil, badRequest("not a valid peer ID")
	}
	return p, nil
}

// regroupInvite: admin.invites.regroup [id, peer-id, [1*4 group]] (SPEC 2, PLANUNG GR1). If a group is taken
// away, what the other own devices renewed for the peer still has it: a message is queued for them. Under n.mu.
func regroupInvite(n *NodeSetup, a []any, conns []*RPCConn) (regrouped, []byte, error) {
	r, valid, err := recordArg(filepath.Dir(n.Path), a[0])
	if err != nil {
		return regrouped{}, nil, err
	}
	peer, err := peerIDArg(a[1])
	if err != nil {
		return regrouped{}, nil, err
	}
	groups, err := regroupArg(n, a[2])
	if err != nil {
		return regrouped{}, nil, err
	}
	if !valid {
		return regrouped{}, nil, badRequest("invalid invite record")
	}
	done, err := regroupRedemption(n, r, peer, groups, conns, time.Now())
	if err == nil && done.taken {
		err = tellRevoked(n, [][]byte{peer}, DeviceOpRenewed)
	}
	return done, peer, err
}

// revokeInvite: admin.invites.revoke [id, ? peer-id] (EL18); it closes the invitation too (PLANUNG IW4).
// The revoked peers are queued for the other own devices (EL24). Under n.mu.
func revokeInvite(n *NodeSetup, a []any) (any, error) {
	dir := filepath.Dir(n.Path)
	r, valid, err := recordArg(dir, a[0])
	if err != nil {
		return nil, err
	}
	var peer []byte
	if len(a) > 1 {
		if peer, err = peerIDArg(a[1]); err != nil {
			return nil, err
		}
	}
	if !valid {
		return nil, badRequest("invalid invite record")
	}
	of := func(x InviteRedemption) bool { return peer == nil || bytes.Equal(x.Peer, peer) }
	if peer != nil && !slices.ContainsFunc(r.Redeemed, of) {
		return nil, NewCallError(CodeNotFound, "peer did not redeem this invitation")
	}
	peers := [][]byte{}
	for _, x := range r.Redeemed {
		if of(x) {
			peers = append(peers, x.Peer)
		}
	}
	count, err := revokeRedemptions(n, &r, of)
	if err != nil {
		return nil, err
	}
	r.Uses = 0 // also if nobody has redeemed it yet
	if err := storeInviteRecord(dir, r, time.Now()); err != nil {
		return nil, err
	}
	refreshChanged(n)
	return uint64(count), tellRevoked(n, peers, DeviceOpRevoke)
}
