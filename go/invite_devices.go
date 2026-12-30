package alligator

// Own devices (PLANUNG 68, step 4c.6b, EL23–EL25, IG1–IG12): invites/devices with the own
// devices and the messages still to deliver, node.devices.revoke/lost between own devices,
// node.invite.gone to contacts, admin.invites.lost/devices. Same format as
// js/src/invites.ts and rust/src/invites.rs.

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"time"
)

const (
	// InviteDevicesFile holds the own devices next to the records (IG2).
	InviteDevicesFile = "devices"
	// DeviceOpRevoke and DeviceOpLost: waiting messages to an own device (IG10).
	DeviceOpRevoke = 0
	// DeviceOpLost: tell an own device that another own device is lost.
	DeviceOpLost = 1
	// DeviceOpRenewed: revoke only what the device renewed on the word of this one (node.devices.revoke with
	// true, PLANUNG GR1).
	DeviceOpRenewed = 2
	// IDs of the methods between own devices and to contacts (EL21).
	MethodDevicesRevoke = 75
	// MethodDevicesLost is the ID of node.devices.lost: another own device was lost (SPEC 2).
	MethodDevicesLost = 76
	// MethodInviteGone is the ID of node.invite.gone: tells a contact that a device was lost.
	MethodInviteGone = 77
)

// DeviceOp is a message still to deliver to an own device.
type DeviceOp struct {
	Op   uint64
	Peer []byte
}

// OwnDevice is an own device: its peer ID, its invitation root, lost, and what it still
// has to learn.
type OwnDevice struct {
	Peer   []byte
	RootID []byte
	Lost   bool
	Todo   []DeviceOp
}

// DeviceGone: a contact still to tell that an own device is lost (EL25).
type DeviceGone struct {
	Contact []byte
	Lost    []byte
}

// InviteDevices is invites/devices.
type InviteDevices struct {
	Devices []OwnDevice
	Gone    []DeviceGone
}

// EncodeInviteDevices: [[* [peer-id, root-id, lost, [* [op, peer-id]]]], [* [contact, lost]]].
func EncodeInviteDevices(d InviteDevices) ([]byte, error) {
	devs := []any{}
	for _, x := range d.Devices {
		todo := []any{}
		for _, t := range x.Todo {
			todo = append(todo, []any{t.Op, t.Peer})
		}
		devs = append(devs, []any{x.Peer, x.RootID, x.Lost, todo})
	}
	gone := []any{}
	for _, g := range d.Gone {
		gone = append(gone, []any{g.Contact, g.Lost})
	}
	return EncodeValue([]any{devs, gone})
}

var errInviteDevices = errors.New("alligator: invalid devices file")

// DecodeInviteDevices reads invites/devices.
func DecodeInviteDevices(b []byte) (InviteDevices, error) {
	v, err := DecodeValue(b)
	if err != nil {
		return InviteDevices{}, errInviteDevices
	}
	list := func(x any, n int) ([]any, bool) {
		a, ok := x.([]any)
		return a, ok && (n < 0 || len(a) == n)
	}
	top, ok := list(v, 2)
	if !ok {
		return InviteDevices{}, errInviteDevices
	}
	devs, ok1 := list(top[0], -1)
	gone, ok2 := list(top[1], -1)
	if !ok1 || !ok2 {
		return InviteDevices{}, errInviteDevices
	}
	var d InviteDevices
	for _, e := range devs {
		a, ok := list(e, 4)
		if !ok {
			return InviteDevices{}, errInviteDevices
		}
		peer, ok1 := a[0].([]byte)
		root, ok2 := a[1].([]byte)
		lost, ok3 := a[2].(bool)
		todo, ok4 := list(a[3], -1)
		if !ok1 || !ok2 || !ok3 || !ok4 {
			return InviteDevices{}, errInviteDevices
		}
		x := OwnDevice{Peer: peer, RootID: root, Lost: lost}
		for _, t := range todo {
			ta, ok := list(t, 2)
			if !ok {
				return InviteDevices{}, errInviteDevices
			}
			op, ok1 := ta[0].(uint64)
			p, ok2 := ta[1].([]byte)
			if !ok1 || !ok2 || op > DeviceOpRenewed {
				return InviteDevices{}, errInviteDevices
			}
			x.Todo = append(x.Todo, DeviceOp{Op: op, Peer: p})
		}
		d.Devices = append(d.Devices, x)
	}
	for _, g := range gone {
		a, ok := list(g, 2)
		if !ok {
			return InviteDevices{}, errInviteDevices
		}
		c, ok1 := a[0].([]byte)
		l, ok2 := a[1].([]byte)
		if !ok1 || !ok2 {
			return InviteDevices{}, errInviteDevices
		}
		d.Gone = append(d.Gone, DeviceGone{Contact: c, Lost: l})
	}
	return d, nil
}

