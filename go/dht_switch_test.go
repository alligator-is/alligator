package alligator

// The own DHT while the network key changes (SPEC 2.4, 2.6): two keys on one UDP port, the way from
// the old to the new one, and what somebody finds who knows only the old key. Same cases in
// js/src/dht-switch.test.ts and rust/tests/dht_switch.rs.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"
)

// switchNets are the network keys of one node, which the test changes while it runs.
type switchNets struct{ list atomic.Pointer[[][]byte] }

func (n *switchNets) set(kNets ...[]byte) { n.list.Store(&kNets) }
func (n *switchNets) get() [][]byte       { return *n.list.Load() }

func switchNetsOf(kNets ...[]byte) *switchNets {
	n := &switchNets{}
	n.set(kNets...)
	return n
}

func switchService(t *testing.T, n byte, kNet []byte, server bool) *DHTService {
	t.Helper()
	return dhtStart(t, n, func(o *DHTServiceOptions) {
		o.KNet, o.Server, o.Timeout = kNet, func() bool { return server }, 300*time.Millisecond
		o.RequestsPerIP, o.StoresPerIP = 1_000_000, 1_000_000
	})
}

func switchPing(s, to *DHTService) string {
	_, err := DHTAsk(context.Background(), s, dhtAt(to), DHTQuery{Kind: DHTPing})
	switch {
	case err == nil:
		return "answer"
	case errors.Is(err, ErrDHTTimeout):
		return "timeout"
	}
	return err.Error()
}

func TestDHTSwitchTwoKeysOnePort(t *testing.T) {
	t.Parallel()
	one, two := NetKey("one"), NetKey("two")
	a := switchService(t, 1, one, true)
	b, err := StartDHTBeside(a, two)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseDHT(b) })
	s1, s2, other := switchService(t, 2, one, true), switchService(t, 3, two, true), switchService(t, 4, NetKey("three"), true)
	wantEqual(t, "one port", a.Port, b.Port)
	wantEqual(t, "asked", []string{switchPing(s1, a), switchPing(s2, b), switchPing(other, a)}, []string{"answer", "answer", "timeout"})
	wantEqual(t, "asking", []string{switchPing(a, s1), switchPing(b, s2), switchPing(a, s2)}, []string{"answer", "answer", "timeout"})
	// a server that has asked is a contact only under its key
	wantEqual(t, "contacts", []string{dhtKnown(a), dhtKnown(b)}, []string{"[2]", "[3]"})
	CloseDHT(a)
	wantEqual(t, "the first is closed", []string{switchPing(s1, a), switchPing(s2, b)}, []string{"timeout", "answer"})
	if _, err := StartDHTBeside(a, one); !errors.Is(err, ErrDHTClosed) {
		t.Errorf("beside a closed one: %v", err)
	}
	wantEqual(t, "the other one still answers", switchPing(s2, b), "answer")
	CloseDHT(b)
	wantEqual(t, "the last is closed", switchPing(s2, b), "timeout")
	o := b.Options
	o.Port, o.KNet = b.Port, one
	again, err := StartDHT(o)
	if err != nil {
		t.Fatal("the port is not free again:", err)
	}
	CloseDHT(again)
}

