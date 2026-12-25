package alligator

// On whose word a renewal counts (SPEC 2.6): what a thief has signed in advance goes with it, also where
// an honest node has passed it on. Same cases at the end of js/src/key-share.test.ts and
// rust/tests/key_share.rs.

import (
	"bytes"
	"maps"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
)

// pathGuest is a guest of the node from with this invitation root; devices are those of from.
func pathGuest(t *testing.T, b, from, root byte, devices ...byte) *KeyTrust {
	t.Helper()
	dir := shareDir(t, b, familyInvites)
	if err := SaveKeyTodo(dir, KeyTodo{Guest: true}); err != nil {
		t.Fatal(err)
	}
	k := shareTrust(t, dir)
	k.Setup.mu.Lock()
	defer k.Setup.mu.Unlock()
	if _, err := keepInviteToken(k.Setup, shareRoot(t, root).ID, *shareGrant(t, root, b, "echo", inHours(1), ""),
		heldFrom{Peer: storesPeer(from), At: 1, Devices: peersOf(devices...), Key: true}); err != nil {
		t.Fatal(err)
	}
	return k
}

func marksOf(list ...byte) [][]byte {
	var out [][]byte
	for _, b := range list {
		out = append(out, RenewalMarkOf(peerOf(b)))
	}
	return out
}

func TestKeyShareThiefInAdvance(t *testing.T) {
	// 1 owns the devices 2 and 3, 3 is stolen; 5 is a guest of 1, and 7 one of 5; nobody knows 9
	now, back := nowMs(), append(outIDs(3), shareRoot(t, 103).ID)
	loss, _ := mustMakeRenewal(t, CreateKeyRing("one"), deviceSigner(t, 1), now, RenewalChange{Fast: true, Out: back}, "after")
	for _, c := range []struct {
		what   string
		signer RenewalSigner
		by     [][]byte
	}{
		{"its own key", shareSelf(t, 3, nil), marksOf(5)},
		{"its invitation root", deviceSigner(t, 3), marksOf(5, 3)},
		{"somebody unknown", shareSelf(t, 9, nil), marksOf(5, 3)},
	} {
		early, _ := mustMakeRenewal(t, CreateKeyRing("one"), c.signer, now+4*60_000, RenewalChange{Fast: true, Back: back}, "evil")
		tablet := shareTrust(t, shareDevices(t, shareDir(t, 2, familyInvites), shareDevice(t, 1, false), shareDevice(t, 3, false)))
		guest, far := pathGuest(t, 5, 1, 101, 2, 3), pathGuest(t, 7, 5, 91)
		for _, k := range []*KeyTrust{tablet, guest} {
			wantEqual(t, c.what+": until then it is an own device", shareGive(k, KnownRenewal{Entry: early}, 3, "evil"), "ok")
		}
		passed := OfferedRenewals(guest, NodeRing(guest.Setup.Keys))[0]
		wantEqual(t, c.what+": passed on", shareGive(far, passed, 5, "evil"), "ok")
		wantEqual(t, c.what+": on whose word", NodeRing(far.Setup.Keys).Renewals[0].By, c.by)
		for _, x := range []struct {
			k    *KeyTrust
			from byte
		}{{tablet, 1}, {guest, 1}, {far, 5}} {
			wantEqual(t, c.what+": the loss", shareGive(x.k, KnownRenewal{Entry: loss}, x.from, "after"), "ok")
			r := NodeRing(x.k.Setup.Keys)
			wantEqual(t, c.what+": all of it is gone", []any{len(r.Renewals), IsExcluded(r, back[0]), IsExcluded(r, back[1])}, []any{1, true, true})
			wantEqual(t, c.what+": its key opens nothing", RingAt(r, now+watchDay).Accept, []string{"after", "one"})
			// the other way round: it comes too late, from it and from one that has not heard of it yet
			wantEqual(t, c.what+": too late", []string{shareGive(x.k, KnownRenewal{Entry: early}, 3, "evil"), shareGive(x.k, passed, x.from, "evil")}, []string{"signer", "signer"})
		}
	}
}

