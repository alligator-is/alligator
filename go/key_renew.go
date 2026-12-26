package alligator

// A node renews the appKey of its network itself (SPEC 2.6, PLANUNG GS2, GS5): on request, when an own
// device is lost, for those who are to be excluded, and when two nodes have renewed at the same time
// and one of them did not know an exclusion. Same behaviour as js/src/key-renew.ts and
// rust/src/key_renew.rs.
//
// Everything here runs under n.mu, so that a request, a lost device and the duty of the node come one
// after the other; Changed is called without it, and only then renewals.todo is saved (tellRenewed).

import (
	"cmp"
	"context"
	"fmt"
	"maps"
	"math/rand/v2"
	"path/filepath"
	"slices"
	"time"
)

const (
	// KeyRenewEvery: by itself a node renews at most this often; who is to be excluded waits until
	// then, except lost devices.
	KeyRenewEvery = 7 * 24 * time.Hour
	// KeyRenewSpread: several nodes may have the same reason to renew: each waits a random part of
	// this time.
	KeyRenewSpread = time.Hour
	// KeyRenewLost is the same for a lost device: the node where it was reported does it at once, the
	// others only if that one did not.
	KeyRenewLost = 10 * time.Minute
	// KeyResign: a renewal whose token runs out within this time is signed once more.
	KeyResign = 7 * 24 * time.Hour
)

// AdminKeyMethodIDs are the method IDs of the two admin methods.
type AdminKeyMethodIDs struct{ Status, Renew uint64 }

// AdminKeyIDs if the caller picks no others.
var AdminKeyIDs = AdminKeyMethodIDs{Status: 95, Renew: 96}

// KeyRenew is the renewing of a running node.
type KeyRenew struct {
	Trust *KeyTrust
	// Changed: the ring has something new from this node: write it, cut off who is excluded, tell the
	// peers.
	Changed func()
	// Part of the waiting times, 0 to 1: drawn once per start.
	Part float64

	missing uint64 // since when an exclusion is missing in the newest key (Unix time in ms); 0 = none
}

// NewKeyRenew creates it; part nil: a random one.
func NewKeyRenew(t *KeyTrust, changed func(), part *float64) *KeyRenew {
	k := &KeyRenew{Trust: t, Changed: changed, Part: rand.Float64()}
	if part != nil {
		k.Part = *part
	}
	return k
}

// KeyRenewRequest is what an admin asks for; Later: no new key within 7 days after the last one, who is
// to be excluded waits.
type KeyRenewRequest struct {
	Fast, Later bool
	Out, Back   []PeerID
}

var keyRefused = map[KeyRole]string{
	KeyFollows: "the node that invited this one renews the key",
	KeyRight:   "no token gives this node the right to renew the key",
	KeyAlone:   "invitations are off, no other node would follow",
}

// partMs is a part of a duration in ms, as the times in a renewal.
func partMs(part float64, d time.Duration) float64 { return part * float64(d/time.Millisecond) }

// excludedIDs: peer ID and invitation root of an own device, otherwise only the peer ID: both are
// excluded.
func excludedIDs(devices []OwnDevice, peers []PeerID) [][]byte {
	var out [][]byte
	for _, p := range peers {
		out = append(out, []byte(p))
		if i := slices.IndexFunc(devices, func(d OwnDevice) bool { return PeerID(d.Peer) == p }); i >= 0 {
			out = append(out, devices[i].RootID)
		}
	}
	return out
}

// ownPeers are this node and its devices that are not lost.
func ownPeers(n *NodeSetup, devices []OwnDevice) []PeerID {
	out := []PeerID{n.Identity.PeerID}
	for _, d := range devices {
		if !d.Lost {
			out = append(out, PeerID(d.Peer))
		}
	}
	return out
}