// LoadInviteDevices reads invites/devices; missing or broken = none.
func LoadInviteDevices(dir string) InviteDevices {
	d, _ := ReadInviteDevices(dir)
	return d
}

// ReadInviteDevices reads invites/devices; missing = none, false if it is there but cannot be read.
func ReadInviteDevices(dir string) (InviteDevices, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, InviteDir, InviteDevicesFile))
	if err != nil {
		return InviteDevices{}, errors.Is(err, os.ErrNotExist)
	}
	d, err := DecodeInviteDevices(raw)
	if err != nil {
		return InviteDevices{}, false
	}
	return d, true
}

const inviteDevicesUnreadable = "invites/devices cannot be read"

// devicesLocked changes invites/devices; change returns false if there is nothing to write. One that
// cannot be read must not be replaced by an empty one: it names the lost devices. Under n.mu.
func devicesLocked(dir string, change func(d *InviteDevices) bool) error {
	d, ok := ReadInviteDevices(dir)
	if !ok {
		return NewCallError(CodeInternal, inviteDevicesUnreadable)
	}
	if !change(&d) {
		return nil
	}
	return saveInviteDevices(dir, d)
}

func saveInviteDevices(dir string, d InviteDevices) error {
	raw, err := EncodeInviteDevices(d)
	if err != nil {
		return err
	}
	return writeAtomic(filepath.Join(dir, InviteDir, InviteDevicesFile), raw)
}

// ownDevices: own devices that are not lost, without except (EL23: devices in results).
func ownDevices(dir string, except []byte) []any {
	out := []any{}
	for _, x := range LoadInviteDevices(dir).Devices {
		if !x.Lost && !bytes.Equal(x.Peer, except) {
			out = append(out, x.Peer)
		}
	}
	return out
}

// inviterOf: who invited, the first one, also after another of its devices has renewed the token.
func inviterOf(f heldFrom) PeerID {
	if f.Inviter != "" {
		return f.Inviter
	}
	return f.Peer
}