// On whose word a renewal counts travels with it and stays in the file, but not without end.
func TestKeySharePath(t *testing.T) {
	a := shareDevices(t, shareDir(t, 1, familyInvites), shareDevice(t, 2, false), shareDevice(t, 3, false))
	b := shareDevices(t, shareDir(t, 2, familyInvites), shareDevice(t, 1, false))
	other := RenewalSigner{Root: shareRoot(t, 91)}
	r := CreateKeyRing("one")
	e, _ := mustMakeRenewal(t, r, other, nowMs(), RenewalChange{}, "two")
	if got := TakeRenewal(r, e, []string{"two"}, nowMs(), func(Renewal, RenewalEntry) (RenewalTrust, bool) { return RenewalTrust{By: marksOf(3)}, true }); got != "ok" {
		t.Fatal(got)
	}
	sharePut(t, a, r)
	na, nb := shareStart(t, a, nil), shareStart(t, b, nil)
	conn := shareDial(t, nb, na)
	dhtUntil(t, "handed over", func() bool { return shareHas(b) })
	wantEqual(t, "on whose word", watchRead(t, nb).Renewals[0].By, marksOf(1, 3))
	k := shareTrust(t, b)
	path := func(n int) bool {
		k.Setup.mu.Lock()
		defer k.Setup.mu.Unlock()
		_, ok := trustsRenewal(k, NodeRing(k.Setup.Keys), storesPeer(1), r.Renewals[0].Renewal, e, slices.Repeat(marksOf(8), n))
		return ok
	}
	wantEqual(t, "how long", []bool{path(MaxRenewalPath - 1), path(MaxRenewalPath)}, []bool{true, false})
	next, _ := mustMakeRenewal(t, r, other, nowMs(), RenewalChange{}, "three")
	more, keys, mark := RenewalEntryValue(next), []any{"three"}, marksOf(8)[0]
	for what, item := range map[string][]any{
		"no path":       {more, keys},
		"a null":        {more, keys, nil},
		"a short mark":  {more, keys, []any{mark[1:]}},
		"a long path":   {more, keys, slices.Repeat([]any{mark}, MaxRenewalPath+1)},
		"one more item": {more, keys, []any{}, nil},
	} {
		if _, _, err := shareAsk(conn, []any{make([]byte, 16)}, item); codeOfErr(err) != CodeBadRequest {
			t.Errorf("%s: %v", what, err)
		}
	}
}

// The word of a lost device does not count, also if the ring does not exclude it yet and an own device that
// has not heard of the loss passes it on.
func TestKeyShareLostOnPath(t *testing.T) {
	e, _ := mustMakeRenewal(t, CreateKeyRing("one"), shareSelf(t, 9, nil), nowMs(), RenewalChange{}, "evil")
	for _, lost := range []bool{false, true} {
		k := shareTrust(t, shareDevices(t, shareDir(t, 1, familyInvites), shareDevice(t, 2, false), shareDevice(t, 3, lost)))
		want := map[bool]string{false: "ok", true: "signer"}[lost]
		wantEqual(t, "3 lost: "+want, shareGive(k, KnownRenewal{Entry: e, By: marksOf(3)}, 2, "evil"), want)
	}
}

// What others would refuse is not offered if the rest says the same.
func TestKeyShareOffered(t *testing.T) {
	k := shareTrust(t, shareDir(t, 1, nil))
	clock := keysClockAt(nowMs())
	k.Setup.Keys.Now = clock.now
	first := shareRenewed(t, CreateKeyRing("one"), "two", shareSelf(t, 8, shareGrant(t, 90, 8, KeyRenewRight, inHours(1), "")), RenewalChange{}, clock.ms.Load())
	both := shareRenewed(t, first, "three", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{}, clock.ms.Load())
	wantEqual(t, "both signers count", len(OfferedRenewals(k, both)), 2)
	clock.ms.Add(2 * 3_600_000)
	left := OfferedRenewals(k, both)
	wantEqual(t, "the token has run out", len(left) == 1 && bytes.Equal(left[0].Renewal.Signer, shareRoot(t, 90).ID), true)
	wantEqual(t, "nobody else says it: perhaps it is only this clock", len(OfferedRenewals(k, first)), 1)
	wantEqual(t, "the ring stays as it is", len(both.Renewals), 2)
}

