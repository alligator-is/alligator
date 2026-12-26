package alligator

// Who has a say about the appKey of the network, and who may have it (SPEC 2.6, PLANUNG GS1, GS13):
// whose renewals a node accepts, whom it hands the keys, and whether it renews them itself. Same
// behaviour as js/src/key-trust.ts and rust/src/key_trust.rs.
//
// Devices, held tokens, records and renewals.todo are read under n.mu, which is taken before the lock
// of the ring, never after it.

import (
	"bytes"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// KeyRenewRight is the right to renew the key of the network, given by a root without a scope. There
// is no method of this name.
const KeyRenewRight = "node.key.renew"

// KeyTrust is what the node says about itself and its peers, beyond its files.
type KeyTrust struct {
	Setup *NodeSetup
	// OwnRoot is the root ID of the own key.
	OwnRoot []byte
	// Named are the peers the own node.json names (peers, connect.keep, relay.use), as hex.
	Named map[string]bool
	// Calls are what a token may be limited to: the methods of this node, and node.forward.open for
	// each of its targets. Their Peer and Now do not count.
	Calls func() []CallFacts
}

// OwnRootOf is the root ID of the own key of a node.
func OwnRootOf(n *NodeSetup) ([]byte, error) {
	id, _, err := OwnRootID(n.Handshake.Seed, n.Handshake.Profile)
	return id, err
}

// strictRoots are the roots without a scope besides the own key: only their word counts on such a
// node.
func strictRoots(t *KeyTrust) [][]byte {
	return slices.DeleteFunc(unscopedRoots(t.Setup.Authorizer), func(id []byte) bool { return bytes.Equal(id, t.OwnRoot) })
}

func inviteDevices(n *NodeSetup) []OwnDevice { return LoadInviteDevices(filepath.Dir(n.Path)).Devices }

// heldOrigin is a held token of an invitation: where it came from, and the root that issued it.
type heldOrigin struct {
	token  []byte
	ref    []byte
	from   heldFrom
	rootID []byte // nil if it is not known
}

// heldOrigins are the held tokens of invitations. Under n.mu.
func heldOrigins(n *NodeSetup) []heldOrigin {
	dir := HeldDir(n.Path)
	var out []heldOrigin
	for _, b := range n.held {
		ref := TokenRef(b.Token)
		if from, ok := loadHeldFrom(dir, ref); ok {
			root, _ := loadHeldRoot(dir, ref)
			out = append(out, heldOrigin{b.Token, ref, from, root})
		}
	}
	return out
}

// followed are the inviting nodes through which this one came into the network (key in .from), with
// their invitation root. Under n.mu.
func followed(n *NodeSetup) []heldOrigin {
	return slices.DeleteFunc(heldOrigins(n), func(h heldOrigin) bool { return !h.from.Key })
}

// stillFollowed are those of followed that are not gone. Gone is who no longer keeps this node from
// following another one (2.6, PLANUNG NS5): the token has run out, or the inviting node is excluded and is
// not only a lost device. Under n.mu.
func stillFollowed(n *NodeSetup) []heldOrigin {
	r, now := NodeRing(n.Keys), n.Keys.Now()
	return slices.DeleteFunc(followed(n), func(h heldOrigin) bool {
		until, ok := tokenExpiry(h.token)
		return !ok || !until.After(now) || len(knownGroup(r, h.from, h.rootID)) == 0
	})
}

// isOrphan: a guest whose inviting node is gone. Nobody renews its key any more, until it follows
// another one. Under n.mu.
func isOrphan(n *NodeSetup) bool { return n.KeyTodo.Guest && len(stillFollowed(n)) == 0 }

// followOnly: from now on this node follows peer and its devices only, the others lose key and guest.
// Under n.mu.
func followOnly(n *NodeSetup, peer PeerID) error {
	for _, h := range followed(n) {
		if slices.Contains(fromGroup(h.from), peer) {
			continue
		}
		h.from.Key, h.from.Guest = false, false
		if err := saveHeldFrom(HeldDir(n.Path), h.ref, h.from); err != nil {
			return err
		}
	}
	return nil
}

// redeemedPeers are the peers that have redeemed an invitation of this node. Under n.mu.
func redeemedPeers(n *NodeSetup) []PeerID {
	var out []PeerID
	for _, r := range LoadInviteRecords(filepath.Dir(n.Path)) {
		for _, x := range r.Redeemed {
			out = append(out, PeerID(x.Peer))
		}
	}
	return out
}

// followsInviter: does the inviting node peer count for the key from now on? Only the one through
// which this node comes into the network: not if it still follows another one, and not if others
// came in through it. Otherwise two nodes that invite each other could exclude each other's devices.
// That others came in through it is written down (Founder): the records that show it can go.
// Under n.mu.
func followsInviter(n *NodeSetup, peer PeerID) (bool, error) {
	own, ok := ReadInviteDevices(filepath.Dir(n.Path))
	if !ok {
		return false, NewCallError(CodeInternal, inviteDevicesUnreadable)
	}
	if now := stillFollowed(n); len(now) > 0 {
		return slices.ContainsFunc(now, func(f heldOrigin) bool { return slices.Contains(fromGroup(f.from), peer) }), nil
	}
	return n.KeyTodo.Guest || (!n.KeyTodo.Founder && len(own.Devices) == 0 && len(redeemedPeers(n)) == 0), nil
}

// followsAnother: does this node still follow another inviting node? Two invitations may be accepted
// at the same time. Under n.mu.
func followsAnother(n *NodeSetup, peer PeerID) bool {
	now := stillFollowed(n)
	return len(now) > 0 && !slices.ContainsFunc(now, func(f heldOrigin) bool { return slices.Contains(fromGroup(f.from), peer) })
}

// NoteRole settles what this node is for the key of the network and writes it down (2.6): at the
// start, and before it accepts an invitation. A guest stays a guest, and a node that is none never
// becomes one.
//
//   - What the own tokens say counts first (guest in .from, or key from a node that is no own device):
//     also if renewals.todo is gone.
//   - A folder from before 0.156 says nothing: no renewals.todo, and no .from with key or settled.
//     There the node came in through the first one whose invitation it accepted, if nobody had redeemed
//     an invitation of this node before. An own device is never that one, nor is who came in through
//     this node.
//   - Otherwise a node with own devices, with accepted invitations or with redeemed ones of its own is
//     a founder.
//
// After that every .from of an invitation says settled, so this is never read from the files a second
// time. A token that is only bound to a node (.from without .root, as alligator allow writes it) is no
// invitation and says nothing.
func NoteRole(n *NodeSetup) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	return noteRole(n)
}

