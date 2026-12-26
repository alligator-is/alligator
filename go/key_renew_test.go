package alligator

// A node renews the key of its network itself (SPEC 2.6, PLANUNG GS2, GS5): on request, for a lost
// device, for those who wait to be excluded, and after two have renewed at the same time. Same cases
// in js/src/key-renew.test.ts and rust/tests/key_renew.rs.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// renewT0 is 2027-01-04 12:00 UTC.
const renewT0 = uint64(1_799_064_000_000)

var (
	renewSpread = durationMs(RenewalSpread)
	renewFast   = durationMs(RenewalFast)
	renewGrace  = durationMs(RenewalGrace)
	renewEvery  = durationMs(KeyRenewEvery)
	renewWait   = durationMs(KeyRenewSpread)
	renewLost   = durationMs(KeyRenewLost)
)

// renewBench is a node that is not running, with a clock that only moves when told, and how often it
// told the others.
type renewBench struct {
	t     *testing.T
	k     *KeyRenew
	n     *NodeSetup
	dir   string
	clock *keysClock
	told  int
}

func renewAt(t *testing.T, b byte, now uint64, part float64, extra map[string]any, devices ...byte) *renewBench {
	t.Helper()
	entries := map[string]any{"roots": []string{}, "invite": map[string]any{"groups": []string{"family"}}, "limits": map[string]any{"datalogTimeMs": 1000}}
	for name, v := range extra {
		if v == nil {
			delete(entries, name)
		} else {
			entries[name] = v
		}
	}
	x := &renewBench{t: t, dir: keysNodeDir(t, b, entries, nil), clock: keysClockAt(now)}
	if devices != nil {
		x.devices(nil, devices...)
	}
	trust := shareTrust(t, x.dir)
	x.n = trust.Setup
	x.n.Keys.Now = x.clock.now
	x.k = NewKeyRenew(trust, func() { x.told++ }, &part)
	return x
}

func renewNode(t *testing.T, b byte, devices ...byte) *renewBench {
	t.Helper()
	return renewAt(t, b, renewT0, 0.5, nil, devices...)
}

// devices writes the own devices, those in lost as lost ones.
func (x *renewBench) devices(lost []byte, devices ...byte) {
	x.t.Helper()
	var list []OwnDevice
	for _, d := range devices {
		list = append(list, shareDevice(x.t, d, slices.Contains(lost, d)))
	}
	shareDevices(x.t, x.dir, list...)
}

func (x *renewBench) now() uint64     { return x.clock.ms.Load() }
func (x *renewBench) later(ms uint64) { x.clock.ms.Add(ms) }
func (x *renewBench) ring() *KeyRing  { return NodeRing(x.n.Keys) }
func (x *renewBench) out(b byte) bool { return IsExcluded(x.ring(), peerOf(b)) }

func (x *renewBench) rootOut(b byte) bool {
	return IsExcluded(x.ring(), shareRoot(x.t, b+100).ID)
}

func (x *renewBench) todo() []KeyTodoPeer {
	x.t.Helper()
	t, err := LoadKeyTodo(x.dir)
	if err != nil {
		x.t.Fatal(err)
	}
	return t.Peers
}

func (x *renewBench) states() []KeyTodoState {
	x.t.Helper()
	out := []KeyTodoState{}
	for _, p := range x.todo() {
		out = append(out, p.State)
	}
	return out
}

// request is RequestRenewal: from when the new key applies, 0 if there is none yet. No other devices of
// those to exclude are known here.
func (x *renewBench) request(c KeyRenewRequest) uint64 {
	x.t.Helper()
	a, err := RequestRenewal(x.k, c)
	if err != nil {
		x.t.Fatal(err)
	}
	wantEqual(x.t, "also", a.Also, []PeerID{})
	return a.From
}

// refused checks the error of a request.
func (x *renewBench) refused(c KeyRenewRequest, code uint64, text string) {
	x.t.Helper()
	a, err := RequestRenewal(x.k, c)
	if a.From != 0 || codeOfErr(err) != code || !strings.Contains(err.Error(), text) {
		x.t.Errorf("%v %v, expected %d %s", a.From, err, code, text)
	}
}

func (x *renewBench) lost(b byte, reported bool) bool {
	x.t.Helper()
	renewed, err := DeviceLost(x.k, storesPeer(b), reported)
	if err != nil {
		x.t.Fatal(err)
	}
	return renewed
}

func (x *renewBench) duty() {
	x.t.Helper()
	if err := KeyDuty(x.k); err != nil {
		x.t.Fatal(err)
	}
}

// take takes over a renewal that from (0: nobody) hands over.
func (x *renewBench) take(e RenewalEntry, from byte, keys ...string) string {
	return shareGive(x.k.Trust, KnownRenewal{Entry: e}, from, keys...)
}

// shareGive hands over a renewal to a node that is not running, as node.key.sync does, with on whose word
// it counts at from (0: nobody).
func shareGive(to *KeyTrust, x KnownRenewal, from byte, keys ...string) (r string) {
	n := to.Setup
	n.mu.Lock()
	defer n.mu.Unlock()
	var by PeerID
	if from != 0 {
		by = storesPeer(from)
	}
	ChangeRing(n.Keys, func(ring *KeyRing) {
		r = TakeRenewal(ring, x.Entry, keys, keysNowMs(n.Keys), func(y Renewal, z RenewalEntry) (RenewalTrust, bool) {
			return trustsRenewal(to, ring, by, y, z, x.By)
		})
	})
	return r
}