// The path of a file is that of a node: whoever is excluded later takes with it what counts on its word,
// also after a new start.
func TestKeyPathInFile(t *testing.T) {
	file := filepath.Join(t.TempDir(), RenewalsFile)
	now := nowMs()
	r := CreateKeyRing("one")
	e, _ := mustMakeRenewal(t, r, shareSelf(t, 9, nil), now, RenewalChange{}, "evil")
	TakeRenewal(r, e, []string{"evil"}, now, func(Renewal, RenewalEntry) (RenewalTrust, bool) { return RenewalTrust{By: marksOf(5, 3)}, true })
	watchSave(t, file, r)
	again, err := LoadKeyRing(file, "one")
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "read", again.Renewals[0].By, marksOf(5, 3))
	loss := shareRenewed(t, again, "after", RenewalSigner{Root: shareRoot(t, 90)}, RenewalChange{Out: outIDs(3)}, now)
	wantEqual(t, "gone", len(loss.Renewals), 1)
}

// Too many renewals: those that only repeat others go first, however old the others are.
func TestRingRepeatsGoFirst(t *testing.T) {
	now := nowMs()
	r := shareRenewed(t, CreateKeyRing("one"), "two", shareSelf(t, 60, nil), RenewalChange{Out: outIDs(9)}, now)
	oldest := r.Renewals[0].Renewal
	key := oldest.Keys[0]
	for i := range byte(MaxRenewals + 1) { // all of them say the same as the newest, not the exclusion
		id := shareSelf(t, 61+i, nil)
		e, err := SignRenewal(id, Renewal{At: now + 1 + uint64(i), Keys: []RenewalKey{key}})
		if err != nil {
			t.Fatal(err)
		}
		TakeRenewal(r, e, []string{"two"}, now+100, anySigner)
	}
	wantEqual(t, "how many", len(r.Renewals), MaxRenewals)
	wantEqual(t, "the exclusion stays", []any{IsExcluded(r, peerOf(9)), r.Renewals[MaxRenewals-1].Renewal.At}, []any{true, oldest.At})
}

// An exclusion older than a year does not drop anything any more when it arrives late.
func TestRingOldExclusionDropsNothing(t *testing.T) {
	now, year := nowMs(), durationMs(RenewalMarkKeep)
	for _, c := range []struct {
		age  uint64
		left int
	}{{year - 1, 1}, {year, 2}} {
		r := shareRenewed(t, CreateKeyRing("one"), "two", shareSelf(t, 8, nil), RenewalChange{}, now)
		old, key := mustMakeRenewal(t, CreateKeyRing("one"), shareSelf(t, 7, nil), now-c.age, RenewalChange{Out: outIDs(8)}, "old")
		wantEqual(t, "taken", TakeRenewal(r, old, []string{key}, now, anySigner), "ok")
		wantEqual(t, "renewals left", len(r.Renewals), c.left)
	}
}

// Whoever replaces the file of a running node cannot throw out what a root of its settings has signed.
func TestNodeKeepsItsRoot(t *testing.T) {
	now, root, thief := nowMs(), shareRoot(t, 90), shareRoot(t, 91)
	dir := shareDir(t, 1, nil)
	sharePut(t, dir, shareRenewed(t, CreateKeyRing("one"), "good", RenewalSigner{Root: root}, RenewalChange{}, now-1000))
	n := shareStart(t, dir, nil)
	watchReplace(t, n, shareRenewed(t, CreateKeyRing("one"), "evil", RenewalSigner{Root: thief}, RenewalChange{Out: [][]byte{root.ID}}, now))
	signedByRoot := func(x KnownRenewal) bool { return bytes.Equal(x.Renewal.Signer, root.ID) }
	dhtUntil(t, "the file was read", func() bool { return len(NodeRing(n.Setup.Keys).Renewals) == 2 })
	wantEqual(t, "the renewal of the root", slices.ContainsFunc(NodeRing(n.Setup.Keys).Renewals, signedByRoot), true)
}