// renewKey renews the key now and excludes everybody who was waiting for it. The own devices come back
// if somebody has excluded them, e.g. a thief with one of them. Returns from when the new key applies.
// Without an error the ring has it, and tellRenewed has to follow. Under n.mu.
func renewKey(k *KeyRenew, c KeyRenewRequest) (from uint64, err error) {
	n := k.Trust.Setup
	now := n.Keys.Now()
	nowMs := uint64(now.UnixMilli())
	role, signer := keyRole(k.Trust, now)
	if role != KeyLeads {
		return 0, badRequest("%s", keyRefused[role])
	}
	if fromFuture(NodeRing(n.Keys), nowMs) > 0 {
		return 0, badRequest("%s", renewalFuture)
	}
	// without the list a lost device would keep its root, and an own one could stay excluded
	list, ok := ReadInviteDevices(filepath.Dir(n.Path))
	if !ok {
		return 0, NewCallError(CodeInternal, inviteDevicesUnreadable)
	}
	devices := list.Devices
	own := ownPeers(n, devices)
	asked := slices.Clone(c.Out)
	for _, x := range waitingPeers(&n.KeyTodo) {
		asked = append(asked, x.Peer)
	}
	var peers []PeerID
	for _, p := range asked {
		if !slices.Contains(peers, p) && !slices.Contains(c.Back, p) && !slices.Contains(own, p) {
			peers = append(peers, p)
		}
	}
	trust := RenewalTrust{Firm: FirmIDs(k.Trust)}
	change := RenewalChange{Fast: c.Fast, Out: excludedIDs(devices, peers), Firm: trust.Firm}
	ChangeRing(n.Keys, func(ring *KeyRing) {
		// who is named is readmitted in any case: others may have heard of an exclusion that this node has not
		change.Back = append(excludedIDs(devices, c.Back), slices.DeleteFunc(excludedIDs(devices, own), func(id []byte) bool { return !IsExcluded(ring, id) })...)
		// one place is for the node itself, if somebody has excluded it
		if len(change.Out)+len(change.Back) >= MaxRenewalMarks {
			err = badRequest("at most %d exclusions and readmissions at once", MaxRenewalMarks-1)
			return
		}
		var entry RenewalEntry
		var key string
		if entry, key, err = MakeRenewal(ring, signer, nowMs, change, ""); err != nil {
			return
		}
		if took := TakeRenewal(ring, entry, []string{key}, nowMs, func(Renewal, RenewalEntry) (RenewalTrust, bool) { return trust, true }); took != "ok" {
			err = NewCallError(CodeInternal, "own renewal: "+took)
			return
		}
		from = RingKeys(ring)[0].From
	})
	if err != nil {
		return 0, err
	}
	for _, p := range peers {
		PutKeyTodo(&n.KeyTodo, KeyTodoPeer{Peer: p, Since: nowMs, State: KeyTodoDone})
	}
	for _, p := range c.Back {
		DropKeyTodo(&n.KeyTodo, p)
	}
	k.missing = 0
	if n.RPC.Audit != nil {
		Audit(n.RPC.Audit, "invite", nil, "", fmt.Sprintf("key renewed, %d out", len(peers)), time.Now())
	}
	return from, nil
}

func saveNodeTodo(n *NodeSetup) error { return SaveKeyTodo(filepath.Dir(n.Path), n.KeyTodo) }

// tellRenewed is what follows renewKey: first the ring is written and the others hear of it, then the list
// is saved. If the node ends between the two, nobody is written down as excluded who is not. Without n.mu.
func tellRenewed(k *KeyRenew) error {
	n := k.Trust.Setup
	k.Changed()
	n.mu.Lock()
	defer n.mu.Unlock()
	return saveNodeTodo(n)
}

// alsoKnown: whom this node knows as other devices of somebody who is to be excluded, and who stays: an
// exclusion names a peer, not a person. The caller hears of them and may exclude them too. own are this
// node and its devices. Under n.mu.
func alsoKnown(n *NodeSetup, out, own []PeerID) []PeerID {
	ring, also := NodeRing(n.Keys), []PeerID{}
	for _, h := range heldOrigins(n) {
		group := fromGroup(h.from)
		if !slices.ContainsFunc(group, func(p PeerID) bool { return slices.Contains(out, p) }) {
			continue
		}
		for _, p := range group {
			if !slices.Contains(also, p) && !slices.Contains(out, p) && !slices.Contains(own, p) && !IsExcluded(ring, []byte(p)) {
				also = append(also, p)
			}
		}
	}
	return also
}

// KeyRenewAnswer is the answer to a KeyRenewRequest.
type KeyRenewAnswer struct {
	// From when the new key applies (Unix time in ms); 0: there is none yet.
	From uint64
	// Also are other known devices of the excluded peers: they stay unless they are excluded too.
	Also []PeerID
}