func TestDHTSwitchServersMove(t *testing.T) {
	t.Parallel()
	one, two := NetKey("one"), NetKey("two")
	dir := t.TempDir()
	nets := map[byte]*switchNets{}
	start := func(n byte, bootstrap ...string) *NodeDHT {
		nets[n] = switchNetsOf(one)
		own := [][]byte{dhtTestAddr(t, n, 4100)}
		d := StartNodeDHTRuns(switchService(t, n, one, true), DHTRunOptions{Addrs: func() [][]byte { return own }, Bootstrap: bootstrap,
			Cache: filepath.Join(dir, fmt.Sprintf("%d.cache", n)), Tick: 50 * time.Millisecond}, nets[n].get, 50*time.Millisecond, nil)
		t.Cleanup(func() { CloseNodeDHT(d) })
		return d
	}
	a := start(1)
	all := []*NodeDHT{a}
	for _, n := range []byte{2, 3, 4} {
		all = append(all, start(n, fmt.Sprintf("/ip4/127.0.0.1/udp/%d", ActiveDHT(a).Service.Port)))
	}
	find := func(s *DHTService, n byte) string {
		return dhtRecordText(t, DHTLookup(context.Background(), s, dhtTestID(t, n).PeerID, nil))
	}
	every := func(list []*NodeDHT, ok func(*NodeDHT) bool) func() bool {
		return func() bool { return !slices.ContainsFunc(list, func(d *NodeDHT) bool { return !ok(d) }) }
	}
	// ready: so many runs, and the last one has contacts and has published
	ready := func(runs, contacts int) func(*NodeDHT) bool {
		return func(d *NodeDHT) bool {
			list := DHTRuns(d)
			r := list[len(list)-1]
			return len(list) == runs && DHTRunStatusOf(r).Contacts >= contacts && dhtPublished(r) > 0
		}
	}
	dhtUntil(t, "all know each other", every(all, ready(1, 3)))
	// an hour before the switch: 1 to 3 have the new key, 4 not yet
	for _, n := range []byte{1, 2, 3} {
		nets[n].set(one, two)
	}
	dhtUntil(t, "three under the new key", every(all[:3], ready(2, 2)))
	wantEqual(t, "the old key still applies", ActiveDHT(a).Service.Options.KNet, one)
	services := DHTServices(a)
	wantEqual(t, "services", len(services), 2)
	wantEqual(t, "one port", services[0].Port, services[1].Port)
	wantEqual(t, "3 under the new key", find(services[1], 3), dhtTestText(3, 4100))
	wantEqual(t, "4 under the new key", find(services[1], 4), "none")
	wantEqual(t, "4 under the old key", find(services[0], 4), dhtTestText(4, 4100))
	nets[4].set(one, two)
	dhtUntil(t, "4 under the new key", every(all[3:], ready(2, 3)))
	// the switch, then five minutes later the end of the old key
	for _, n := range nets {
		n.set(two, one)
	}
	dhtUntil(t, "the new one applies", every(all, func(d *NodeDHT) bool { return string(ActiveDHT(d).Service.Options.KNet) == string(two) }))
	for _, d := range all {
		wantEqual(t, "both run", len(DHTRuns(d)), 2)
	}
	old := DHTRuns(a)[1]
	for _, n := range nets {
		n.set(two)
	}
	dhtUntil(t, "the old one is over", func() bool {
		return every(all, func(d *NodeDHT) bool { return len(DHTRuns(d)) == 1 })() && dhtClosed(old.Service)
	})
	wantEqual(t, "2 under the new key", find(ActiveDHT(all[3]).Service, 2), dhtTestText(2, 4100))
	// somebody with only the old key, who knows the address of a server
	left := switchService(t, 9, one, false)
	wantEqual(t, "a question with the old key", switchPing(left, ActiveDHT(a).Service), "timeout")
	wantEqual(t, "a search with the old key", find(left, 2), "none")
}

func TestDHTSwitchCacheAndPeers(t *testing.T) {
	t.Parallel()
	one, two := NetKey("one"), NetKey("two")
	nets := switchNetsOf(one)
	cache := filepath.Join(t.TempDir(), "dht.cache")
	s := switchService(t, 1, one, true)
	var started []uint16
	d := StartNodeDHTRuns(s, DHTRunOptions{Addrs: func() [][]byte { return nil }, Cache: cache, Tick: 50 * time.Millisecond}, nets.get, time.Minute,
		func(r *DHTRun) { started = append(started, r.Service.Port) })
	t.Cleanup(func() { CloseNodeDHT(d) })
	s1, s2 := switchService(t, 2, one, true), switchService(t, 3, two, true)
	wantEqual(t, "under the old key", switchPing(s, s1), "answer")
	nets.set(one, two)
	SwitchDHT(d)
	wantEqual(t, "started", started, []uint16{s.Port})
	wantEqual(t, "under the new key", switchPing(DHTRuns(d)[1].Service, s2), "answer")
	p := NodeDHTPeerOf(d, dhtTestID(t, 3).PeerID)
	wantEqual(t, "the contact of the new key", []any{p.IsContact, p.Contact.Port}, []any{true, s2.Port})
	nets.set(two)
	SwitchDHT(d)
	if _, err := os.Stat(cache); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the old one writes nothing at its end: %v", err)
	}
	wantEqual(t, "forgotten from the start contacts of the new one", NodeDHTForget(d, dhtTestID(t, 2).PeerID), true)
	wantEqual(t, "nothing left to forget", NodeDHTForget(d, dhtTestID(t, 2).PeerID), false)
	CloseNodeDHT(d)
	var kept []PeerID
	for _, c := range LoadDHTCache(cache, nowMs()) {
		kept = append(kept, c.PeerID)
	}
	wantEqual(t, "dht.cache", kept, []PeerID{dhtTestID(t, 3).PeerID})
	SwitchDHT(d) // after the end: nothing
	wantEqual(t, "started after the end", len(started), 1)
}