// fromGroup: the inviting node and its own devices from a .from, without the lost ones (IG9); nobody for
// a counter-token.
func fromGroup(f heldFrom) []PeerID {
	if f.Back != "" {
		return nil
	}
	var out []PeerID
	for _, p := range append([]PeerID{inviterOf(f), f.Peer}, f.Devices...) {
		if !slices.Contains(f.Lost, p) && !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	return out
}

// knownGroup is fromGroup, as long as these count here by this ring; rootID is the invitation root of the
// inviting node, nil if it is not known. An exclusion names a peer, but it means a person: once the inviting
// node is excluded, its other devices are strangers too, and none of them gets the key any more. Unless one
// of them says so itself: then the inviting node is only a lost device (PLANUNG NS4).
func knownGroup(r *KeyRing, f heldFrom, rootID []byte) []PeerID {
	group, by := fromGroup(f), excludedBy(r, []byte(f.Peer))
	says := func(id []byte) bool { return hasID(by, RenewalMarkOf(id)) }
	if len(by) == 0 || rootID != nil && says(rootID) || slices.ContainsFunc(group, func(p PeerID) bool { return says([]byte(p)) }) {
		return group
	}
	return nil
}

// HeldFor returns the own tokens for a connection to peer (SPEC 8.7, PLANUNG EL26): first
// those of an invitation whose inviting node or one of its own devices (not lost) is peer
// (held/<ref>.from), then those without .from; a token bound only to other nodes stays out.
// At most HelloTokenSlots, as many refs as a HELLO holds from metadata level 1 on. A
// counter-token goes only to the one who gave it, except that of an own device: it holds on all of
// them (PLANUNG IW3). The HELLO, $token and $present use the same choice.
func HeldFor(n *NodeSetup, peer PeerID) []TokenBundle {
	n.mu.Lock()
	defer n.mu.Unlock()
	return heldFor(n, peer)
}

// heldFor is HeldFor under n.mu.
func heldFor(n *NodeSetup, peer PeerID) []TokenBundle {
	dir := HeldDir(n.Path)
	isOwn := func(p PeerID) bool { // only for a counter-token, as every connection comes here
		own := ownDevices(filepath.Dir(n.Path), nil)
		return slices.ContainsFunc(own, func(x any) bool { return bytes.Equal(x.([]byte), []byte(p)) })
	}
	var mine, open []TokenBundle
	for _, b := range n.held {
		f, ok := loadHeldFrom(dir, TokenRef(b.Token))
		switch {
		case !ok || f.Back != "" && isOwn(f.Peer):
			open = append(open, b)
		case f.Back != "" && f.Peer == peer, slices.Contains(fromGroup(f), peer):
			mine = append(mine, b)
		}
	}
	out := append(mine, open...)
	return out[:min(len(out), HelloTokenSlots)]
}

// refreshKnownPeers: peers admitted without a token (IG9) are the own devices that are not
// lost and, for every own token of an invitation, the inviting node with its own devices, without
// whom somebody has excluded. They get no rights by this. Under n.mu.
func refreshKnownPeers(n *NodeSetup) {
	a := n.RPC.Access
	if a == nil {
		return
	}
	known := map[string]bool{}
	for _, x := range LoadInviteDevices(filepath.Dir(n.Path)).Devices {
		if !x.Lost {
			known[hex.EncodeToString(x.Peer)] = true
		}
	}
	ring := NodeRing(n.Keys)
	for _, h := range heldOrigins(n) {
		for _, p := range knownGroup(ring, h.from, h.rootID) {
			if !IsExcluded(ring, []byte(p)) {
				known[hex.EncodeToString([]byte(p))] = true
			}
		}
	}
	setKnownPeers(a, known)
}

// addDevice takes another node as an own device (EL23, IG2): its invitation root goes into
// roots with a scope of the own invite.groups and no direct rights (PLANUNG ZB1), the device
// into invites/devices. Under n.mu.
func addDevice(n *NodeSetup, peer PeerID, rootID, pqKey []byte) error {
	scope := RootScope{Prefixes: []string{}, Groups: []string{}}
	if n.Invite != nil {
		scope.Groups = append(scope.Groups, n.Invite.Groups...)
	}
	ok, err := addNodeRoot(n, rootID, pqKey, &scope)
	if err != nil {
		return err
	}
	if !ok {
		return NewCallError(CodeInternal, "device root does not match the profile")
	}
	if err := devicesLocked(filepath.Dir(n.Path), func(d *InviteDevices) bool {
		if i := slices.IndexFunc(d.Devices, func(x OwnDevice) bool { return bytes.Equal(x.Peer, []byte(peer)) }); i >= 0 {
			d.Devices[i].RootID, d.Devices[i].Lost = bytes.Clone(rootID), false
		} else {
			d.Devices = append(d.Devices, OwnDevice{Peer: []byte(peer), RootID: bytes.Clone(rootID)})
		}
		return true
	}); err != nil {
		return err
	}
	// with an own device this node is none that comes into a network through somebody else (2.6)
	if err := noteFounder(filepath.Dir(n.Path), &n.KeyTodo); err != nil {
		return err
	}
	refreshKnownPeers(n)
	if n.RPC.Audit != nil {
		Audit(n.RPC.Audit, "invite", []byte(peer), "", "device", time.Now())
	}
	return nil
}

// devicesArg: devices of a result, a list of peer IDs; otherwise none. At most 16, more nobody has.
func devicesArg(v any) []PeerID {
	list, _ := v.([]any)
	var out []PeerID
	for _, x := range list[:min(len(list), MaxInviteDevices)] {
		if b, ok := x.([]byte); ok {
			if p, err := ParsePeerID(b); err == nil {
				out = append(out, p)
			}
		}
	}
	return out
}

func peerArg(args []any) ([]byte, error) {
	if len(args) != 1 {
		return nil, badRequest("[peer-id]")
	}
	b, ok := args[0].([]byte)
	if !ok {
		return nil, badRequest("[peer-id]")
	}
	if _, err := ParsePeerID(b); err != nil {
		return nil, badRequest("not a valid peer ID")
	}
	return b, nil
}

// ownDeviceCaller: the caller must be an own device that is not lost (EL24, EL25).
func ownDeviceCaller(n *NodeSetup, peer PeerID) (OwnDevice, error) {
	for _, x := range LoadInviteDevices(filepath.Dir(n.Path)).Devices {
		if peer != "" && !x.Lost && bytes.Equal(x.Peer, []byte(peer)) {
			return x, nil
		}
	}
	return OwnDevice{}, NewCallError(CodeForbidden, "not an own device")
}

// contactsOf: peers of the own records that are no own devices (EL25 (4)).
func contactsOf(dir string, d InviteDevices, self []byte) [][]byte {
	var out [][]byte
	for _, r := range LoadInviteRecords(dir) {
		for _, x := range r.Redeemed {
			if bytes.Equal(x.Peer, self) || slices.ContainsFunc(d.Devices, func(e OwnDevice) bool { return bytes.Equal(e.Peer, x.Peer) }) ||
				slices.ContainsFunc(out, func(p []byte) bool { return bytes.Equal(p, x.Peer) }) {
				continue
			}
			out = append(out, x.Peer)
		}
	}
	return out
}

// loseDevice: a device is lost (EL25, IG7): (1) its root leaves roots and own tokens of it
// leave held/, it is marked lost; (2) with tellDevices the other own devices get
// node.devices.lost (waiting until reachable); (3) the own tokens for it are revoked, and those
// renewed for it: with its root a thief can make up everything they rest on (PLANUNG IW1); (4)
// every contact gets node.invite.gone. Returns the number of revocation entries. Under n.mu.
func loseDevice(n *NodeSetup, peer []byte, tellDevices bool) (int, error) {
	dir := filepath.Dir(n.Path)
	var rootID []byte
	found := false // an own device that was not lost yet
	err := devicesLocked(dir, func(d *InviteDevices) bool {
		i := slices.IndexFunc(d.Devices, func(x OwnDevice) bool { return bytes.Equal(x.Peer, peer) })
		if found = i >= 0 && !d.Devices[i].Lost; !found {
			return false
		}
		rootID = d.Devices[i].RootID
		d.Devices[i].Lost, d.Devices[i].Todo = true, nil
		if tellDevices {
			for j := range d.Devices {
				if !d.Devices[j].Lost {
					d.Devices[j].Todo = append(d.Devices[j].Todo, DeviceOp{Op: DeviceOpLost, Peer: bytes.Clone(peer)})
				}
			}
		}
		return true
	})
	if err != nil || !found {
		return 0, err
	}
	if err := removeNodeRoot(n, rootID); err != nil {
		return 0, err
	}
	hd := HeldDir(n.Path)
	for _, b := range slices.Clone(n.held) {
		ref := TokenRef(b.Token)
		if r, ok := loadHeldRoot(hd, ref); ok && bytes.Equal(r, rootID) {
			removeHeld(n, ref)
		}
	}
	// whose token goes with the device is to hear of it, too
	contacts := contactsOf(dir, LoadInviteDevices(dir), []byte(n.Identity.PeerID))
	_, revoked, err := forgetInviteRedemptions(n, peer, true, nil)
	if err != nil {
		return revoked, err
	}
	if err := devicesLocked(dir, func(d *InviteDevices) bool {
		for _, c := range contacts {
			if !slices.ContainsFunc(d.Gone, func(g DeviceGone) bool { return bytes.Equal(g.Contact, c) && bytes.Equal(g.Lost, peer) }) {
				d.Gone = append(d.Gone, DeviceGone{Contact: c, Lost: bytes.Clone(peer)})
			}
		}
		return true
	}); err != nil {
		return revoked, err
	}
	refreshKnownPeers(n)
	if n.RPC.Audit != nil {
		Audit(n.RPC.Audit, "invite", peer, "", "lost", time.Now())
	}
	return revoked, nil
}

// tellRevoked: a contact's tokens are revoked on one device, the others get it too (EL24,
// IG6), with op DeviceOpRenewed only for what they renewed for it. Under n.mu.
func tellRevoked(n *NodeSetup, peers [][]byte, op uint64) error {
	if len(peers) == 0 {
		return nil
	}
	return devicesLocked(filepath.Dir(n.Path), func(d *InviteDevices) bool {
		for _, p := range peers {
			if slices.ContainsFunc(d.Devices, func(e OwnDevice) bool { return bytes.Equal(e.Peer, p) }) {
				continue
			}
			for j := range d.Devices {
				if !d.Devices[j].Lost {
					d.Devices[j].Todo = append(d.Devices[j].Todo, DeviceOp{Op: op, Peer: bytes.Clone(p)})
				}
			}
		}
		return len(d.Devices) > 0
	})
}

// waitingCount: messages still to deliver (devices and contacts).
func waitingCount(d InviteDevices) uint64 {
	k := uint64(len(d.Gone))
	for _, x := range d.Devices {
		if !x.Lost {
			k += uint64(len(x.Todo))
		}
	}
	return k
}

// SyncInvites delivers waiting messages over open connections (IG10): node.devices.revoke
// and .lost to own devices, node.invite.gone to contacts. A refusal (4xx) also ends the
// message; 421 is none: that connection was ending, and the message waits for the next one
// (PLANUNG CI39), as after a lost connection. Without n.mu; returns how many were delivered.
func SyncInvites(ctx context.Context, n *NodeSetup, conns []*RPCConn) int {
	dir := filepath.Dir(n.Path)
	n.mu.Lock()
	d := LoadInviteDevices(dir)
	n.mu.Unlock()
	if waitingCount(d) == 0 {
		return 0
	}
	type sent struct {
		to   []byte
		op   int
		peer []byte
	}
	var done []sent
	send := func(to []byte, method uint64, op int, peer []byte) bool {
		i := slices.IndexFunc(conns, func(c *RPCConn) bool { return !Closed(c) && !GoingAway(c) && bytes.Equal([]byte(c.Peer), to) })
		if i < 0 {
			return false
		}
		call := func(args ...any) error {
			cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			_, err := Invoke(cctx, conns[i], method, args)
			return err
		}
		var ce *CallError
		var err error
		if op == DeviceOpRenewed {
			// a device before 0.211 refuses the second argument and revokes all it gave the peer
			if err = call(peer, true); errors.As(err, &ce) && ce.Code == CodeBadRequest {
				err = call(peer)
			}
		} else {
			err = call(peer)
		}
		if err != nil && (!errors.As(err, &ce) || ce.Code < 400 || ce.Code >= 500 || ce.Code == CodeTooMany || ce.Code == CodeGoingAway) {
			return false
		}
		done = append(done, sent{to, op, peer})
		return true
	}
	for _, x := range d.Devices {
		if x.Lost {
			continue
		}
		for _, t := range x.Todo {
			method := uint64(MethodDevicesRevoke)
			if t.Op == DeviceOpLost {
				method = MethodDevicesLost
			}
			if !send(x.Peer, method, int(t.Op), t.Peer) {
				break
			}
		}
	}
	for _, g := range d.Gone {
		send(g.Contact, MethodInviteGone, -1, g.Lost)
	}
	if len(done) == 0 {
		return 0
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	// after an error they are delivered once more
	_ = devicesLocked(dir, func(cur *InviteDevices) bool {
		for _, m := range done {
			if m.op < 0 {
				cur.Gone = slices.DeleteFunc(cur.Gone, func(g DeviceGone) bool { return bytes.Equal(g.Contact, m.to) && bytes.Equal(g.Lost, m.peer) })
				continue
			}
			for j := range cur.Devices {
				if bytes.Equal(cur.Devices[j].Peer, m.to) {
					cur.Devices[j].Todo = slices.DeleteFunc(cur.Devices[j].Todo, func(t DeviceOp) bool { return int(t.Op) == m.op && bytes.Equal(t.Peer, m.peer) })
				}
			}
		}
		return true
	})
	return len(done)
}

var deviceArgs = map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "bytes", "desc": "peer-id"}}}