// An honest node renews what a thief has readmitted in advance: the exclusion that follows stays. Same
// case at the end of js/src/key-renew.test.ts.
func TestKeyRenewCopiedReadmission(t *testing.T) {
	strict := map[string]any{"roots": []string{RootIDText(shareRoot(t, 90).ID)}, "invite": nil}
	hold := func(b byte) *TokenBundle { return shareGrant(t, 90, b, KeyRenewRight, inHours(24*800), "") }
	people := [2]*renewBench{renewNode(t, 1, 2, 3), renewNode(t, 2, 1, 3)}
	servers := [2]*renewBench{renewAt(t, 1, renewT0, 0.5, strict), renewAt(t, 2, renewT0, 0.5, strict)}
	for i := range servers {
		people[i].n.InviteRoot = shareRoot(t, byte(101+i)) // the others know it as that of the device
		servers[i].n.held = append(servers[i].n.held, *hold(byte(1 + i)))
	}
	for _, c := range []struct {
		what   string
		a, b   *renewBench
		signer RenewalSigner
	}{{"own devices", people[0], people[1], deviceSigner(t, 3)}, {"a root", servers[0], servers[1], shareSelf(t, 3, hold(3))}} {
		// 3 is stolen: with a time a little ahead it readmits itself, and b renews before it hears of the loss
		early, key := mustMakeRenewal(t, c.b.ring(), c.signer, renewT0+4*60_000, RenewalChange{Back: append(outIDs(3), shareRoot(t, 103).ID)}, "")
		wantEqual(t, c.what+": still trusted", c.b.take(early, 3, key), "ok")
		c.b.later(10_000)
		c.b.request(KeyRenewRequest{Out: peersOf(9)})
		c.a.later(60_000)
		c.b.later(50_000)
		if c.a == people[0] {
			c.a.devices([]byte{3}, 2, 3)
			c.a.lost(3, true)
		} else {
			c.a.request(KeyRenewRequest{Fast: true, Out: peersOf(3)})
		}
		wantEqual(t, c.what+": a tells b", slices.Contains(renewTell(c.a, 1, c.b), "ok"), true)
		wantEqual(t, c.what+": b tells a", slices.Contains(renewTell(c.b, 2, c.a), "ok"), true)
		for _, x := range []*renewBench{c.a, c.b} {
			wantEqual(t, c.what+": excluded", []bool{x.out(3), x.out(9)}, []bool{true, true})
		}
	}
}

// The thief makes the other node renew by itself, with an exclusion that a newer key of the thief does not
// know, and readmits itself again and again: the exclusion stays, also after a day of comparing.
func TestKeyRenewTriggeredByThief(t *testing.T) {
	strict := map[string]any{"roots": []string{RootIDText(shareRoot(t, 90).ID)}, "invite": nil}
	hold := func(b byte) *TokenBundle { return shareGrant(t, 90, b, KeyRenewRight, inHours(24*800), "") }
	admin, other := renewAt(t, 1, renewT0, 0.5, strict), renewAt(t, 2, renewT0, 0.5, strict)
	admin.n.held, other.n.held = append(admin.n.held, *hold(1)), append(other.n.held, *hold(2))
	thief := shareSelf(t, 8, hold(8))
	give := func(at uint64, key string, c RenewalChange) {
		e, _ := mustMakeRenewal(t, CreateKeyRing("one"), thief, at, c, key)
		wantEqual(t, "from the thief: "+key, other.take(e, 8, key), "ok")
	}
	give(renewT0, "evil", RenewalChange{Out: outIDs(77)})
	give(renewT0+1, "evil too", RenewalChange{Fast: true})
	for i := 0; other.told == 0 && i < 20; i++ {
		give(other.now()+4*60_000, "ahead "+strconv.Itoa(i), RenewalChange{Fast: true, Back: outIDs(8)})
		other.duty()
		other.later(60_000)
		admin.later(60_000)
	}
	wantEqual(t, "2 has renewed by itself", other.told, 1)
	admin.request(KeyRenewRequest{Out: peersOf(8)})
	for range 24 {
		renewTell(admin, 1, other)
		renewTell(other, 2, admin)
		for _, x := range []*renewBench{admin, other} {
			wantEqual(t, "excluded", x.out(8), true)
			x.later(3_600_000)
			x.duty()
		}
	}
}