// make is a renewal of this ring, signed by somebody else.
func (x *renewBench) make(s RenewalSigner, c RenewalChange) (RenewalEntry, string) {
	x.t.Helper()
	return mustMakeRenewal(x.t, x.ring(), s, x.now(), c, "")
}

// renewTell hands over what the node b knows, as node.key.sync does.
func renewTell(from *renewBench, b byte, to *renewBench) []string {
	var keys, out []string
	for _, k := range RingKeys(from.ring()) {
		if key, ok := RingKey(from.ring(), k.ID); ok {
			keys = append(keys, key)
		}
	}
	for _, x := range OfferedRenewals(from.k.Trust, from.ring()) {
		out = append(out, shareGive(to.k.Trust, x, b, keys...))
	}
	return out
}

func peersOf(list ...byte) []PeerID {
	out := []PeerID{}
	for _, b := range list {
		out = append(out, storesPeer(b))
	}
	return out
}

func outIDs(list ...byte) [][]byte {
	var out [][]byte
	for _, b := range list {
		out = append(out, peerOf(b))
	}
	return out
}

// Renew on request: 7 days, fast 1 hour, exclude and admit again.
func TestKeyRenewRequest(t *testing.T) {
	x := renewNode(t, 1)
	status := func(what string, want map[string]any) {
		t.Helper()
		wantEqual(t, what, KeyStatus(x.k), want)
	}
	status("at first", map[string]any{"role": "leads", "since": uint64(0), "next": nil, "old": nil, "out": []any{}, "waiting": []any{}, "renews": nil})
	wantEqual(t, "from", x.request(KeyRenewRequest{Out: peersOf(9)}), renewT0+renewSpread)
	wantEqual(t, "told", x.told, 1)
	wantEqual(t, "excluded at once, not only with the switch", x.out(9), true)
	wantEqual(t, "active", ActiveKey(x.n.Keys), "one")
	status("a key is coming", map[string]any{"role": "leads", "since": uint64(0), "next": renewT0 + renewSpread, "old": nil,
		"out": []any{map[string]any{"peer": peerOf(9), "time": renewT0}}, "waiting": []any{}, "renews": nil})
	x.later(renewSpread)
	wantEqual(t, "the old key is active", ActiveKey(x.n.Keys) == "one", false)
	wantEqual(t, "so long the old key still opens the handshake", KeyStatus(x.k)["old"], x.now()+renewGrace)
	wantEqual(t, "fast", x.request(KeyRenewRequest{Fast: true, Back: peersOf(9)}), x.now()+renewFast)
	wantEqual(t, "excluded", x.out(9), false)
	wantEqual(t, "nobody is out", KeyStatus(x.k)["out"], []any{})
	wantEqual(t, "nobody waits", len(x.todo()), 0)
	x.later(renewFast + renewGrace)
	wantEqual(t, "the old one is over", KeyStatus(x.k)["old"], nil)
	if strings.Contains(fmt.Sprint(KeyStatus(x.k)), ActiveKey(x.n.Keys)) {
		t.Error("the status names a key")
	}
}

// Later: exclusions are collected, at most one new key in 7 days by itself.
func TestKeyRenewLater(t *testing.T) {
	x := renewNode(t, 1)
	if x.request(KeyRenewRequest{Later: true, Out: peersOf(7)}) == 0 {
		t.Error("the first one comes at once")
	}
	x.later(watchDay)
	wantEqual(t, "the next one", x.request(KeyRenewRequest{Later: true, Out: peersOf(8)}), uint64(0))
	wantEqual(t, "and the next", x.request(KeyRenewRequest{Later: true, Out: peersOf(9)}), uint64(0))
	wantEqual(t, "8 is out", x.out(8), false)
	wantEqual(t, "states", x.states(), []KeyTodoState{KeyTodoDone, KeyTodoWait, KeyTodoWait})
	wantEqual(t, "renews", KeyStatus(x.k)["renews"], renewT0+renewEvery)
	wantEqual(t, "whoever only waits is simply taken out", x.request(KeyRenewRequest{Later: true, Back: peersOf(9)}), uint64(0))
	wantEqual(t, "states", x.states(), []KeyTodoState{KeyTodoDone, KeyTodoWait})
	x.clock.ms.Store(renewT0 + renewEvery + renewWait/2 - 1)
	x.duty()
	wantEqual(t, "a little too early", x.out(8), false)
	x.later(1)
	x.duty()
	wantEqual(t, "now", []bool{x.out(8), x.out(9)}, []bool{true, false})
	wantEqual(t, "states", x.states(), []KeyTodoState{KeyTodoDone, KeyTodoDone})
	told := x.told
	x.later(30 * watchDay)
	x.duty()
	wantEqual(t, "without a reason there is no new key", x.told, told)
	// a request without Later does not wait
	x.request(KeyRenewRequest{Later: true, Out: peersOf(6)})
	if x.request(KeyRenewRequest{Out: peersOf(5)}) == 0 {
		t.Error("it waits")
	}
	wantEqual(t, "both are out", []bool{x.out(5), x.out(6)}, []bool{true, true})
}