var deviceRevokeArgs = map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "bytes", "desc": "peer-id"}, map[string]any{"t": "bool", "opt": true, "desc": "renewed-only"}}}

// inviteDeviceMethods: node.devices.revoke [peer-id, ? renewed-only] (75), node.devices.lost [peer-id] (76)
// for own devices and node.invite.gone [peer-id] (77) for contacts (EL24, EL25, IG6–IG8).
// Every admitted peer may call them; each checks the caller itself (403).
func inviteDeviceMethods(n *NodeSetup, ids AdminInviteMethodIDs) []ServiceMethod {
	dir := filepath.Dir(n.Path)
	locked := func(f func(q Request) (any, error)) Handler {
		return func(_ context.Context, q Request) (any, error) {
			n.mu.Lock()
			defer n.mu.Unlock()
			return f(q)
		}
	}
	var out []ServiceMethod
	if n.Invite != nil && n.InviteRoot != nil {
		out = append(out,
			ServiceMethod{Name: "node.devices.revoke", ID: ids.DevicesRevoke, Describe: map[string]any{
				"desc": "an own device revokes a contact here too", "args": deviceRevokeArgs, "result": map[string]any{"t": "uint", "desc": "revocation entries"},
			}, Handler: func(ctx context.Context, q Request) (any, error) {
				n.mu.Lock()
				device, err := ownDeviceCaller(n, q.Peer)
				n.mu.Unlock()
				if err != nil {
					return nil, err
				}
				args := q.Args
				var of []byte
				if len(args) == 2 {
					only, ok := args[1].(bool)
					if !ok {
						return nil, badRequest("[peer-id, ? renewed-only]")
					}
					if args = args[:1]; only {
						of = device.Peer
					}
				}
				peer, err := peerArg(args)
				if err != nil {
					return nil, err
				}
				// first what that device has revoked: with its old token the peer could have a new one renewed here
				if q.Conn != nil {
					pollRevocations(ctx, q.Conn, true, device.RootID)
				}
				n.mu.Lock()
				defer n.mu.Unlock()
				if n.RPC.Audit != nil {
					Audit(n.RPC.Audit, "invite", peer, "", "device revoke", time.Now())
				}
				_, revoked, err := forgetInviteRedemptions(n, peer, false, of)
				if err != nil {
					return nil, err
				}
				return uint64(revoked), nil
			}},
			ServiceMethod{Name: "node.devices.lost", ID: ids.DevicesLost, Describe: map[string]any{
				"desc": "an own device reports another own device lost", "args": deviceArgs, "result": map[string]any{"t": "null"},
			}, Handler: withLoss(n, locked(func(q Request) (any, error) {
				if _, err := ownDeviceCaller(n, q.Peer); err != nil {
					return nil, err
				}
				peer, err := peerArg(q.Args)
				if err != nil {
					return nil, err
				}
				if bytes.Equal(peer, []byte(n.Identity.PeerID)) {
					return nil, badRequest("cannot report this node lost")
				}
				if !slices.ContainsFunc(LoadInviteDevices(dir).Devices, func(x OwnDevice) bool { return bytes.Equal(x.Peer, peer) }) {
					return nil, NewCallError(CodeNotFound, "unknown device")
				}
				if bytes.Equal(peer, []byte(q.Peer)) {
					return nil, badRequest("cannot report the caller lost")
				}
				_, err = loseDevice(n, peer, false)
				return nil, err
			}))},
		)
	}
	return append(out, ServiceMethod{Name: "node.invite.gone", ID: ids.InviteGone, Describe: map[string]any{
		"desc": "a device of the inviting node reports another of them lost", "args": deviceArgs, "result": map[string]any{"t": "null"},
	}, Handler: locked(func(q Request) (any, error) {
		peer, err := peerArg(q.Args)
		if err != nil {
			return nil, err
		}
		target := PeerID(peer)
		hd := HeldDir(n.Path)
		both, invited := 0, false
		for _, b := range n.held {
			ref := TokenRef(b.Token)
			f, ok := loadHeldFrom(hd, ref)
			g := fromGroup(f)
			if !ok || q.Peer == target || !slices.Contains(g, q.Peer) || !slices.Contains(g, target) {
				continue
			}
			both++
			invited = invited || inviterOf(f) == target
			f.Lost = append(f.Lost, target)
			if err := saveHeldFrom(hd, ref, f); err != nil {
				return nil, err
			}
		}
		if both == 0 {
			return nil, NewCallError(CodeForbidden, "not a device of your inviting node")
		}
		// only who invited has named the caller as its device; whom others name, nobody has checked (PLANUNG IW2)
		if invited {
			if _, _, err := forgetInviteRedemptions(n, peer, false, nil); err != nil {
				return nil, err
			}
		}
		refreshKnownPeers(n)
		if n.RPC.Audit != nil {
			Audit(n.RPC.Audit, "invite", peer, "", "gone", time.Now())
		}
		return nil, nil
	})})
}

