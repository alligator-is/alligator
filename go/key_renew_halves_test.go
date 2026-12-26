package alligator

// Renewing that ends halfway (SPEC 2.6): it fails, the node ends in between, a clock was wrong, or only one
// device of somebody is excluded. Same cases in js/src/key-renew.test.ts and key-share.test.ts.

import (
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// breakDevices makes invites/devices unreadable; the result removes it.
func (x *renewBench) breakDevices() func() {
	x.t.Helper()
	file := filepath.Join(x.dir, InviteDir, InviteDevicesFile)
	if err := errors.Join(os.MkdirAll(filepath.Dir(file), 0o700), os.WriteFile(file, []byte("broken"), 0o600)); err != nil {
		x.t.Fatal(err)
	}
	return func() {
		x.t.Helper()
		if err := os.Remove(file); err != nil {
			x.t.Fatal(err)
		}
	}
}

func (x *renewBench) waiting() []PeerID {
	out := []PeerID{}
	for _, p := range waitingPeers(&x.n.KeyTodo) {
		out = append(out, p.Peer)
	}
	return out
}

// Later, and the renewal that follows fails: nobody waits, the caller has heard that it failed.
func TestKeyRenewLaterFails(t *testing.T) {
	x := renewNode(t, 1)
	x.request(KeyRenewRequest{Out: peersOf(8)})
	x.later(renewSpread)
	mend := x.breakDevices()
	x.refused(KeyRenewRequest{Later: true, Out: peersOf(9), Back: peersOf(8)}, CodeInternal, "cannot be read")
	wantEqual(t, "as before", []any{x.told, x.states(), KeyStatus(x.k)["waiting"]}, []any{1, []KeyTodoState{KeyTodoDone}, []any{}})
	mend()
	x.request(KeyRenewRequest{Fast: true})
	wantEqual(t, "out", []bool{x.out(8), x.out(9)}, []bool{true, false})
	// whoever was waiting before still does, although the request that failed would have taken them out
	x.request(KeyRenewRequest{Later: true, Out: peersOf(7)})
	mend = x.breakDevices()
	x.refused(KeyRenewRequest{Later: true, Back: peersOf(7, 8)}, CodeInternal, "cannot be read")
	mend()
	wantEqual(t, "7 still waits", []any{x.waiting(), x.states()}, []any{peersOf(7), []KeyTodoState{KeyTodoDone, KeyTodoWait}})
}

// The node ended before renewals.key was written, or the file is gone: who was excluded is excluded once
// more.
func TestKeyRenewEndedBetween(t *testing.T) {
	x := renewNode(t, 1)
	x.request(KeyRenewRequest{Out: slices.Repeat(peersOf(7), MaxRenewalMarks)}) // the same one counts once
	x.request(KeyRenewRequest{Out: peersOf(8)})
	x.request(KeyRenewRequest{Back: peersOf(8)})
	wantEqual(t, "out", []any{len(KeyStatus(x.k)["out"].([]any)), x.states()}, []any{1, []KeyTodoState{KeyTodoDone}})
	// the same folder without the ring
	y, part := &renewBench{t: t, dir: x.dir, clock: keysClockAt(x.now())}, 0.5
	trust := shareTrust(t, x.dir)
	y.n = trust.Setup
	y.n.Keys.Now = y.clock.now
	y.k = NewKeyRenew(trust, func() { y.told++ }, &part)
	wantEqual(t, "7 without the ring", y.out(7), false)
	y.duty()
	wantEqual(t, "once more", []any{y.told, y.out(7), y.out(8), y.states()}, []any{1, true, false, []KeyTodoState{KeyTodoDone}})
	y.duty()
	wantEqual(t, "once", y.told, 1)
	// what the ring has dropped after its time does not come back
	y.later(durationMs(RenewalMarkKeep - time.Hour))
	y.duty()
	wantEqual(t, "shortly before the end", y.states(), []KeyTodoState{KeyTodoDone})
	y.later(watchDay)
	y.duty()
	wantEqual(t, "after it", y.states(), []KeyTodoState{})
	// the ring says nothing about either: 5 is on its last day, 6 is not
	for b, left := range map[byte]time.Duration{5: 23 * time.Hour, 6: 25 * time.Hour} {
		PutKeyTodo(&y.n.KeyTodo, KeyTodoPeer{Peer: storesPeer(b), Since: y.now() - durationMs(RenewalMarkKeep-left), State: KeyTodoDone})
	}
	y.duty()
	wantEqual(t, "the last day", []bool{y.out(5), y.out(6)}, []bool{false, true})
}

// First the ring is written, then the list: otherwise somebody could be written down as excluded who is not.
func TestKeyRenewRingFirst(t *testing.T) {
	x := renewNode(t, 1, 2)
	var seen [][]KeyTodoState
	x.k.Changed = func() { seen = append(seen, x.states()) }
	x.request(KeyRenewRequest{Out: peersOf(9)})
	wantEqual(t, "on request", seen, [][]KeyTodoState{{}})
	x.devices([]byte{2}, 2)
	x.lost(2, true)
	wantEqual(t, "a lost device", seen[1:], [][]KeyTodoState{{KeyTodoDone}})
	x.later(watchDay)
	x.request(KeyRenewRequest{Later: true, Out: peersOf(8)})
	x.later(renewEvery + renewWait)
	x.duty()
	wantEqual(t, "by itself", seen[2:], [][]KeyTodoState{{KeyTodoDone, KeyTodoDone, KeyTodoWait}})
	wantEqual(t, "afterwards", x.states(), []KeyTodoState{KeyTodoDone, KeyTodoDone, KeyTodoDone})
}

// A renewal from the future: the status says until when nothing else is possible, and nothing is renewed by
// itself.
func TestKeyRenewFromFuture(t *testing.T) {
	x := renewNode(t, 1)
	future := func() any { return KeyStatus(x.k)["future"] }
	x.later(3 * watchDay)
	x.request(KeyRenewRequest{})
	if _, ok := KeyStatus(x.k)["future"]; ok {
		t.Error("it is not from the future yet")
	}
	// the clock is set right again
	x.clock.ms.Store(renewT0)
	wantEqual(t, "future", future(), x.now()+3*watchDay)
	x.refused(KeyRenewRequest{Out: peersOf(9)}, CodeBadRequest, "the last renewal is from the future: a clock is wrong")
	wantEqual(t, "nothing noted", []any{x.told, len(x.todo())}, []any{1, 0})
	PutKeyTodo(&x.n.KeyTodo, KeyTodoPeer{Peer: storesPeer(9), Since: x.now() - 60*watchDay, State: KeyTodoWait})
	PutKeyTodo(&x.n.KeyTodo, KeyTodoPeer{Peer: storesPeer(8), Since: x.now() - 60*watchDay, State: KeyTodoSoon})
	x.duty() // no error either: it does not even try
	wantEqual(t, "not by itself", []any{x.told, x.out(9), x.out(8)}, []any{1, false, false})
	x.later(3 * watchDay)
	x.request(KeyRenewRequest{Out: peersOf(9)})
	wantEqual(t, "then", []any{x.told, x.out(9), future()}, []any{2, true, nil})
}

// The answer names the other devices of somebody excluded, as far as this node knows them.
func TestKeyRenewAlsoKnown(t *testing.T) {
	x := renewNode(t, 1, 2)
	contact := func(inviter byte, devices, lost []byte) {
		t.Helper()
		b := shareGrant(t, inviter+100, 1, "echo", time.UnixMilli(int64(renewT0+90*watchDay)), "")
		x.n.held = append(x.n.held, *b)
		dir := HeldDir(x.n.Path)
		if err := errors.Join(os.MkdirAll(dir, 0o700), saveHeldFrom(dir, TokenRef(b.Token), heldFrom{Peer: storesPeer(inviter), At: 1, Devices: peersOf(devices...), Lost: peersOf(lost...)})); err != nil {
			t.Fatal(err)
		}
	}
	contact(3, []byte{4, 5, 6}, []byte{6})
	contact(7, []byte{8}, nil)
	also := func(what string, c KeyRenewRequest, want ...byte) {
		t.Helper()
		a, err := RequestRenewal(x.k, c)
		if err != nil {
			t.Fatal(what, err)
		}
		wantEqual(t, what, a.Also, peersOf(want...))
	}
	also("a stranger", KeyRenewRequest{Out: peersOf(9)})
	also("later", KeyRenewRequest{Later: true, Out: peersOf(3)}, 4, 5)
	also("two of them", KeyRenewRequest{Out: peersOf(3, 4)}, 5)
	also("who is excluded already is not named", KeyRenewRequest{Out: peersOf(5, 8)}, 7)
	also("nobody to exclude", KeyRenewRequest{Back: peersOf(5)})
	// over the method: always there, maybe empty
	for _, c := range []struct {
		out  byte
		want []any
	}{{9, []any{}}, {8, []any{peerOf(7)}}} {
		v, err := adminInvoke(t, AdminKeyMethods(x.k, AdminKeyIDs), "admin.key.renew", map[any]any{"out": []any{peerOf(c.out)}, "later": true})
		if m, ok := v.(map[string]any); err != nil || !ok {
			t.Errorf("%v %v", v, err)
		} else {
			wantEqual(t, "answer", m["also"], c.want)
		}
	}
}

// The inviting node of a group is excluded: its other devices are strangers too, unless it is only lost.
func TestKeyTrustGroupExcluded(t *testing.T) {
	dir := shareDevices(t, shareDir(t, 5, familyInvites), shareDevice(t, 6, false))
	first := shareTrust(t, dir)
	invited := func(root, from byte, key bool) {
		t.Helper()
		b := shareGrant(t, root, 5, "echo", inHours(1), "")
		if _, err := keepInviteToken(first.Setup, shareRoot(t, root).ID, *b, heldFrom{Peer: storesPeer(from), At: 1, Devices: peersOf(from + 1), Key: key}); err != nil {
			t.Fatal(err)
		}
	}
	invited(91, 11, true)
	invited(90, 21, false)
	if err := SaveKeyTodo(dir, KeyTodo{Guest: true}); err != nil {
		t.Fatal(err)
	}
	known := func(k *KeyTrust) []bool {
		k.Setup.mu.Lock()
		refreshKnownPeers(k.Setup)
		k.Setup.mu.Unlock()
		var out []bool
		for _, b := range []byte{11, 12, 21, 22} {
			out = append(out, MayHaveKeys(k, storesPeer(b)), isKnownPeer(k.Setup.RPC.Access, peerOf(b)))
		}
		return out
	}
	hear := func(k *KeyTrust, s RenewalSigner, out byte) {
		t.Helper()
		e, _ := mustMakeRenewal(t, NodeRing(k.Setup.Keys), s, nowMs(), RenewalChange{Out: outIDs(out)}, "two")
		wantEqual(t, "taken", shareGive(k, KnownRenewal{Entry: e}, 11, "two"), "ok")
	}
	k := shareTrust(t, dir)
	wantEqual(t, "at first", known(k), slices.Repeat([]bool{true}, 8))
	hear(k, shareSelf(t, 11, nil), 21)
	wantEqual(t, "nobody has named the second device, but who invited here is gone", known(k), []bool{true, true, true, true, false, false, false, false})
	// its own other device says so: then only this one is lost
	k = shareTrust(t, dir)
	hear(k, shareSelf(t, 12, nil), 11)
	wantEqual(t, "only lost", known(k), []bool{false, false, true, true, true, true, true, true})
	wantEqual(t, "its device still counts", shareTakes(t, k, shareSelf(t, 12, nil), 12, RenewalChange{}), true)
	// the same if its invitation root says so
	k = shareTrust(t, dir)
	hear(k, RenewalSigner{Root: shareRoot(t, 91)}, 11)
	wantEqual(t, "also by its root", known(k), []bool{false, false, true, true, true, true, true, true})
	// an own device says so, and nobody of the group: then none of it counts, neither as the signer nor as the
	// one that hands something over
	k = shareTrust(t, dir)
	hear(k, shareSelf(t, 6, nil), 11)
	wantEqual(t, "on the word of somebody else", known(k), []bool{false, false, false, false, true, true, true, true})
	wantEqual(t, "their word", []bool{shareTakes(t, k, shareSelf(t, 12, nil), 12, RenewalChange{}), shareTakes(t, k, shareSelf(t, 9, nil), 12, RenewalChange{}),
		shareTakes(t, k, RenewalSigner{Root: shareRoot(t, 91)}, 12, RenewalChange{})}, []bool{false, false, false})
}

// A running node hears that who invited it is excluded: its other devices are strangers at once, not only
// after a new start.
func TestNodeForgetsGroupOfExcluded(t *testing.T) {
	dir := shareDir(t, 5, nil)
	b := shareGrant(t, 90, 5, "echo", inHours(1), "")
	if _, err := keepInviteToken(shareTrust(t, dir).Setup, shareRoot(t, 90).ID, *b, heldFrom{Peer: storesPeer(11), At: 1, Devices: peersOf(12)}); err != nil {
		t.Fatal(err)
	}
	n := shareStart(t, dir, nil)
	known := func() []bool {
		return []bool{isKnownPeer(n.Setup.RPC.Access, peerOf(11)), isKnownPeer(n.Setup.RPC.Access, peerOf(12))}
	}
	wantEqual(t, "at first", known(), []bool{true, true})
	watchReplace(t, n, shareRenewed(t, CreateKeyRing("one"), "two", deviceSigner(t, 1), RenewalChange{Out: outIDs(11)}, nowMs()))
	dhtUntil(t, "both are strangers", func() bool { return slices.Equal(known(), []bool{false, false}) })
}

// Whoever renews with a clock that is slow does not end the key before at once: the time counts from when
// this node got the new one, also in the status, and it stays with the file.
func TestKeyTimesSinceHeld(t *testing.T) {
	x := renewNode(t, 1, 2)
	e, _ := mustMakeRenewal(t, x.ring(), deviceSigner(t, 2), renewT0-100*watchDay, RenewalChange{}, "slow")
	wantEqual(t, "taken", x.take(e, 2, "slow"), "ok")
	s := KeyStatus(x.k)
	wantEqual(t, "status", []any{s["since"], s["next"], s["old"]}, []any{renewT0, nil, renewT0 + renewGrace})
	// the file of another node that has had both for longer: the one in use, and one that is still to come
	coming, _ := mustMakeRenewal(t, x.ring(), deviceSigner(t, 2), renewT0-watchDay, RenewalChange{}, "coming")
	wantEqual(t, "taken", x.take(coming, 2, "coming"), "ok")
	since := func(r *KeyRing) []uint64 {
		return []uint64{r.Keys[hex.EncodeToString(AppKeyID("slow"))].Since, r.Keys[hex.EncodeToString(AppKeyID("coming"))].Since}
	}
	from := CreateKeyRing("one")
	wantEqual(t, "taken", TakeRenewal(from, e, []string{"slow"}, renewT0-50*watchDay, anySigner), "ok")
	wantEqual(t, "taken", TakeRenewal(from, coming, []string{"coming"}, renewT0-watchDay, anySigner), "ok")
	ring := copyRing(x.ring())
	x.later(watchDay)
	wantEqual(t, "merged", MergeKeyRing(ring, from, x.now(), nil), false)
	wantEqual(t, "since", [][]uint64{since(ring), since(from)}, [][]uint64{{renewT0, renewT0}, {renewT0 - 50*watchDay, renewT0 - watchDay}})
}

// The key in use counts for the time of the next renewal as well, although no renewal names it any more: a new
// key has to be newer.
func TestKeyRenewLaterThanLastKey(t *testing.T) {
	ring := shareRenewed(t, CreateKeyRing("one"), "two", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, renewT0)
	at := renewT0 + 2*watchDay
	ring.Last = &RenewalKey{ID: AppKeyID("in use"), Seq: at, From: at}
	wantEqual(t, "one more", []uint64{nextRenewalAt(ring, renewT0), nextOwnRenewal(ring)}, []uint64{at + 1, at + renewEvery})
	wantEqual(t, "from the future", []uint64{fromFuture(ring, renewT0), fromFuture(ring, at)}, []uint64{at, 0})
}

// The key in use, which no renewal names any more, stays with a file that knows nothing of it; with one that
// gives the node another key it is over, and the ring can still be written and read.
func TestMergeKeyRingLastKey(t *testing.T) {
	const now = renewT0
	peer, root := shareSelf(t, 8, nil), RenewalSigner{Root: shareRoot(t, 90)}
	used := shareRenewed(t, CreateKeyRing("one"), "in use", peer, RenewalChange{}, now-100*watchDay)
	far := shareRenewed(t, CreateKeyRing("one"), "far away", root, RenewalChange{Out: outIDs(8)}, now)
	ring := copyRing(used)
	wantEqual(t, "something new", MergeKeyRing(ring, far, now, nil), true)
	wantEqual(t, "the key in use stays", []any{RingAt(ring, now).Active, ring.Last != nil}, []any{"in use", true})
	soon := shareRenewed(t, far, "applies", root, RenewalChange{Fast: true}, now+1)
	wantEqual(t, "something new", MergeKeyRing(ring, soon, now+2*renewFast, nil), true)
	wantEqual(t, "another one now", []any{RingAt(ring, now+2*renewFast).Active, ring.Last == nil}, []any{"applies", true})
	if _, err := DecodeKeyRing(mustEncodeRing(t, ring), "one"); err != nil {
		t.Error(err)
	}
}

// Invited after the renewal, so its first key is the new one already: that brings no next one.
func TestKeyInUseIsNotNext(t *testing.T) {
	root := RenewalSigner{Root: shareRoot(t, 90)}
	e, _ := mustMakeRenewal(t, CreateKeyRing("one"), root, renewT0, RenewalChange{}, "two")
	ring := CreateKeyRing("two")
	wantEqual(t, "taken", TakeRenewal(ring, e, []string{"two"}, renewT0, anySigner), "ok")
	now := RingAt(ring, renewT0)
	_, next, _ := keyTimes(ring, renewT0)
	wantEqual(t, "keys", []any{now.Active, now.Next == nil, next}, []any{"two", true, uint64(0)})
}