// Many renewals in a row: the key in use stays, and a thief cannot delay that a device is lost with
// them.
func TestKeyRenewTooOften(t *testing.T) {
	x := renewNode(t, 1, 2)
	for range MaxRenewalKeys - 1 {
		x.request(KeyRenewRequest{})
		x.later(60_000)
	}
	for _, c := range []KeyRenewRequest{{}, {Fast: true}, {Back: peersOf(9)}} {
		x.refused(c, CodeTooMany, "renewed too often: wait until the next key applies")
	}
	wantEqual(t, "who can wait", []any{x.request(KeyRenewRequest{Later: true, Out: peersOf(9)}), x.states()}, []any{uint64(0), []KeyTodoState{KeyTodoWait}})
	wantEqual(t, "active", ActiveKey(x.n.Keys), "one")
	newest := x.ring().Renewals[0].Renewal
	for _, r := range x.ring().Renewals {
		if r.Renewal.At > newest.At {
			newest = r.Renewal
		}
	}
	wantEqual(t, "the newest renewal still names the key in use", len(newest.Keys), MaxRenewalKeys)
	x.devices([]byte{2}, 2)
	y := renewNode(t, 1, 2)
	ChangeRing(y.n.Keys, func(r *KeyRing) { *r = *copyRing(x.ring()) })
	wantEqual(t, "a loss waits for nothing", x.lost(2, true), true)
	wantEqual(t, "out", x.out(2), true)
	wantEqual(t, "states", x.states(), []KeyTodoState{KeyTodoDone, KeyTodoDone})
	last := x.ring().Renewals[0]
	wantEqual(t, "keys", len(last.Renewal.Keys), MaxRenewalKeys)
	// who hears only of this renewal goes on with the key in use, too, and switches after an hour
	only := CreateKeyRing("one")
	key, _ := RingKey(x.ring(), last.Renewal.Keys[0].ID)
	wantEqual(t, "taken", TakeRenewal(only, last.Entry, []string{key}, x.now(), anySigner), "ok")
	wantEqual(t, "goes on", RingAt(only, x.now()).Active, "one")
	at := x.now() + renewFast
	wantEqual(t, "switches with the others", RingAt(only, at).Active == RingAt(x.ring(), at).Active, true)
	// the other own device, too, if the first one could not
	y.devices([]byte{2}, 2)
	y.clock.ms.Store(x.now())
	y.lost(2, false)
	y.later(renewLost)
	y.duty()
	wantEqual(t, "out at the other one", y.out(2), true)
	wantEqual(t, "states of the other one", y.states(), []KeyTodoState{KeyTodoDone})
}

// The list of who waits cannot be saved: the new key is there all the same, and the others hear of it.
func TestKeyRenewListNotSaved(t *testing.T) {
	x := renewNode(t, 1, 2)
	// a folder in its place cannot be replaced
	if err := os.Mkdir(filepath.Join(x.dir, KeyTodoFile), 0o700); err != nil {
		t.Fatal(err)
	}
	a, err := RequestRenewal(x.k, KeyRenewRequest{Out: peersOf(9)})
	wantEqual(t, "on request", []any{a.From, err != nil, x.told, x.out(9)}, []any{renewT0 + renewSpread, true, 1, true})
	x.devices([]byte{2}, 2)
	renewed, err := DeviceLost(x.k, storesPeer(2), true)
	wantEqual(t, "a lost device", []any{renewed, err != nil, x.told, x.out(2)}, []any{true, true, 2, true})
}