func TestDHTSwitchRunningNodes(t *testing.T) {
	t.Parallel()
	const minute = uint64(60_000)
	real := nowMs()
	from := real + 90*minute
	var ahead atomic.Int64
	now := func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	k := NewNodeKeys(CreateKeyRing("one"), nil)
	e, key := mustMakeRenewal(t, NodeRing(k), classicSigner(t, seedOf(90)), from-durationMs(RenewalSpread), RenewalChange{}, "two")
	ChangeRing(k, func(r *KeyRing) {
		if got := TakeRenewal(r, e, []string{key}, real, anySigner); got != "ok" {
			t.Fatal(got)
		}
	})
	node := func(n byte, knows bool, mode string, bootstrap ...string) *RunningNode {
		t.Helper()
		ring := CreateKeyRing("one")
		if knows {
			ring = NodeRing(k)
		}
		dir := keysNodeDir(t, n, map[string]any{"announce": []string{fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", 4100+int(n))}, "connect": map[string]any{"lookup": false},
			"dht": map[string]any{"mode": mode, "bootstrap": append([]string{}, bootstrap...), "port": nil}}, ring)
		return runOrFail(t, dir, RunOptions{DialLoopback: true, Now: now, DHTTest: DHTTest{Tick: 50 * time.Millisecond, Timeout: 300 * time.Millisecond}})
	}
	a := node(1, true, "server")
	at := fmt.Sprintf("/ip4/127.0.0.1/udp/%d", a.DHTPort)
	b, c := node(2, true, "server", at), node(3, true, "client", at)
	missed := node(4, false, "client", at) // as a server it would still have the old entries itself for an hour
	finds := func(x *RunningNode, n byte) bool { return dhtNodeLookup(t, x, dhtTestID(t, n).PeerID) != "none" }
	dhtUntil(t, "everyone under the old key", func() bool { return finds(c, 2) && finds(b, 3) && finds(c, 4) && finds(missed, 2) })
	st, _ := NodeDHTStatus(a)
	wantEqual(t, "a server", st.Server, true)
	ahead.Store(int64(60 * time.Minute)) // half an hour before the switch
	dhtUntil(t, "still everyone under the old key", func() bool { return finds(missed, 2) && finds(c, 4) })
	// the second service of everyone who knows the new key, before the time goes past the switch
	dhtUntil(t, "two services everywhere", func() bool {
		return !slices.ContainsFunc([]*RunningNode{a, b, c}, func(n *RunningNode) bool {
			runs := DHTRuns(n.dht)
			return len(runs) != 2 || dhtState(runs[1]) != DHTReady || dhtPublished(runs[1]) == 0
		})
	})
	ahead.Store(int64(91 * time.Minute))
	// a search takes the key of the last look at the time
	dhtUntil(t, "the new key applies", func() bool {
		return !slices.ContainsFunc([]*RunningNode{a, b, c}, func(n *RunningNode) bool {
			return string(ActiveDHT(n.dht).Service.Options.KNet) != string(NetKey("two"))
		})
	})
	dhtUntil(t, "right after the switch", func() bool { return finds(c, 2) && finds(b, 3) })
	dhtUntil(t, "who missed it is no longer found", func() bool { return !finds(c, 4) })
	ahead.Store(int64(96 * time.Minute))
	dhtUntil(t, "the old key is over", func() bool { return !finds(missed, 2) })
	dhtUntil(t, "the others still find each other", func() bool { return finds(c, 2) && finds(b, 3) })
	dhtUntil(t, "one service", func() bool { return len(DHTRuns(a.dht)) == 1 })
}