// noteRole is NoteRole under n.mu.
func noteRole(n *NodeSetup) error {
	dir := filepath.Dir(n.Path)
	// without the list an own device could pass for the inviting node
	list, ok := ReadInviteDevices(dir)
	if !ok {
		return nil
	}
	t := &n.KeyTodo
	_, err := os.Stat(filepath.Join(dir, KeyTodoFile))
	missing, before := err != nil, *t
	var devices []PeerID
	for _, d := range list.Devices {
		devices = append(devices, PeerID(d.Peer))
	}
	files := slices.DeleteFunc(heldOrigins(n), func(f heldOrigin) bool { return f.rootID == nil || f.from.Back != "" })
	if !t.Guest && !t.Founder {
		// who redeemed an invitation of this node; its counter-tokens and what it renewed for a device are none
		var through []InviteRedemption
		for _, r := range LoadInviteRecords(dir) {
			if isInvitation(r) {
				through = append(through, r.Redeemed...)
			}
		}
		switch {
		case slices.ContainsFunc(files, func(f heldOrigin) bool { return f.from.Guest || (f.from.Key && !slices.Contains(devices, f.from.Peer)) }):
			t.Guest = true
		case missing && !slices.ContainsFunc(files, func(f heldOrigin) bool { return f.from.Key || f.from.Settled }):
			own := slices.Clone(devices)
			for _, x := range through {
				own = append(own, PeerID(x.Peer))
			}
			first := -1
			for i, f := range files {
				if !slices.Contains(own, f.from.Peer) && (first < 0 || f.from.At < files[first].from.At) {
					first = i
				}
			}
			if first >= 0 && !slices.ContainsFunc(through, func(x InviteRedemption) bool { return files[first].from.At >= x.Time }) {
				files[first].from.Key = true
				t.Guest = true
			}
		}
		if !t.Guest && (len(devices) > 0 || len(files) > 0 || len(through) > 0) {
			t.Founder = true
		}
	}
	for _, f := range files {
		guest := f.from.Guest || (t.Guest && f.from.Key)
		if f.from.Settled && guest == f.from.Guest {
			continue
		}
		f.from.Guest, f.from.Settled = guest, true
		if err := saveHeldFrom(HeldDir(n.Path), f.ref, f.from); err != nil {
			return err
		}
	}
	if t.Guest != before.Guest || t.Founder != before.Founder {
		return SaveKeyTodo(dir, *t)
	}
	return nil
}