// withLoss: once the handler of node.devices.lost is done, the node may have to renew the network key
// (2.6).
func withLoss(n *NodeSetup, h Handler) Handler {
	return func(ctx context.Context, q Request) (any, error) {
		v, err := h(ctx, q)
		if err == nil {
			_, err = deviceIsLost(n, PeerID(q.Args[0].([]byte)), false)
		}
		return v, err
	}
}

// deviceIsLost tells a running node about it; true if there is a new network key now. Without n.mu.
func deviceIsLost(n *NodeSetup, peer PeerID, reported bool) (bool, error) {
	if n.OnLost == nil {
		return false, nil
	}
	return n.OnLost(peer, reported)
}

// adminDeviceMethods: admin.invites.lost [peer-id] (78) and admin.invites.devices [] (79)
// (EL25, IG7, IG12).
func adminDeviceMethods(n *NodeSetup, s *AdminState, ids AdminInviteMethodIDs) []ServiceMethod {
	dir := filepath.Dir(n.Path)
	return []ServiceMethod{
		{Name: "admin.invites.lost", ID: ids.Lost, Describe: AdminDescribe["admin.invites.lost"], Handler: func(ctx context.Context, q Request) (any, error) {
			peer, err := peerArg(q.Args)
			if err != nil {
				return nil, err
			}
			n.mu.Lock()
			d := LoadInviteDevices(dir)
			i := slices.IndexFunc(d.Devices, func(x OwnDevice) bool { return bytes.Equal(x.Peer, peer) })
			var revoked int
			switch {
			case i < 0:
				err = NewCallError(CodeNotFound, "unknown device")
			case d.Devices[i].Lost:
				err = badRequest("device already lost")
			default:
				revoked, err = loseDevice(n, peer, true)
			}
			n.mu.Unlock()
			if err != nil {
				return nil, err
			}
			renewed, err := deviceIsLost(n, PeerID(peer), true)
			// the others hear of the loss, also if the key could not be renewed here
			SyncInvites(ctx, n, s.Conns())
			if err != nil {
				return nil, err
			}
			n.mu.Lock()
			waiting := waitingCount(LoadInviteDevices(dir))
			n.mu.Unlock()
			return map[string]any{"revoked": uint64(revoked), "waiting": waiting, "renewed": renewed}, nil
		}},
		{Name: "admin.invites.devices", ID: ids.Devices, Describe: AdminDescribe["admin.invites.devices"], Handler: func(_ context.Context, q Request) (any, error) {
			if len(q.Args) != 0 {
				return nil, badRequest("[]")
			}
			n.mu.Lock()
			defer n.mu.Unlock()
			out := []any{}
			for _, x := range LoadInviteDevices(dir).Devices {
				waiting := uint64(0)
				if !x.Lost {
					waiting = uint64(len(x.Todo))
				}
				out = append(out, map[string]any{"peer": x.Peer, "root": x.RootID, "lost": x.Lost, "waiting": waiting})
			}
			return out, nil
		}},
	}
}