// RequestRenewal is admin.key.renew: checks the request; with Later it may only note who is to be
// excluded. Not too many in a row. After an error a From says that there is a new key all the same: only
// renewals.todo could not be saved.
func RequestRenewal(k *KeyRenew, c KeyRenewRequest) (KeyRenewAnswer, error) {
	n := k.Trust.Setup
	n.mu.Lock()
	a, err := requestRenewal(k, c)
	n.mu.Unlock()
	if a.From > 0 {
		err = tellRenewed(k)
	}
	return a, err
}

// requestRenewal is RequestRenewal under n.mu; with a From tellRenewed has to follow.
func requestRenewal(k *KeyRenew, c KeyRenewRequest) (a KeyRenewAnswer, err error) {
	n := k.Trust.Setup
	now := n.Keys.Now()
	nowMs := uint64(now.UnixMilli())
	if role, _ := keyRole(k.Trust, now); role != KeyLeads {
		return a, badRequest("%s", keyRefused[role])
	}
	if isShutOut(k.Trust) {
		return a, badRequest("this node is excluded itself: somebody else has to readmit it")
	}
	own := ownPeers(n, inviteDevices(n))
	for _, p := range c.Out {
		if p == n.Identity.PeerID {
			return a, badRequest("this node cannot exclude itself")
		}
		if slices.Contains(own, p) {
			return a, badRequest("an own device: report it lost instead")
		}
	}
	ring := NodeRing(n.Keys)
	room := RoomForRenewal(ring, nowMs)
	back := slices.DeleteFunc(slices.Clone(c.Back), func(p PeerID) bool { return !IsExcluded(ring, []byte(p)) })
	// Before anything is noted. Who is to be excluded now does not wait: a thief could use up the room.
	urgent := !c.Later && len(c.Out) > 0
	if !room && !urgent && (!c.Later || len(back) > 0) {
		return a, NewCallError(CodeTooMany, "renewed too often: wait until the next key applies")
	}
	a.Also = alsoKnown(n, c.Out, own)
	if !c.Later {
		a.From, err = renewKey(k, c)
		return a, err
	}
	before := slices.Clone(n.KeyTodo.Peers)
	for _, p := range c.Out {
		PutKeyTodo(&n.KeyTodo, KeyTodoPeer{Peer: p, Since: nowMs, State: KeyTodoWait})
	}
	for _, p := range c.Back {
		if slices.ContainsFunc(waitingPeers(&n.KeyTodo), func(x KeyTodoPeer) bool { return x.Peer == p }) {
			DropKeyTodo(&n.KeyTodo, p)
		}
	}
	if err := saveNodeTodo(n); err != nil {
		// the caller hears that it failed: then nobody is excluded later either
		n.KeyTodo.Peers = before
		return a, err
	}
	if len(back) == 0 && (!room || nowMs < nextOwnRenewal(ring)) {
		return a, nil
	}
	c.Back = back
	if a.From, err = renewKey(k, c); err != nil {
		// the same if it could not renew
		n.KeyTodo.Peers = before
		return a, cmp.Or(saveNodeTodo(n), err)
	}
	return a, nil
}

// nextOwnRenewal: from when on this node renews by itself again.
func nextOwnRenewal(r *KeyRing) uint64 {
	seq := RingKeys(r)[0].Seq
	if r.Last != nil {
		seq = max(seq, r.Last.Seq)
	}
	return seq + durationMs(KeyRenewEvery)
}

// DeviceLost: an own device is lost: where it was reported, the key is renewed at once and takes over
// after an hour. The other own devices wait whether that one could do it. True if there is a new key.
func DeviceLost(k *KeyRenew, peer PeerID, reported bool) (bool, error) {
	n := k.Trust.Setup
	n.mu.Lock()
	renewed, err := deviceLost(k, peer, reported)
	n.mu.Unlock()
	if renewed {
		err = tellRenewed(k)
	}
	return renewed, err
}