// A node that is excluded in a network with a root does not renew, neither on request nor by itself.
func TestKeyRenewShutOut(t *testing.T) {
	root := shareRoot(t, 90)
	x := renewAt(t, 1, renewT0, 0.5, map[string]any{"roots": []string{RootIDText(root.ID)}, "invite": nil}, 2)
	x.n.held = append(x.n.held, *shareGrant(t, 90, 1, KeyRenewRight, inHours(24*800), ""))
	x.request(KeyRenewRequest{Out: peersOf(9)})
	say := func(c RenewalChange) {
		t.Helper()
		e, key := x.make(RenewalSigner{Root: root}, c)
		wantEqual(t, "the root says", x.take(e, 0, key), "ok")
	}
	x.later(86_400_000)
	say(RenewalChange{Out: outIDs(1)})
	told := x.told
	x.refused(KeyRenewRequest{Out: peersOf(8)}, CodeBadRequest, "this node is excluded itself: somebody else has to readmit it")
	x.devices([]byte{2}, 2)
	wantEqual(t, "a lost device", []any{x.lost(2, true), len(waitingPeers(&x.n.KeyTodo))}, []any{false, 0})
	PutKeyTodo(&x.n.KeyTodo, KeyTodoPeer{Peer: storesPeer(8), Since: x.now(), State: KeyTodoWait})
	for _, wait := range []uint64{0, 30 * 86_400_000, 30 * 86_400_000} {
		x.later(wait)
		x.duty()
	}
	wantEqual(t, "excluded", []any{x.told, x.out(1), x.out(8), x.out(9)}, []any{told, true, false, true})
	say(RenewalChange{Back: outIDs(1)})
	x.later(renewEvery + renewWait)
	x.duty()
	wantEqual(t, "readmitted", []bool{x.out(1), x.out(8), x.out(9)}, []bool{false, true, true})
}

// Whoever is named is readmitted, also if only others have heard of the exclusion.
func TestKeyRenewReadmitsUnheard(t *testing.T) {
	x, y := renewNode(t, 1), renewNode(t, 2)
	e, key := y.make(RenewalSigner{Root: shareRoot(t, 103)}, RenewalChange{Out: outIDs(9)})
	ChangeRing(y.n.Keys, func(r *KeyRing) {
		wantEqual(t, "excluded at 2", TakeRenewal(r, e, []string{key}, y.now(), anySigner), "ok")
	})
	x.later(86_400_000)
	y.later(86_400_000)
	x.request(KeyRenewRequest{Back: peersOf(9)})
	ChangeRing(y.n.Keys, func(r *KeyRing) {
		for _, z := range x.ring().Renewals {
			wantEqual(t, "told", TakeRenewal(r, z.Entry, slices.Collect(maps.Values(x.ring().Keys)), y.now(), anySigner), "ok")
		}
	})
	wantEqual(t, "excluded at 2", y.out(9), false)
}

// Whoever is to be excluded now does not wait: the thief itself may have used up the room. But not more at
// once than fit into a renewal with the node itself.
func TestKeyRenewUrgent(t *testing.T) {
	x := renewNode(t, 1)
	thief := RenewalSigner{Root: shareRoot(t, 102)}
	for range MaxRenewalKeys {
		e, key := x.make(thief, RenewalChange{})
		ChangeRing(x.n.Keys, func(r *KeyRing) { wantEqual(t, "flood", TakeRenewal(r, e, []string{key}, x.now(), anySigner), "ok") })
		x.later(60_000)
	}
	x.refused(KeyRenewRequest{}, CodeTooMany, "renewed too often")
	wantEqual(t, "at once", x.request(KeyRenewRequest{Fast: true, Out: peersOf(2)}), x.now()+renewFast)
	wantEqual(t, "excluded", x.out(2), true)
	many := make([]PeerID, MaxRenewalMarks-1)
	for i := range many {
		many[i] = PeerID(madeUp(i))
	}
	told := x.told
	x.refused(KeyRenewRequest{Out: many, Back: peersOf(2)}, CodeBadRequest, "at most 999 exclusions and readmissions at once")
	wantEqual(t, "nothing happened", []any{x.told, x.out(2), len(x.n.KeyTodo.Peers)}, []any{told, true, 1})
	x.request(KeyRenewRequest{Out: many})
	wantEqual(t, "999", countOut(x.ring(), madeUps(0, MaxRenewalMarks-1)), MaxRenewalMarks-1)
}