// lostIDs are the peer IDs and roots of lost devices, the own ones and those of inviting nodes; false if
// the list of the own devices cannot be read. Whom an inviting node names as its device nobody has
// checked, so its word counts here only for the node that invited, or if this node follows it with the
// key anyway; about the own devices nobody else decides (PLANUNG IW2). Under n.mu.
func lostIDs(n *NodeSetup) ([][]byte, bool) {
	devices, ok := ReadInviteDevices(filepath.Dir(n.Path))
	var out, own [][]byte
	for _, d := range devices.Devices {
		if d.Lost {
			out = append(out, d.Peer, d.RootID)
		} else {
			own = append(own, d.Peer)
		}
	}
	for _, h := range heldOrigins(n) {
		for _, p := range h.from.Lost {
			if (h.from.Key || p == inviterOf(h.from)) && !hasID(own, []byte(p)) {
				out = append(out, []byte(p))
			}
		}
	}
	return out, ok
}

// isLost: is it a lost device? Neither does its word count, nor does it get anything. If the list of the
// own devices cannot be read, everybody might be one. id is a peer ID or a root ID. Under n.mu.
func isLost(n *NodeSetup, id []byte) bool {
	lost, ok := lostIDs(n)
	return !ok || hasID(lost, id)
}

// ownIDs are this node and its devices that are not lost: their peer IDs and roots. Under n.mu.
func ownIDs(t *KeyTrust) [][]byte {
	n := t.Setup
	out := [][]byte{[]byte(n.Identity.PeerID), t.OwnRoot}
	if n.InviteRoot != nil {
		out = append(out, n.InviteRoot.ID)
	}
	for _, d := range inviteDevices(n) {
		if !d.Lost {
			out = append(out, d.Peer, d.RootID)
		}
	}
	return out
}

// FirmIDs: whose renewals stay here whatever another one says: the roots the settings name, otherwise the
// node itself.
func FirmIDs(t *KeyTrust) [][]byte {
	if strict := strictRoots(t); len(strict) > 0 {
		return strict
	}
	n := t.Setup
	out := [][]byte{[]byte(n.Identity.PeerID), t.OwnRoot}
	if n.InviteRoot != nil {
		out = append(out, n.InviteRoot.ID)
	}
	return out
}

// trustsRenewal: does a renewal count here that from hands over (GS1), and because of whom? It is asked
// when the renewal arrives, whatever time it names. ring is the one it is to be taken into, path on whose
// word it came to from, which is empty for one without a peer. Under n.mu.
//
//   - A node with roots without a scope: only one of them may have signed, whatever others say about it,
//     or a peer whose token from such a root gives it node.key.renew now.
//   - Any other node, e.g. that of a person: itself or one of its devices has signed; or the node through
//     which it came into the network, or a device of that one. It does not know everybody who may sign
//     there: it is enough if one of these hands it over, who has checked it. Then it counts on its word
//     and that of those before it (path), and only as long as none of them is excluded. But nobody else
//     excludes this node or its devices.
func trustsRenewal(t *KeyTrust, ring *KeyRing, from PeerID, r Renewal, e RenewalEntry, path [][]byte) (RenewalTrust, bool) {
	n, no := t.Setup, RenewalTrust{}
	strict, firm := strictRoots(t), RenewalTrust{Firm: FirmIDs(t)}
	if hasID(strict, r.Signer) {
		return firm, true
	}
	if IsExcluded(ring, r.Signer) || isLost(n, r.Signer) {
		return no, false
	}
	if len(strict) > 0 {
		return firm, signsForRoots(t, strict, r.Signer, e, n.Keys.Now())
	}
	own := ownIDs(t)
	if hasID(own, r.Signer) {
		return firm, true
	}
	if slices.ContainsFunc(own, func(id []byte) bool { return marksOut(r, RenewalMarkOf(id)) }) {
		return no, false
	}
	bring := from != "" && hasID(own, []byte(from))
	for _, f := range followed(n) {
		group := knownGroup(ring, f.from, f.rootID)
		if len(group) == 0 {
			continue
		}
		if slices.Contains(group, PeerID(r.Signer)) || (f.rootID != nil && bytes.Equal(f.rootID, r.Signer)) {
			return firm, true
		}
		bring = bring || from != "" && slices.Contains(group, from)
	}
	if !bring || len(path) >= MaxRenewalPath {
		return no, false
	}
	by := append([][]byte{RenewalMarkOf([]byte(from))}, path...)
	lost, _ := lostIDs(n)
	for i, id := range lost {
		lost[i] = RenewalMarkOf(id)
	}
	if slices.ContainsFunc(by, func(p []byte) bool { return IsMarkedOut(ring, p) || hasID(lost, p) }) {
		return no, false
	}
	return RenewalTrust{By: by, Firm: firm.Firm}, true
}