func deviceLost(k *KeyRenew, peer PeerID, reported bool) (bool, error) {
	n := k.Trust.Setup
	if role, _ := keyRole(k.Trust, n.Keys.Now()); role != KeyLeads || isShutOut(k.Trust) {
		return false, nil
	}
	PutKeyTodo(&n.KeyTodo, KeyTodoPeer{Peer: peer, Since: keysNowMs(n.Keys), State: KeyTodoSoon})
	if !reported {
		return false, saveNodeTodo(n)
	}
	if _, err := renewKey(k, KeyRenewRequest{Fast: true}); err != nil {
		// made up for by KeyDuty, also after a new start
		return false, cmp.Or(saveNodeTodo(n), err)
	}
	return true, nil
}

// settleKeyTodo takes out who has been excluded meanwhile by somebody else, or invited again, and whose
// exclusion is long over. A lost device that is no longer excluded is to be excluded again: only a node
// that did not know of the loss can have readmitted it. Under n.mu.
func settleKeyTodo(n *NodeSetup) error {
	nowMs := keysNowMs(n.Keys)
	before := len(n.KeyTodo.Peers)
	n.KeyTodo.Peers = slices.DeleteFunc(n.KeyTodo.Peers, func(x KeyTodoPeer) bool {
		return x.State == KeyTodoDone && x.Since+durationMs(RenewalMarkKeep) <= nowMs
	})
	if len(n.KeyTodo.Peers) != before {
		if err := saveNodeTodo(n); err != nil {
			return err
		}
	}
	ring, changed := NodeRing(n.Keys), false
	lost := map[PeerID]bool{} // not excluded, or not with its invitation root
	for _, d := range inviteDevices(n) {
		if d.Lost && !(IsExcluded(ring, d.Peer) && IsExcluded(ring, d.RootID)) {
			lost[PeerID(d.Peer)] = true
		}
	}
	for i := range n.KeyTodo.Peers {
		if x := &n.KeyTodo.Peers[i]; x.State == KeyTodoDone && lost[x.Peer] {
			x.State, x.Since = KeyTodoSoon, nowMs
			changed = true
		}
	}
	// Done, but the ring says nothing about it: renewals.key was not written any more, or it is gone. Not
	// at the very end, when the ring has already dropped it.
	told := map[string]bool{}
	if slices.ContainsFunc(n.KeyTodo.Peers, func(x KeyTodoPeer) bool { return x.State == KeyTodoDone }) {
		for _, m := range RingMarks(ring) {
			told[string(m.Who)] = true
		}
	}
	for i := range n.KeyTodo.Peers {
		x := &n.KeyTodo.Peers[i]
		if x.State == KeyTodoDone && x.Since+durationMs(RenewalMarkKeep-24*time.Hour) > nowMs && !told[string(RenewalMarkOf([]byte(x.Peer)))] {
			x.State = KeyTodoWait
			changed = true
		}
	}
	waiting := waitingPeers(&n.KeyTodo)
	var records []InviteRecord
	if len(waiting) > 0 {
		records = LoadInviteRecords(filepath.Dir(n.Path))
	}
	for _, x := range waiting {
		switch {
		case IsExcluded(ring, []byte(x.Peer)) && !lost[x.Peer]:
			i := slices.IndexFunc(n.KeyTodo.Peers, func(y KeyTodoPeer) bool { return y.Peer == x.Peer })
			n.KeyTodo.Peers[i].State = KeyTodoDone
		// invited again: only an invitation made after that counts, an older one the peer may have known all along
		case slices.ContainsFunc(records, func(r InviteRecord) bool {
			return r.Created*1000 > x.Since && slices.ContainsFunc(r.Redeemed, func(y InviteRedemption) bool { return PeerID(y.Peer) == x.Peer && y.Time*1000 > x.Since })
		}):
			DropKeyTodo(&n.KeyTodo, x.Peer)
		default:
			continue
		}
		changed = true
	}
	if !changed {
		return nil
	}
	return saveNodeTodo(n)
}

// KeyDuty looks whether there is a reason to renew, or to sign once more; called again and again while
// the node runs. After an error the next call tries again.
func KeyDuty(k *KeyRenew) error {
	n := k.Trust.Setup
	n.mu.Lock()
	news, renewed, err := keyDuty(k)
	n.mu.Unlock()
	switch {
	case renewed:
		return tellRenewed(k)
	case news:
		k.Changed()
	}
	return err
}