// No room for one more key: who is to be excluded waits, and nothing is noted by halves.
func TestKeyRenewNoRoom(t *testing.T) {
	x := renewNode(t, 1)
	x.request(KeyRenewRequest{Out: peersOf(9)})
	for range MaxRenewalKeys - 2 {
		x.request(KeyRenewRequest{})
		x.later(60_000)
	}
	x.refused(KeyRenewRequest{Later: true, Out: peersOf(7), Back: peersOf(9)}, CodeTooMany, "renewed too often")
	wantEqual(t, "after the refusal", []any{x.states(), len(waitingPeers(&x.n.KeyTodo)), x.out(9)}, []any{[]KeyTodoState{KeyTodoDone}, 0, true})
	wantEqual(t, "only an exclusion", x.request(KeyRenewRequest{Later: true, Out: peersOf(8)}), uint64(0))
	wantEqual(t, "it waits", []any{x.states(), x.out(8)}, []any{[]KeyTodoState{KeyTodoDone, KeyTodoWait}, false})
	// what cannot be saved is not done later either: the caller has heard that it failed
	file := filepath.Join(x.dir, KeyTodoFile)
	if err := errors.Join(os.Remove(file), os.Mkdir(file, 0o700)); err != nil {
		t.Fatal(err)
	}
	if a, err := RequestRenewal(x.k, KeyRenewRequest{Later: true, Out: peersOf(7), Back: peersOf(8)}); a.From != 0 || err == nil {
		t.Errorf("a list that cannot be saved: %v %v", a.From, err)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	var left []PeerID
	for _, p := range x.n.KeyTodo.Peers {
		left = append(left, p.Peer)
	}
	wantEqual(t, "the list as before", []any{left, len(waitingPeers(&x.n.KeyTodo))}, []any{peersOf(9, 8), 1})
	x.later(renewEvery + renewWait)
	x.duty()
	wantEqual(t, "made up for", []any{x.states(), x.out(8)}, []any{[]KeyTodoState{KeyTodoDone, KeyTodoDone}, true})
}

// A list of devices that cannot be read: no new key, no signing with every look, made up for later.
func TestKeyRenewUnreadableList(t *testing.T) {
	x := renewNode(t, 1, 2, 3)
	x.request(KeyRenewRequest{})
	if err := os.WriteFile(filepath.Join(x.dir, InviteDir, InviteDevicesFile), []byte("broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	renewed, err := DeviceLost(x.k, storesPeer(3), true)
	if renewed || codeOfErr(err) != CodeInternal || !strings.Contains(err.Error(), "cannot be read") {
		t.Errorf("lost: %v %v", renewed, err)
	}
	x.refused(KeyRenewRequest{Out: peersOf(9)}, CodeInternal, "cannot be read")
	if first, err := followsInviter(x.n, storesPeer(9)); first || codeOfErr(err) != CodeInternal {
		t.Errorf("with own devices it follows nobody: %v %v", first, err)
	}
	for range 3 {
		x.duty()
	}
	wantEqual(t, "nothing happens", []any{x.told, len(x.ring().Renewals), x.states()}, []any{1, 1, []KeyTodoState{KeyTodoSoon}})
	x.devices([]byte{3}, 2, 3)
	x.later(renewLost)
	x.duty()
	wantEqual(t, "made up for", []any{x.told, x.out(3), x.rootOut(3), x.states()}, []any{2, true, true, []KeyTodoState{KeyTodoDone}})
}

// A lost device readmitted by one that did not know of the loss is excluded again.
func TestKeyRenewReadmittedAgain(t *testing.T) {
	x := renewNode(t, 1, 2, 3)
	x.devices([]byte{3}, 2, 3)
	x.lost(3, true)
	e, key := x.make(deviceSigner(t, 2), RenewalChange{Back: append(outIDs(3), shareRoot(t, 103).ID)})
	wantEqual(t, "the other device", x.take(e, 2, key), "ok")
	wantEqual(t, "excluded", x.out(3), false)
	x.duty()
	x.later(renewLost)
	x.duty()
	wantEqual(t, "excluded again", []any{x.told, x.out(3), x.rootOut(3)}, []any{2, true, true})
	x.duty()
	wantEqual(t, "once", x.told, 2)
}

// Whoever was excluded by somebody else or invited again does not wait any more.
func TestKeyRenewSettled(t *testing.T) {
	x := renewNode(t, 1, 2)
	x.request(KeyRenewRequest{})
	x.later(watchDay)
	x.request(KeyRenewRequest{Later: true, Out: peersOf(8, 9)})
	e, key := x.make(deviceSigner(t, 2), RenewalChange{Out: outIDs(8)})
	wantEqual(t, "a device has excluded 8", x.take(e, 0, key), "ok")
	s := x.now() / 1000
	record := func(b byte, created uint64) {
		t.Helper()
		if err := SaveInviteRecord(x.dir, InviteRecord{CodeHash: InviteCodeHash(bytes.Repeat([]byte{b}, 16)), Groups: []string{"family"}, Expires: s + 60, ValidS: 60, Created: created,
			Redeemed: []InviteRedemption{{Peer: peerOf(9), Time: s + 1, Until: s + 60}}}); err != nil {
			t.Fatal(err)
		}
	}
	// an invitation that was there before does not count: the peer may have known it all along
	record(1, s)
	x.duty()
	wantEqual(t, "an older invitation", x.todo(), []KeyTodoPeer{{storesPeer(8), x.now(), KeyTodoDone}, {storesPeer(9), x.now(), KeyTodoWait}})
	record(2, s+1)
	x.duty()
	wantEqual(t, "left", x.todo(), []KeyTodoPeer{{storesPeer(8), x.now(), KeyTodoDone}})
	x.later(durationMs(RenewalMarkKeep))
	x.duty()
	wantEqual(t, "its peer ID is not kept longer than the exclusion", len(x.todo()), 0)
}

// A lost device: excluded at once where it was reported, the other device only helps out.
func TestKeyRenewLostDevice(t *testing.T) {
	a, b := renewNode(t, 1, 2, 3), renewNode(t, 2, 1, 3)
	a.devices([]byte{3}, 2, 3)
	b.devices([]byte{3}, 1, 3)
	wantEqual(t, "the other one waits", b.lost(3, false), false)
	b.duty()
	wantEqual(t, "excluded at the other one", b.out(3), false)
	wantEqual(t, "told", b.told, 0)
	wantEqual(t, "where it was reported", a.lost(3, true), true)
	wantEqual(t, "peer ID and invitation root", []bool{a.out(3), a.rootOut(3)}, []bool{true, true})
	wantEqual(t, "from", RingKeys(a.ring())[0].From, renewT0+renewFast)
	wantEqual(t, "shown as one", len(KeyStatus(a.k)["out"].([]any)), 1)
	// a key in 7 days was already on its way: the one after the loss overtakes it
	later := renewNode(t, 1, 2, 3)
	later.request(KeyRenewRequest{})
	later.later(watchDay)
	later.lost(3, true)
	wantEqual(t, "next", KeyStatus(later.k)["next"], later.now()+renewFast)
	// it has heard of it: nothing left to do
	wantEqual(t, "a tells b", renewTell(a, 1, b), []string{"ok"})
	b.later(renewLost)
	b.duty()
	wantEqual(t, "told", b.told, 0)
	wantEqual(t, "states", b.states(), []KeyTodoState{KeyTodoDone})
	wantEqual(t, "renewals", len(b.ring().Renewals), 1)

	// if the other one could not do it, e.g. because it was switched off right after, this one does
	c := renewNode(t, 2, 1, 3)
	c.devices([]byte{3}, 1, 3)
	c.lost(3, false)
	c.later(renewLost / 2)
	c.duty()
	wantEqual(t, "told", c.told, 1)
	wantEqual(t, "excluded", c.out(3), true)
	wantEqual(t, "from", RingKeys(c.ring())[0].From, c.now()+renewFast)
	wantEqual(t, "both together are fine as well", slices.Contains(renewTell(c, 2, a), "signer"), false)
	at := a.now() + watchDay
	wantEqual(t, "the same key", RingAt(a.ring(), at).Active == RingAt(c.ring(), at).Active, true)
}

// A thief with a device has excluded the others: reporting it lost brings them back.
func TestKeyRenewThief(t *testing.T) {
	x := renewNode(t, 1, 2, 3)
	e, key := x.make(deviceSigner(t, 3), RenewalChange{Fast: true, Out: append(outIDs(1, 2), shareRoot(t, 102).ID)})
	wantEqual(t, "until then it is an own device", x.take(e, 3, key), "ok")
	x.devices([]byte{3}, 2, 3)
	wantEqual(t, "renewed", x.lost(3, true), true)
	wantEqual(t, "out", []bool{x.out(1), x.out(2), x.rootOut(2), x.out(3)}, []bool{false, false, false, true})
	keys := RingKeys(x.ring())
	wantEqual(t, "the same key", bytes.Equal(keys[0].ID, keys[1].ID), false)
	// and it cannot do it again: nothing it signs counts any more
	again, key := x.make(deviceSigner(t, 3), RenewalChange{Back: outIDs(3)})
	wantEqual(t, "once more", x.take(again, 2, key), "signer")
}

// Two renewals at the same time: an exclusion that one did not know needs one more key, and only one.
func TestKeyRenewTwoAtOnce(t *testing.T) {
	a, b := renewAt(t, 1, renewT0, 0.2, nil, 2), renewAt(t, 2, renewT0+5, 0.8, nil, 1)
	newest := func(x *renewBench) RenewalKey { return RingKeys(x.ring())[0] }
	a.request(KeyRenewRequest{Out: peersOf(9)})
	b.request(KeyRenewRequest{})
	renewTell(a, 1, b)
	renewTell(b, 2, a)
	both := newest(a)
	// b did not know that 9 is out: 9 may have got its key
	for _, x := range []*renewBench{a, b} {
		x.duty()
		wantEqual(t, "not at once, or both would do it", newest(x), both)
		x.later(renewWait / 5)
		x.duty()
	}
	wantEqual(t, "a has done nothing", bytes.Equal(newest(a).ID, both.ID), false)
	wantEqual(t, "b waits", newest(b), both)
	renewTell(a, 1, b)
	told := a.told
	for _, x := range []*renewBench{a, b} {
		x.later(watchDay)
		x.duty()
	}
	wantEqual(t, "then there is peace", []int{a.told, b.told}, []int{told, 1})
	wantEqual(t, "the same keys", RingKeys(a.ring()), RingKeys(b.ring()))
}

// The token of the signer runs out: signed once more in time, the key stays.
func TestKeyRenewSignedOnceMore(t *testing.T) {
	strict := map[string]any{"roots": []string{RootIDText(shareRoot(t, 90).ID)}, "invite": nil}
	hold := func(b byte, days uint64) *TokenBundle {
		return shareGrant(t, 90, b, KeyRenewRight, time.UnixMilli(int64(renewT0+days*watchDay)), "")
	}
	x := renewAt(t, 1, renewT0, 0, strict)
	x.refused(KeyRenewRequest{}, CodeBadRequest, "no token gives this node the right")
	e, key := x.make(shareSelf(t, 8, hold(8, 10)), RenewalChange{Out: outIDs(9)})
	wantEqual(t, "taken", x.take(e, 0, key), "ok")
	x.n.held = append(x.n.held, *hold(1, 60))
	x.clock.ms.Store(renewT0 + 2*watchDay)
	x.duty()
	wantEqual(t, "still valid for long enough", x.told, 0)
	x.clock.ms.Store(renewT0 + 4*watchDay)
	x.duty()
	x.duty()
	wantEqual(t, "once, not with every look", x.told, 1)
	wantEqual(t, "no new key", RingKeys(x.ring())[0].Seq, renewT0)
	// a node that was away for long: the first signature does not count any more, the second does
	away := renewAt(t, 2, renewT0+40*watchDay, 0.5, strict)
	wantEqual(t, "the first one", away.take(e, 0, key), "signer")
	x.clock.ms.Store(away.now())
	wantEqual(t, "the second one", renewTell(x, 1, away), []string{"ok"})
	wantEqual(t, "excluded", away.out(9), true)
}

// Whoever may renew has excluded the root of the network: signing that once more does not cost the root its
// word here.
func TestKeyRenewSignedOnceMoreKeepsRoot(t *testing.T) {
	strict := map[string]any{"roots": []string{RootIDText(shareRoot(t, 90).ID)}, "invite": nil}
	hold := func(b byte, days uint64) *TokenBundle {
		return shareGrant(t, 90, b, KeyRenewRight, time.UnixMilli(int64(renewT0+days*watchDay)), "")
	}
	x := renewAt(t, 1, renewT0, 0, strict)
	x.n.held = append(x.n.held, *hold(1, 60))
	root := RenewalSigner{Root: shareRoot(t, 90)}
	mine, key := x.make(root, RenewalChange{Out: outIDs(9)})
	wantEqual(t, "from the root", x.take(mine, 0, key), "ok")
	e, key := x.make(shareSelf(t, 8, hold(8, 10)), RenewalChange{Out: [][]byte{root.Root.ID}})
	wantEqual(t, "against the root", x.take(e, 0, key), "ok")
	x.clock.ms.Store(renewT0 + 4*watchDay)
	x.duty()
	wantEqual(t, "signed once more", x.told, 1)
	wantEqual(t, "the word of the root", slices.ContainsFunc(x.ring().Renewals, func(y KnownRenewal) bool { return bytes.Equal(y.Entry.Note, mine.Note) }), true)
}

// Who may not renew: a guest, a node without the right, one without invitations; and nobody excludes
// itself.
func TestKeyRenewRefused(t *testing.T) {
	guest := renewNode(t, 1)
	guest.n.KeyTodo.Guest = true
	guest.refused(KeyRenewRequest{}, CodeBadRequest, "the node that invited this one")
	wantEqual(t, "a guest", guest.lost(3, true), false)
	alone := renewAt(t, 1, renewT0, 0.5, map[string]any{"invite": nil})
	alone.refused(KeyRenewRequest{}, CodeBadRequest, "invitations are off")
	for _, x := range []*renewBench{guest, alone} {
		x.duty()
		wantEqual(t, "told, renewals", []int{x.told, len(x.ring().Renewals)}, []int{0, 0})
	}
	x := renewNode(t, 1, 2)
	x.refused(KeyRenewRequest{Out: peersOf(1)}, CodeBadRequest, "cannot exclude itself")
	x.refused(KeyRenewRequest{Out: peersOf(2)}, CodeBadRequest, "report it lost")
	for _, c := range []struct {
		args []any
		text string
	}{
		{[]any{map[any]any{"out": []any{make([]byte, 3)}}}, "args[0].out[0]: not a valid peer ID"},
		{[]any{map[any]any{"all": true}}, "args[0].all: unknown"},
		{[]any{map[any]any{"fast": uint64(1)}}, "args[0].fast: bool"},
		{[]any{nil}, "[? {}]"},
		{[]any{map[any]any{}, map[any]any{}}, "[? {}]"},
	} {
		if _, err := adminInvoke(t, AdminKeyMethods(x.k, AdminKeyIDs), "admin.key.renew", c.args...); errText(err) != "400 "+c.text {
			t.Errorf("%s, expected %s", errText(err), c.text)
		}
	}
	wantEqual(t, "told, renewals", []int{x.told, len(x.ring().Renewals)}, []int{0, 0})
}

// Through whom a node came into the network decides who renews, also from device to device.
// A token that is only bound to a node is no invitation; one of an invitation that the node did not
// follow makes it a founder.
func TestKeyRenewBoundToken(t *testing.T) {
	kept := func(b byte, invited bool) []bool {
		t.Helper()
		x := renewNode(t, b)
		token := *shareGrant(t, 90, b, "echo", inHours(24), "")
		held, ref := filepath.Join(x.dir, "held"), TokenRef(token.Token)
		var err error
		if invited {
			// as 0.157 left it when the node accepted an invitation
			if _, err = keepForeignToken(x.n, shareRoot(t, 90).ID, token); err == nil {
				err = SaveKeyTodo(x.dir, KeyTodo{})
			}
		} else {
			err = saveHeld(held, token)
		}
		if err == nil {
			err = saveHeldFrom(held, ref, heldFrom{Peer: PeerID(peerOf(9)), At: 1})
		}
		if err != nil {
			t.Fatal(err)
		}
		n := shareTrust(t, x.dir).Setup
		if err := NoteRole(n); err != nil {
			t.Fatal(err)
		}
		todo, err := LoadKeyTodo(x.dir)
		from, ok := loadHeldFrom(held, ref)
		follows, err2 := followsInviter(n, PeerID(peerOf(5)))
		if err != nil || err2 != nil || !ok {
			t.Fatal(err, err2, ok)
		}
		return []bool{todo.Guest, todo.Founder, from.Settled, follows}
	}
	// as alligator allow leaves it: the node still comes into a network through the first invitation
	wantEqual(t, "only bound to a node", kept(1, false), []bool{false, false, false, true})
	// others had come in through it, although no record says so any more
	wantEqual(t, "an invitation it did not follow", kept(2, true), []bool{false, true, true, false})
}

func TestKeyRenewRoles(t *testing.T) {
	family := map[string]any{"invite": map[string]any{"groups": []string{"family"}, "confirm": false}, "limits": map[string]any{"datalogTimeMs": 1000}}
	const founder, tablet, guest, phone = 0, 1, 2, 3
	var dirs []string
	var nodes []*RunningNode
	for b := byte(1); b <= 4; b++ {
		dirs = append(dirs, keysNodeDir(t, b, family, nil))
		nodes = append(nodes, runOrFail(t, dirs[b-1], RunOptions{}))
	}
	invite := func(from, to int, device bool) uint64 {
		t.Helper()
		_, text, err := CreateInvite(dirs[from], &InviteConfig{Groups: []string{"family"}}, nodes[from].PeerID, "one", [][]byte{addrOfNode(t, nodes[from])},
			InviteCreate{Groups: []string{"family"}, Device: device}, time.Now(), nil)
		if err != nil {
			t.Fatal(err)
		}
		if device {
			_, err = AcceptDevice(context.Background(), nodes[to], text)
		} else {
			_, err = AcceptInvite(context.Background(), nodes[to], text, nil)
		}
		if err != nil {
			t.Fatal(err)
		}
		inv, err := ParseInvite(text)
		if err != nil {
			t.Fatal(err)
		}
		return inv.Flags
	}
	wantEqual(t, "flags of the founder", invite(founder, tablet, true), InviteMutual|InviteDevice)
	invite(tablet, guest, false)
	wantEqual(t, "flags of the guest", invite(guest, phone, true), InviteMutual|InviteDevice|InviteGuest)
	invite(guest, founder, false)
	roles := func() []KeyRole {
		out := []KeyRole{}
		for _, dir := range dirs {
			out = append(out, shareRole(shareTrust(t, dir), time.Now()))
		}
		return out
	}
	noted := func() []string {
		out := []string{}
		for _, dir := range dirs {
			todo, err := LoadKeyTodo(dir)
			if err != nil {
				t.Fatal(err)
			}
			out = append(out, map[[2]bool]string{{true, false}: "guest", {false, true}: "founder"}[[2]bool{todo.Guest, todo.Founder}])
		}
		return out
	}
	// the founder stays it, although the guest has invited it, too
	wantEqual(t, "roles", roles(), []KeyRole{KeyLeads, KeyLeads, KeyFollows, KeyFollows})
	wantEqual(t, "noted", noted(), []string{"founder", "founder", "guest", "guest"})
	for _, n := range nodes {
		CloseNode(n)
	}

	// renewals.todo is gone: every node reads from its tokens what it was, nothing is guessed
	start := func() {
		t.Helper()
		for _, dir := range dirs {
			if err := NoteRole(shareTrust(t, dir).Setup); err != nil {
				t.Fatal(err)
			}
		}
	}
	forget := func() {
		t.Helper()
		for _, dir := range dirs {
			if err := os.Remove(filepath.Join(dir, KeyTodoFile)); err != nil {
				t.Fatal(err)
			}
		}
	}
	forget()
	start()
	wantEqual(t, "noted from the tokens", noted(), []string{"founder", "founder", "guest", "guest"})
	wantEqual(t, "roles from the tokens", roles(), []KeyRole{KeyLeads, KeyLeads, KeyFollows, KeyFollows})

	// folders from before 0.156, without any note: the guest came in through the first whose invitation it
	// accepted, the founder had a device before it accepted one, and a device cannot know better
	froms := func(dir string) [][]byte {
		var out [][]byte
		for _, b := range shareTrust(t, dir).Setup.held {
			if f, ok := loadHeldFrom(filepath.Join(dir, "held"), TokenRef(b.Token)); ok && f.Back == "" {
				out = append(out, TokenRef(b.Token))
			}
		}
		return out
	}
	for i, dir := range dirs {
		for _, ref := range froms(dir) {
			old, _ := loadHeldFrom(filepath.Join(dir, "held"), ref)
			old.Key, old.Guest, old.Settled = false, false, false
			if i == guest {
				old.At -= 10
			}
			if err := saveHeldFrom(filepath.Join(dir, "held"), ref, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	forget()
	// without the list an own device could pass for the inviting node: not yet
	devices := filepath.Join(dirs[guest], InviteDir, InviteDevicesFile)
	list, err := os.ReadFile(devices)
	if e := os.WriteFile(devices, []byte("broken"), 0o600); err != nil || e != nil {
		t.Fatal(err, e)
	}
	err = NoteRole(shareTrust(t, dirs[guest]).Setup)
	_, missing := os.Stat(filepath.Join(dirs[guest], KeyTodoFile))
	wantEqual(t, "a list that cannot be read", []bool{err == nil, errors.Is(missing, os.ErrNotExist)}, []bool{true, true})
	if err := os.WriteFile(devices, list, 0o600); err != nil {
		t.Fatal(err)
	}
	start()
	wantEqual(t, "noted in old folders", noted(), []string{"founder", "founder", "guest", "founder"})
	wantEqual(t, "roles in old folders", roles(), []KeyRole{KeyLeads, KeyLeads, KeyFollows, KeyLeads})
	lines := [][3]bool{}
	for _, dir := range dirs {
		for _, ref := range froms(dir) {
			f, _ := loadHeldFrom(filepath.Join(dir, "held"), ref)
			lines = append(lines, [3]bool{f.Key, f.Guest, f.Settled})
		}
	}
	wantEqual(t, "what the tokens say now", lines, [][3]bool{{false, false, true}, {false, false, true}, {true, true, true}, {false, false, true}})
	// once settled it stays so: the same folders without renewals.todo a second time
	forget()
	start()
	wantEqual(t, "noted a second time", noted(), []string{"founder", "founder", "guest", "founder"})
}

// Two invitations accepted at the same time: the node follows only one of them.
func TestKeyRenewTwoInvitations(t *testing.T) {
	family := map[string]any{"invite": map[string]any{"groups": []string{"family"}, "confirm": false}, "limits": map[string]any{"datalogTimeMs": 1000}}
	var dirs []string
	var nodes []*RunningNode
	for b := byte(1); b <= 3; b++ {
		dirs = append(dirs, keysNodeDir(t, b, family, nil))
		nodes = append(nodes, runOrFail(t, dirs[b-1], RunOptions{}))
	}
	refs := make([][]byte, 2)
	var wg sync.WaitGroup
	for from := range refs {
		_, text, err := CreateInvite(dirs[from], &InviteConfig{Groups: []string{"family"}}, nodes[from].PeerID, "one", [][]byte{addrOfNode(t, nodes[from])},
			InviteCreate{Groups: []string{"family"}}, time.Now(), nil)
		if err != nil {
			t.Fatal(err)
		}
		wg.Go(func() {
			r, err := AcceptInvite(context.Background(), nodes[2], text, nil)
			if err != nil {
				t.Error(err)
			}
			refs[from] = r.Ref
		})
	}
	wg.Wait()
	follows := 0
	for _, ref := range refs {
		if f, ok := loadHeldFrom(filepath.Join(dirs[2], "held"), ref); !ok {
			t.Error("no note where the token came from")
		} else if f.Key {
			follows++
		}
	}
	wantEqual(t, "follows", follows, 1)
}

// An accepted invitation makes the node ask for the network key, also over admin.invites.accept, which
// the command and the app use.
func TestKeyRenewAsksAfterAccepting(t *testing.T) {
	family := map[string]any{"invite": map[string]any{"groups": []string{"family"}, "confirm": false}, "limits": map[string]any{"datalogTimeMs": 1000}}
	dir := keysNodeDir(t, 1, family, nil)
	a, b := runOrFail(t, dir, RunOptions{}), runOrFail(t, keysNodeDir(t, 2, family, nil), RunOptions{})
	var asked []PeerID
	b.Setup.OnAccepted = func(conn *RPCConn) { asked = append(asked, conn.Peer) }
	invite := func() string {
		t.Helper()
		_, text, err := CreateInvite(dir, &InviteConfig{Groups: []string{"family"}}, a.PeerID, "one", [][]byte{addrOfNode(t, a)}, InviteCreate{Groups: []string{"family"}}, time.Now(), nil)
		if err != nil {
			t.Fatal(err)
		}
		return text
	}
	if _, err := AcceptInvite(context.Background(), b, invite(), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := adminInvoke(t, AdminInviteMethods(b.Setup, b.Admin, AdminInviteIDs, inviteConnect(b)), "admin.invites.accept", invite()); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "asked", asked, []PeerID{a.PeerID, a.PeerID})
}

// renewals.todo: strict, and never grows without end.
func TestKeyTodoFile(t *testing.T) {
	dir := t.TempDir()
	todo := KeyTodo{Guest: true, Peers: []KeyTodoPeer{{storesPeer(7), renewT0, KeyTodoWait}, {storesPeer(8), renewT0, KeyTodoDone}}}
	old, err := EncodeValue([]any{uint64(1), true, []any{[]any{peerOf(7), renewT0, uint64(0)}}})
	before, e := DecodeKeyTodo(old)
	wantEqual(t, "the form before 0.163", []any{before, err, e}, []any{KeyTodo{Guest: true, Peers: todo.Peers[:1]}, nil, nil})
	if err := SaveKeyTodo(dir, todo); err != nil {
		t.Fatal(err)
	}
	got, err := LoadKeyTodo(dir)
	wantEqual(t, "loaded", []any{got, err}, []any{todo, nil})
	raw, _ := os.ReadFile(filepath.Join(dir, KeyTodoFile))
	want, err := EncodeKeyTodo(todo)
	wantEqual(t, "bytes", []any{raw, err}, []any{want, nil})
	p := peerOf(7)
	for i, bad := range []any{
		[]any{uint64(3), false, false, []any{}},
		[]any{uint64(2), false, []any{}},
		[]any{uint64(1), false, false, []any{}},
		[]any{uint64(2), true, true, []any{}},
		[]any{uint64(2), uint64(0), false, []any{}},
		[]any{uint64(2), false, uint64(0), []any{}},
		[]any{uint64(1), false},
		[]any{uint64(2), false, false, []any{[]any{p, renewT0, uint64(3)}}},
		[]any{uint64(2), false, false, []any{[]any{p, int64(-1), uint64(0)}}},
		[]any{uint64(2), false, false, []any{[]any{make([]byte, 4), renewT0, uint64(0)}}},
		[]any{uint64(2), false, false, []any{[]any{p, renewT0}}},
	} {
		b, err := EncodeValue(bad)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := DecodeKeyTodo(b); !errors.Is(err, ErrKeyTodo) {
			t.Errorf("%d: %v", i, err)
		}
	}
	long := KeyTodo{Peers: []KeyTodoPeer{{storesPeer(1), 0, KeyTodoWait}}}
	for i := range MaxRenewalMarks + 1 {
		seed := bytes.Repeat([]byte{77}, 32)
		binary.LittleEndian.PutUint16(seed, uint16(i))
		id, err := NewIdentity(seed, ProfileClassic)
		if err != nil {
			t.Fatal(err)
		}
		PutKeyTodo(&long, KeyTodoPeer{id.PeerID, uint64(i), KeyTodoDone})
	}
	wantEqual(t, "who still waits stays", []any{len(long.Peers), long.Peers[0].State}, []any{MaxRenewalMarks, KeyTodoWait})
}