// signsForRoots: is the signer one of these roots, or does the token that came along give it the
// right at this time?
func signsForRoots(t *KeyTrust, strict [][]byte, signer []byte, e RenewalEntry, at time.Time) bool {
	return hasID(strict, signer) || (e.Token != nil && bundleAllows(t.Setup.Authorizer, signer, *e.Token, KeyRenewRight, at, strict))
}

// MayHaveKeys: may this peer have the keys of the network from this node, now (GS13)? Not whoever is
// excluded or lost. Otherwise whoever shows a token that is valid at this moment, the own devices, the
// inviting nodes, and whom the own node.json names. That a peer is admitted is not enough: it stays so
// after its token was revoked.
func MayHaveKeys(t *KeyTrust, peer PeerID) bool {
	n, id := t.Setup, []byte(peer)
	n.mu.Lock()
	lost := isLost(n, id)
	n.mu.Unlock()
	if lost || IsExcluded(NodeRing(n.Keys), id) {
		return false
	}
	if t.Named[hex.EncodeToString(id)] || (n.RPC.Access != nil && isKnownPeer(n.RPC.Access, id)) {
		return true
	}
	return holdsValidToken(n.Authorizer, id, n.Keys.Now(), t.Calls())
}

// KeyRole: does this node renew the key of the network itself?
type KeyRole string

const (
	// KeyLeads: yes.
	KeyLeads KeyRole = "leads"
	// KeyFollows: the node that invited this one does.
	KeyFollows KeyRole = "follows"
	// KeyRight: a root manages the network, and no own token gives this node node.key.renew.
	KeyRight KeyRole = "right"
	// KeyAlone: it invites nobody, so nobody would follow it.
	KeyAlone KeyRole = "alone"
)

// keyRole is the role of this node at this time, and with KeyLeads what it signs with. Under n.mu.
func keyRole(t *KeyTrust, at time.Time) (KeyRole, RenewalSigner) {
	n := t.Setup
	if strict := strictRoots(t); len(strict) > 0 {
		self := []byte(n.Identity.PeerID)
		for _, b := range n.held {
			if bundleAllows(n.Authorizer, self, b, KeyRenewRight, at, strict) {
				return KeyLeads, RenewalSigner{Identity: &n.Identity, Token: &b}
			}
		}
		return KeyRight, RenewalSigner{}
	}
	switch {
	case n.KeyTodo.Guest:
		return KeyFollows, RenewalSigner{}
	case n.InviteRoot != nil:
		return KeyLeads, RenewalSigner{Root: n.InviteRoot}
	}
	return KeyAlone, RenewalSigner{}
}

// isShutOut: has somebody excluded this node in a network with a root? Then its renewals count nowhere,
// whatever it says itself. Under n.mu.
func isShutOut(t *KeyTrust) bool {
	n := t.Setup
	return len(strictRoots(t)) > 0 && IsExcluded(NodeRing(n.Keys), []byte(n.Identity.PeerID))
}

// countsAt: does the word of this renewal of the ring count at this time on nodes that hear of it only
// then? With a token only while it is valid. Under n.mu.
func countsAt(t *KeyTrust, ring *KeyRing, r Renewal, e RenewalEntry, at time.Time) bool {
	strict := strictRoots(t)
	if hasID(strict, r.Signer) {
		return true
	}
	if IsExcluded(ring, r.Signer) || isLost(t.Setup, r.Signer) {
		return false
	}
	return len(strict) == 0 || signsForRoots(t, strict, r.Signer, e, at)
}

// OfferedRenewals are the renewals of its ring that this node hands over. One whose signer no longer
// counts, e.g. because its token has run out, others would refuse and ask for again and again: it is left
// out if the rest says the same.
func OfferedRenewals(t *KeyTrust, ring *KeyRing) []KnownRenewal {
	n := t.Setup
	n.mu.Lock()
	defer n.mu.Unlock()
	now := n.Keys.Now()
	good := slices.DeleteFunc(slices.Clone(ring.Renewals), func(x KnownRenewal) bool { return !countsAt(t, ring, x.Renewal, x.Entry, now) })
	if len(good) == len(ring.Renewals) || !SayAll(ring, renewalsOnly(good), uint64(now.UnixMilli()), nil) {
		return ring.Renewals
	}
	return good
}