// keyDuty is KeyDuty under n.mu. renewed: there is a new key, and tellRenewed has to follow; news: the
// ring was only signed once more, and Changed is to be called.
func keyDuty(k *KeyRenew) (news, renewed bool, err error) {
	n := k.Trust.Setup
	// as long as nobody knows who is lost, no renewal seems to count: it would sign with every look
	if _, ok := ReadInviteDevices(filepath.Dir(n.Path)); !ok {
		return false, false, nil
	}
	if err := settleKeyTodo(n); err != nil {
		return false, false, err
	}
	ring, nowMs := NodeRing(n.Keys), keysNowMs(n.Keys)
	// as long as the last renewal is from the future, none can follow it: the status says so
	if fromFuture(ring, nowMs) > 0 {
		return false, false, nil
	}
	waiting := waitingPeers(&n.KeyTodo)
	missing := MissesExclusion(ring, nowMs)
	if !missing {
		k.missing = 0
	}
	if len(waiting) == 0 && len(ring.Renewals) == 0 {
		return false, false, nil
	}
	role, signer := keyRole(k.Trust, n.Keys.Now())
	if role != KeyLeads || isShutOut(k.Trust) {
		return false, false, nil
	}
	renew := func(fast bool) (news, renewed bool, err error) {
		_, err = renewKey(k, KeyRenewRequest{Fast: fast})
		return false, err == nil, err
	}
	// is this so long ago that the part of d of this node is over?
	over := func(since uint64, d time.Duration) bool { return float64(nowMs) >= float64(since)+partMs(k.Part, d) }
	soon := slices.DeleteFunc(slices.Clone(waiting), func(x KeyTodoPeer) bool { return x.State != KeyTodoSoon })
	if slices.ContainsFunc(soon, func(x KeyTodoPeer) bool { return over(x.Since, KeyRenewLost) }) {
		return renew(true)
	}
	if missing {
		if k.missing == 0 {
			k.missing = nowMs
		}
		newest := RingKeys(ring)[0]
		fast, wait := false, KeyRenewSpread
		if newest.From-newest.Seq <= durationMs(RenewalFast) {
			fast, wait = true, KeyRenewLost
		}
		if !over(k.missing, wait) {
			return false, false, nil
		}
		return renew(fast)
	}
	if len(waiting) > len(soon) && over(nextOwnRenewal(ring), KeyRenewSpread) {
		return renew(false)
	}
	if len(ring.Renewals) == 0 {
		return false, false, nil
	}
	news, err = resignKeys(k, signer, nowMs)
	return news, false, err
}

// resignKeys signs once more what the ring says if the word of its renewals does not last: who hears of
// a renewal only later has to be able to check the token of its signer. Not all at the same time. Under
// n.mu; true if there is a new renewal.
func resignKeys(k *KeyRenew, signer RenewalSigner, nowMs uint64) (bool, error) {
	n := k.Trust.Setup
	ahead := time.UnixMilli(int64(float64(nowMs+durationMs(KeyResign)) - partMs(k.Part, KeyResign/7)))
	ring := NodeRing(n.Keys)
	var lasting []Renewal
	for _, x := range ring.Renewals {
		if countsAt(k.Trust, ring, x.Renewal, x.Entry, ahead) {
			lasting = append(lasting, x.Renewal)
		}
	}
	if SayAll(ring, lasting, nowMs, signerID(signer)) {
		return false, nil
	}
	if role, _ := keyRole(k.Trust, ahead); role != KeyLeads {
		return false, nil
	}
	news, trust := false, RenewalTrust{Firm: FirmIDs(k.Trust)}
	var err error
	ChangeRing(n.Keys, func(r *KeyRing) {
		var entry RenewalEntry
		if entry, err = ResignRenewal(r, signer, nowMs); err == nil {
			news = TakeRenewal(r, entry, nil, nowMs, func(Renewal, RenewalEntry) (RenewalTrust, bool) { return trust, true }) == "ok"
		}
	})
	return news, err
}

// KeyStatus is admin-key-status (appendix C): never a key, only times and who is excluded, as far as
// this node knows the peer.
func KeyStatus(k *KeyRenew) map[string]any {
	n := k.Trust.Setup
	n.mu.Lock()
	defer n.mu.Unlock()
	ring, nowMs := NodeRing(n.Keys), keysNowMs(n.Keys)
	role, _ := keyRole(k.Trust, n.Keys.Now())
	since, next, old := keyTimes(ring, nowMs)
	s := map[string]any{"role": string(role), "since": since, "next": nil, "old": nil, "renews": nil}
	if next > 0 {
		s["next"] = next
	}
	if old > 0 {
		s["old"] = old
	}
	if at := fromFuture(ring, nowMs); at > 0 {
		s["future"] = at
	}
	known := map[string][]byte{} // by mark
	var roots [][]byte
	for _, d := range inviteDevices(n) {
		known[string(RenewalMarkOf(d.Peer))] = d.Peer
		roots = append(roots, RenewalMarkOf(d.RootID))
	}
	waiting := []any{}
	for _, x := range n.KeyTodo.Peers {
		known[string(RenewalMarkOf([]byte(x.Peer)))] = []byte(x.Peer)
		if x.State != KeyTodoDone {
			waiting = append(waiting, map[string]any{"peer": []byte(x.Peer), "time": x.Since})
		}
		if x.State == KeyTodoWait {
			s["renews"] = max(nextOwnRenewal(ring), nowMs)
		}
	}
	marks := slices.DeleteFunc(RingMarks(ring), func(m RenewalMark) bool { return !m.Out || hasID(roots, m.Who) })
	slices.SortStableFunc(marks, func(a, b RenewalMark) int { return cmp.Compare(b.At, a.At) })
	out := []any{}
	for _, m := range marks {
		x := map[string]any{"peer": nil, "time": m.At}
		if p, ok := known[string(m.Who)]; ok {
			x["peer"] = p
		}
		out = append(out, x)
	}
	s["out"], s["waiting"] = out, waiting
	return s
}

func peerIDsArg(v any, name string) ([]PeerID, error) {
	list, ok := v.([]any)
	if !ok || len(list) > MaxRenewalMarks {
		return nil, badRequest("args[0].%s: list of peer IDs", name)
	}
	out := make([]PeerID, len(list))
	for i, x := range list {
		b, _ := x.([]byte)
		p, err := ParsePeerID(b)
		if err != nil {
			return nil, badRequest("args[0].%s[%d]: not a valid peer ID", name, i)
		}
		out[i] = p
	}
	return out, nil
}

func keyRequestArg(args []any) (c KeyRenewRequest, err error) {
	if len(args) == 0 {
		return c, nil
	}
	m, ok := args[0].(map[any]any)
	if !ok || len(args) > 1 {
		return c, badRequest("[? {}]")
	}
	// the order of the encoded map, so that of two wrong fields the same one is named everywhere
	for _, name := range w5Keys(slices.Collect(maps.Keys(m))) {
		x := m[name]
		switch name {
		case "out":
			c.Out, err = peerIDsArg(x, "out")
		case "back":
			c.Back, err = peerIDsArg(x, "back")
		case "fast":
			c.Fast, ok = x.(bool)
		case "later":
			c.Later, ok = x.(bool)
		default:
			return c, badRequest("args[0].%v: unknown", name)
		}
		if !ok {
			return c, badRequest("args[0].%v: bool", name)
		}
		if err != nil {
			return c, err
		}
	}
	return c, nil
}

// AdminKeyMethods are admin.key.status [] and admin.key.renew [? {? fast, ? later, ? out, ? back}]
// (11.1).
func AdminKeyMethods(k *KeyRenew, ids AdminKeyMethodIDs) []ServiceMethod {
	return []ServiceMethod{
		{Name: "admin.key.status", ID: ids.Status, Describe: AdminDescribe["admin.key.status"], Handler: func(_ context.Context, q Request) (any, error) {
			if len(q.Args) != 0 {
				return nil, badRequest("[]")
			}
			return KeyStatus(k), nil
		}},
		{Name: "admin.key.renew", ID: ids.Renew, Describe: AdminDescribe["admin.key.renew"], Handler: func(_ context.Context, q Request) (any, error) {
			c, err := keyRequestArg(q.Args)
			if err != nil {
				return nil, err
			}
			a, err := RequestRenewal(k, c)
			if err != nil {
				return nil, err
			}
			also := make([]any, len(a.Also))
			for i, p := range a.Also {
				also[i] = []byte(p)
			}
			answer := map[string]any{"from": nil, "also": also}
			if a.From > 0 {
				answer["from"] = a.From
			}
			return answer, nil
		}},
	}
}
