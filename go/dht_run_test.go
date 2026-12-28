package alligator

// Search, publishing and start contacts of the DHT on 127.0.0.1 (SPEC 2.4, PLANUNG 4d.4).

import (
	"bytes"
	"context"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	dhtTestDay  = 20_834
	dhtTestHour = 3_600_000
)

func dhtTestAddr(t *testing.T, n byte, port int) []byte {
	return mustMA(t, fmt.Sprintf("/ip4/192.0.2.%d/tcp/%d", n, port))
}

func dhtTestText(n, port int) string { return fmt.Sprintf("/ip4/192.0.2.%d/tcp/%d", n, port) }

// dhtLoop runs a node of the DHT with its loop; it publishes /ip4/192.0.2.<n>/tcp/4100.
func dhtLoop(t *testing.T, n byte, o DHTRunOptions, change func(*DHTServiceOptions)) *DHTRun {
	t.Helper()
	own := [][]byte{dhtTestAddr(t, n, 4100)}
	if o.Addrs == nil {
		o.Addrs = func() [][]byte { return own }
	}
	o.Tick = 50 * time.Millisecond
	r := StartDHTRun(dhtStart(t, n, func(so *DHTServiceOptions) {
		so.RequestsPerIP, so.StoresPerIP = 1_000_000, 1_000_000 // all nodes have the same IP here
		if change != nil {
			change(so)
		}
	}), o)
	t.Cleanup(func() { CloseDHTRun(r) })
	return r
}

func dhtStartAt(r *DHTRun, peer bool) []string {
	s := fmt.Sprintf("/ip4/127.0.0.1/udp/%d", r.Service.Port)
	if peer {
		s += "/alg-dht/" + PeerIDText(r.Service.Options.Identity.PeerID)
	}
	return []string{s}
}

func dhtRecordText(t *testing.T, record []byte) string {
	t.Helper()
	if record == nil {
		return "none"
	}
	r, err := ParseAddressRecord(record)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, a := range r.Addrs {
		s, err := MultiaddrText(a)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return strings.Join(out, ",")
}

func dhtFindText(t *testing.T, r *DHTRun, n byte) string {
	t.Helper()
	return dhtRecordText(t, DHTLookup(context.Background(), r.Service, dhtTestID(t, n).PeerID, nil))
}

func dhtPublished(r *DHTRun) int { return DHTRunStatusOf(r).Published }

func dhtState(r *DHTRun) string { return DHTRunStatusOf(r).State }

func dhtClient(o *DHTServiceOptions) { o.Server = func() bool { return false } }

// dhtNoon: in the first hour of a day a search looks for the entry of yesterday too, and that finds
// more contacts.
func dhtNoon(o *DHTServiceOptions) {
	noon := time.UnixMilli(dhtTestDay*dhtDayMs + 12*dhtTestHour)
	o.Now = func() time.Time { return noon }
}

func TestDHTFindEachOther(t *testing.T) {
	all := []*DHTRun{dhtLoop(t, 1, DHTRunOptions{}, nil)}
	for n := byte(2); n <= 11; n++ {
		var change func(*DHTServiceOptions)
		if n > 8 {
			change = dhtClient
		}
		all = append(all, dhtLoop(t, n, DHTRunOptions{Bootstrap: dhtStartAt(all[0], n%2 == 0)}, change))
	}
	dhtUntil(t, "all have published", func() bool {
		return !slices.ContainsFunc(all, func(r *DHTRun) bool { return dhtState(r) != DHTReady || dhtPublished(r) == 0 })
	})
	var wg sync.WaitGroup
	for i, r := range all {
		for n := byte(1); n <= 11; n++ {
			wg.Go(func() {
				if got := dhtRecordText(t, DHTLookup(context.Background(), r.Service, dhtTestID(t, n).PeerID, nil)); got != dhtTestText(int(n), 4100) {
					t.Errorf("node %d looks for %d: %s", i+1, n, got)
				}
			})
		}
	}
	wg.Wait()
	wantEqual(t, "unknown peer", dhtFindText(t, all[0], 12), "none")
	dhtUntil(t, "a client knows all servers", func() bool { return DHTRunStatusOf(all[10]).Contacts == 8 })
	s := DHTRunStatusOf(all[10])
	// it may have published before it knew all of them
	if s.Server || s.Stored != 0 || s.Inbound != 0 || s.Published < 1 || s.Published > 8 {
		t.Errorf("a client: %+v", s)
	}
}

func TestDHTOneServer(t *testing.T) {
	a := dhtLoop(t, 1, DHTRunOptions{}, nil)
	dhtUntil(t, "alone", func() bool { return dhtState(a) == DHTAlone })
	c := dhtLoop(t, 2, DHTRunOptions{Bootstrap: dhtStartAt(a, true)}, dhtClient)
	dhtUntil(t, "published", func() bool { return dhtPublished(c) == 1 })
	wantEqual(t, "the server reads its own store", dhtFindText(t, a, 2), dhtTestText(2, 4100))
	wantEqual(t, "the server keeps its own entry", dhtFindText(t, c, 1), dhtTestText(1, 4100))
	wantEqual(t, "own entry", dhtFindText(t, c, 2), dhtTestText(2, 4100))
	wantEqual(t, "state", []any{dhtState(a), dhtPublished(a)}, []any{DHTAlone, 0})
}

// Who starts while its start contact is alone knows the others soon.
func TestDHTStartContactAlone(t *testing.T) {
	var ms atomic.Int64
	a := dhtLoop(t, 1, DHTRunOptions{}, dhtNoon)
	at := DHTRunOptions{Bootstrap: dhtStartAt(a, true)}
	c := dhtLoop(t, 2, at, func(o *DHTServiceOptions) {
		dhtClient(o)
		dhtNoon(o)
		o.Clock = ms.Load
	})
	contacts := func(r *DHTRun) int { return DHTRunStatusOf(r).Contacts }
	dhtUntil(t, "C is ready", func() bool { return dhtPublished(c) == 1 })
	b, d := dhtLoop(t, 3, at, dhtNoon), dhtLoop(t, 4, at, dhtNoon)
	// who published when it knew only one of the others does so again after a minute
	dhtUntil(t, "the servers know each other", func() bool {
		return !slices.ContainsFunc([]*DHTRun{a, b, d}, func(r *DHTRun) bool { return contacts(r) != 2 || dhtPublished(r) == 0 })
	})
	wantEqual(t, "C finds B at A", dhtFindText(t, c, 3), dhtTestText(3, 4100))
	wantEqual(t, "A has the entry itself and names nobody", contacts(c), 1)
	ms.Store(4999)
	time.Sleep(150 * time.Millisecond)
	wantEqual(t, "not yet", contacts(c), 1)
	ms.Store(5000)
	dhtUntil(t, "C has searched again", func() bool { return contacts(c) == 3 })
	CloseDHTRun(a)
	wantEqual(t, "without A", dhtFindText(t, c, 4), dhtTestText(4, 4100))
	for i, want := range map[int]time.Duration{0: 5 * time.Second, 1: 10 * time.Second, 9: 2560 * time.Second, 10: time.Hour, 1000: time.Hour} {
		wantEqual(t, fmt.Sprint("waiting time after ", i), DHTFewWait(i), want)
	}
}

func TestDHTNewAddresses(t *testing.T) {
	a := dhtLoop(t, 1, DHTRunOptions{}, nil)
	b := dhtLoop(t, 2, DHTRunOptions{Bootstrap: dhtStartAt(a, true)}, nil)
	dhtUntil(t, "A knows B", func() bool { return DHTRunStatusOf(a).Contacts == 1 }) // else C may publish at A alone
	var port atomic.Int32
	port.Store(4100)
	c := dhtLoop(t, 3, DHTRunOptions{Bootstrap: dhtStartAt(a, true), Addrs: func() [][]byte {
		if p := port.Load(); p != 0 {
			return [][]byte{dhtTestAddr(t, 3, int(p))}
		}
		return nil
	}}, nil)
	dhtUntil(t, "published", func() bool { return dhtPublished(c) == 2 && dhtFindText(t, b, 3) == dhtTestText(3, 4100) })
	port.Store(4200)
	dhtUntil(t, "changed", func() bool { return dhtFindText(t, b, 3) == dhtTestText(3, 4200) })
	// A has only a later one: found gets each better one, the result is the latest
	now := nowMs() + 1000
	entry, err := CreateDHTEntry(dhtTestID(t, 3), dhtTestNet, [][]byte{dhtTestAddr(t, 3, 4300)}, 3600, now, DHTDay(now), dhtRandom(12))
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "store", dhtAskOK(t, b.Service, dhtAt(a.Service), DHTQuery{Kind: DHTStoreCall, Entry: &entry}).Result, DHTStoreOK)
	var found []string
	last := dhtRecordText(t, DHTLookup(context.Background(), b.Service, dhtTestID(t, 3).PeerID, func(rec []byte) { found = append(found, dhtRecordText(t, rec)) }))
	if last != dhtTestText(3, 4300) || found[len(found)-1] != last {
		t.Errorf("found %v, result %s", found, last)
	}
	port.Store(0)
	dhtUntil(t, "nothing to publish", func() bool { return dhtPublished(c) == 0 })
}

func TestDHTGrown(t *testing.T) {
	var now atomic.Int64
	now.Store(dhtTestDay*dhtDayMs + 12*dhtTestHour) // noon: in the last hour of a day the entry of tomorrow goes out too (DX3)
	clock := func(o *DHTServiceOptions) { o.Now = func() time.Time { return time.UnixMilli(now.Load()) } }
	a := dhtLoop(t, 1, DHTRunOptions{}, clock)
	b := dhtLoop(t, 2, DHTRunOptions{Bootstrap: dhtStartAt(a, true)}, clock)
	dhtUntil(t, "published", func() bool { return dhtPublished(a) == 1 && dhtPublished(b) == 1 })
	both := append(dhtStartAt(a, true), dhtStartAt(b, true)...)
	c, d := dhtLoop(t, 3, DHTRunOptions{Bootstrap: both}, clock), dhtLoop(t, 4, DHTRunOptions{Bootstrap: both}, clock)
	dhtUntil(t, "all know each other", func() bool {
		return !slices.ContainsFunc([]*DHTRun{a, b, c, d}, func(r *DHTRun) bool { return DHTRunStatusOf(r).Contacts != 3 })
	})
	now.Add(DHTGrown.Milliseconds() - 1)
	time.Sleep(200 * time.Millisecond)
	wantEqual(t, "before a minute", []int{dhtPublished(a), dhtPublished(b)}, []int{1, 1})
	now.Add(1)
	dhtUntil(t, "published again", func() bool { return dhtPublished(a) == 3 && dhtPublished(b) == 3 })
}

func TestDHTDayChange(t *testing.T) {
	var now atomic.Int64
	now.Store(dhtTestDay*dhtDayMs + 22*dhtTestHour)
	clock := func(o *DHTServiceOptions) { o.Now = func() time.Time { return time.UnixMilli(now.Load()) } }
	half := func() float64 { return 0.5 }
	a := dhtLoop(t, 1, DHTRunOptions{Random: half}, clock)
	b := dhtLoop(t, 2, DHTRunOptions{Bootstrap: dhtStartAt(a, true), Random: half}, clock)
	planned := func(r *DHTRun) map[uint32]bool { // day → is it out?
		r.mu.Lock()
		defer r.mu.Unlock()
		out := map[uint32]bool{}
		for day, e := range r.schedule {
			out[day-dhtTestDay] = e.Out
		}
		return out
	}
	seq := func(day uint32) uint64 {
		key, err := DHTBlindKey(dhtTestNet, dhtTestID(t, 2).PeerID, day)
		if err != nil {
			t.Fatal(err)
		}
		a.Service.mu.Lock()
		defer a.Service.mu.Unlock()
		if e := dhtKept(a.Service, DHTTarget(key)); e != nil {
			return e.Seq
		}
		return 0
	}
	dhtUntil(t, "published", func() bool { return dhtPublished(a) == 1 && dhtPublished(b) == 1 })
	wantEqual(t, "at 22:00", planned(b), map[uint32]bool{0: true})
	if seq(dhtTestDay) == 0 || seq(dhtTestDay+1) != 0 {
		t.Error("only the entry of today")
	}
	now.Add(dhtTestHour) // 23:00: tomorrow's entry waits for its time
	dhtUntil(t, "planned", func() bool { return len(planned(a)) == 2 && len(planned(b)) == 2 })
	wantEqual(t, "at 23:00", planned(b)[1], false)
	now.Add(dhtTestHour / 2)
	dhtUntil(t, "tomorrow is out", func() bool { return planned(a)[1] && planned(b)[1] })
	if s := seq(dhtTestDay + 1); s == 0 || s == seq(dhtTestDay) {
		t.Error("each day has its own seq (DB11)")
	}
	now.Add(dhtTestHour/2 + 1000) // 00:00:01
	wantEqual(t, "after midnight", dhtFindText(t, a, 2), dhtTestText(2, 4100))
	now.Add(50 * 60_000) // 00:50: the entry of yesterday is over, today's has been renewed
	dhtUntil(t, "renewed", func() bool { return len(planned(b)) == 1 && dhtFindText(t, a, 2) == dhtTestText(2, 4100) })
	wantEqual(t, "at 00:50", planned(b), map[uint32]bool{1: true})
}

func TestDHTCacheOnly(t *testing.T) {
	cache := filepath.Join(t.TempDir(), DHTCacheFile)
	a := dhtLoop(t, 1, DHTRunOptions{}, nil)
	b := dhtLoop(t, 2, DHTRunOptions{Bootstrap: dhtStartAt(a, true)}, nil)
	c := dhtLoop(t, 3, DHTRunOptions{Bootstrap: dhtStartAt(a, true), Cache: cache}, nil)
	dhtUntil(t, "C knows both", func() bool { return DHTRunStatusOf(c).Contacts == 2 })
	CloseDHTRun(c)
	inFile := func() map[PeerID]bool {
		raw, err := os.ReadFile(cache)
		if err != nil {
			t.Fatal(err)
		}
		list, err := DecodeDHTCache(raw)
		if err != nil {
			t.Fatal(err)
		}
		out := map[PeerID]bool{}
		for _, x := range list {
			out[x.PeerID] = true
		}
		return out
	}
	one, two := dhtTestID(t, 1).PeerID, dhtTestID(t, 2).PeerID
	wantEqual(t, "in the file", inFile(), map[PeerID]bool{one: true, two: true})
	again := dhtLoop(t, 3, DHTRunOptions{Cache: cache}, nil)
	dhtUntil(t, "ready again", func() bool { return dhtState(again) == DHTReady })
	wantEqual(t, "found after the restart", dhtFindText(t, again, 2), dhtTestText(2, 4100))
	// what is still under way would make B known again: the own entry it takes, its last packets
	dhtUntil(t, "own entry out", func() bool { return dhtPublished(again) > 0 })
	CloseDHTRun(b)
	dhtAskOK(t, again.Service, dhtAt(a.Service), DHTQuery{Kind: DHTPing})
	if !DHTForgetPeer(again, two) {
		t.Error("nothing forgotten")
	}
	wantEqual(t, "in the file after forgetting", inFile(), map[PeerID]bool{one: true})
	if DHTForgetPeer(again, two) {
		t.Error("forgotten twice")
	}
}

func dhtFails(r *DHTRun) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.fails
}

func TestDHTRetryAndNewServer(t *testing.T) {
	var ms atomic.Int64
	var server atomic.Bool
	late := dhtStart(t, 1, nil)
	CloseDHT(late)
	b := dhtLoop(t, 2, DHTRunOptions{Bootstrap: []string{fmt.Sprintf("/ip4/127.0.0.1/udp/%d", late.Port)}}, func(o *DHTServiceOptions) {
		o.Clock, o.Timeout, o.Server = ms.Load, 100*time.Millisecond, server.Load
	})
	dhtUntil(t, "alone", func() bool { return dhtFails(b) == 1 })
	ms.Store(4_999)
	time.Sleep(200 * time.Millisecond)
	wantEqual(t, "before 5 s", []any{dhtFails(b), dhtState(b)}, []any{1, DHTAlone})
	ms.Store(5_000)
	dhtUntil(t, "tried twice", func() bool { return dhtFails(b) == 2 })
	a := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Port = late.Port })
	ms.Store(14_999)
	time.Sleep(200 * time.Millisecond)
	wantEqual(t, "now 10 s", []any{dhtFails(b), dhtState(b)}, []any{2, DHTAlone})
	ms.Store(15_000)
	dhtUntil(t, "ready", func() bool { return dhtState(b) == DHTReady })
	time.Sleep(100 * time.Millisecond)
	wantEqual(t, "a client names itself nowhere", DHTStatusOf(a).Contacts, 0)
	server.Store(true)
	dhtUntil(t, "A knows the new server", func() bool { return DHTStatusOf(a).Contacts == 1 })
}

// Who has lost the others asks its start contacts again, not only the contacts it still has (DX19).
func TestDHTAsksStartContactsAgain(t *testing.T) {
	var ms atomic.Int64
	clock := func(o *DHTServiceOptions) { o.Clock = ms.Load }
	contacts := func(r *DHTRun) int { return DHTStatusOf(r.Service).Contacts }
	a, d := dhtStart(t, 1, nil), dhtStart(t, 2, nil) // they ask nobody by themselves
	c := dhtLoop(t, 3, DHTRunOptions{Bootstrap: []string{fmt.Sprintf("/ip4/127.0.0.1/udp/%d", a.Port)}}, clock)
	dhtUntil(t, "C is ready", func() bool { return dhtPublished(c) == 1 })
	dhtReach(context.Background(), c.Service, dhtAt(d))
	dhtUntil(t, "A stays forgotten", func() bool { // what A still has under way makes it known again
		DHTForget(c.Service, a.Options.Identity.PeerID)
		time.Sleep(200 * time.Millisecond)
		return contacts(c) == 1
	})
	ms.Store(4_999)
	time.Sleep(150 * time.Millisecond)
	wantEqual(t, "D knows nobody else", contacts(c), 1)
	ms.Store(5_000)
	dhtUntil(t, "C knows A again", func() bool { return contacts(c) == 2 })
}

// With enough contacts it asks the lost ones after an hour, so that two parts of a network meet again.
func TestDHTAsksLostContactsHourly(t *testing.T) {
	var ms atomic.Int64
	nothing := DHTRunOptions{Addrs: func() [][]byte { return nil }} // without an entry it asks nobody about it
	c := dhtLoop(t, 1, nothing, func(o *DHTServiceOptions) { o.Clock = ms.Load })
	contacts := func() int { return DHTStatusOf(c.Service).Contacts }
	for n := byte(2); n <= 10; n++ {
		dhtReach(context.Background(), c.Service, dhtAt(dhtStart(t, n, nil)))
	}
	dhtUntil(t, "ready", func() bool { return dhtState(c) == DHTReady && contacts() == 9 })
	ms.Store(600_000) // now dht.cache is written
	dhtUntil(t, "remembered", func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.saved == 600_000
	})
	DHTForget(c.Service, dhtTestID(t, 2).PeerID)
	ms.Store(3_599_999)
	time.Sleep(150 * time.Millisecond)
	wantEqual(t, "contacts", contacts(), 8)
	ms.Store(3_600_000)
	dhtUntil(t, "it knows the lost one again", func() bool { return contacts() == 9 })
}

// TestDHTForeignEntry: an entry that cannot be opened is no fault of the server that keeps it.
func TestDHTForeignEntry(t *testing.T) {
	a, b := dhtStart(t, 1, nil), dhtStart(t, 2, dhtClient)
	other, target := dhtTestEntry(t, 9)
	dhtAskOK(t, b, dhtAt(a), DHTQuery{Kind: DHTStoreCall, Entry: other})
	for range 4 {
		var got atomic.Int32
		if found := DHTFind(context.Background(), b, target, func(DHTEntry) { got.Add(1) }); len(found) != 1 || got.Load() != 1 {
			t.Fatalf("found %v, %d entries", found, got.Load())
		}
		if r := DHTLookup(context.Background(), b, dhtTestID(t, 8).PeerID, nil); r != nil {
			t.Fatal("found the record of another one")
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, x := range b.table.Buckets {
		for _, c := range x.Contacts {
			if c.Fails != 0 {
				t.Errorf("%d failed attempts", c.Fails)
			}
		}
	}
}

// TestDHTSlowServers: servers that do not exist do not use up the time of a search.
func TestDHTSlowServers(t *testing.T) {
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Timeout = 2 * time.Second })
	target := dhtRandom(32)
	for i := range 6 {
		dhtAskOK(t, s, dhtAt(dhtStart(t, byte(10+i), nil)), DHTQuery{Kind: DHTPing})
	}
	// 8 contacts that do not answer, nearer than all others
	for i := range 8 {
		silent := dhtStart(t, byte(30+i), dhtClient)
		id := bytes.Clone(target)
		id[31] ^= byte(i + 1)
		s.mu.Lock()
		DHTAnswered(s.table, DHTNode{ID: id, PeerID: silent.Options.Identity.PeerID, IP: dhtLoopback, Port: silent.Port}, uint64(time.Now().UnixMilli()))
		s.mu.Unlock()
	}
	began := time.Now()
	if found := DHTFind(context.Background(), s, target, nil); len(found) != 6 {
		t.Errorf("%d servers, want all 6 that exist", len(found))
	}
	// 3 s without load; before, each three of the eight took 2 s, so 6 s (PLANUNG CI30)
	if d := time.Since(began); d > 5500*time.Millisecond {
		t.Error("took", d)
	}
}

func TestDHTSearchesAtOnce(t *testing.T) {
	var silent atomic.Bool
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Timeout = 300 * time.Millisecond })
	b := dhtStart(t, 3, func(o *DHTServiceOptions) { o.Server = func() bool { return !silent.Load() } })
	DHTHint(s, dhtContactOf(b))
	dhtUntil(t, "contact", func() bool { return DHTStatusOf(s).Contacts == 1 })
	silent.Store(true)
	t0 := time.Now()
	var wg sync.WaitGroup
	var most atomic.Int32
	for range 10 {
		wg.Go(func() { DHTFind(context.Background(), s, dhtRandom(32), nil) })
	}
	dhtUntil(t, "eight run", func() bool { most.Store(int32(len(s.searches))); return most.Load() == DHTSearches })
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if got := DHTFind(ctx, s, dhtRandom(32), nil); got != nil || time.Since(t0) > 280*time.Millisecond {
		t.Errorf("a waiting search ends with its context: %v after %v", got, time.Since(t0))
	}
	wg.Wait()
	if d := time.Since(t0); d < 280*time.Millisecond || len(s.searches) != 0 {
		t.Errorf("all searches after %v, %d still run", d, len(s.searches))
	}
}

func TestDHTRefresh(t *testing.T) {
	var ms atomic.Int64
	a := dhtLoop(t, 1, DHTRunOptions{}, nil)
	b := dhtLoop(t, 2, DHTRunOptions{Bootstrap: dhtStartAt(a, true)}, func(o *DHTServiceOptions) { o.Clock = ms.Load })
	dhtUntil(t, "ready", func() bool { return dhtState(b) == DHTReady && dhtPublished(b) == 1 })
	s := b.Service
	bucket := DHTCommonBits(s.table.Self, a.Service.table.Self)
	seen := func() int64 {
		s.mu.Lock()
		defer s.mu.Unlock()
		if at, ok := s.searched[bucket]; ok {
			return at
		}
		return -1
	}
	dhtUntil(t, "asked after the start", func() bool { return seen() >= 0 })
	before := seen()
	ms.Store(before + dhtTestHour - 1)
	time.Sleep(150 * time.Millisecond)
	wantEqual(t, "before an hour", seen(), before)
	ms.Add(1)
	dhtUntil(t, "asked again (DT3)", func() bool { return seen() == ms.Load() })
}

func TestDHTInbound(t *testing.T) {
	var ms atomic.Int64
	a := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Clock, o.Timeout = ms.Load, 50*time.Millisecond })
	b := dhtStart(t, 2, dhtClient)
	w := dhtNewWire(t, 0)
	inbound := func() int { return DHTStatusOf(a).Inbound }
	ping := DHTQuery{Kind: DHTPing}
	dhtAskOK(t, b, dhtAt(a), ping)
	wantEqual(t, "one request", inbound(), 1)
	// a packet that gets no answer does not count
	w.send(dhtTestRequest(t, ping, time.Now(), NetKey("other")), a.Port)
	// whom A has asked itself may come through a firewall
	if _, err := DHTAsk(context.Background(), a, DHTAddress{IP: dhtLoopback, Port: b.Port}, ping); err != ErrDHTTimeout {
		t.Error(err)
	}
	dhtAskOK(t, b, dhtAt(a), ping)
	wantEqual(t, "a request of one that was asked", inbound(), 1)
	ms.Add(DHTSolicited.Milliseconds())
	dhtAskOK(t, b, dhtAt(a), ping)
	wantEqual(t, "later again", inbound(), 2)
	ms.Store(dhtTestHour - 1)
	wantEqual(t, "within the hour", inbound(), 2)
	ms.Add(1)
	wantEqual(t, "only the last hour", inbound(), 1)
}

// dhtTestNode runs a node on 127.0.0.1 with the same port for TCP and UDP, which is also its
// published address.
func dhtTestNode(t *testing.T, seed byte, dht any) (*RunningNode, int) {
	t.Helper()
	port := dhtFreePort(t)
	at := []string{fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", port)}
	return findNode(t, seed, map[string]any{"listen": at, "announce": at, "connect": map[string]any{"lookup": false}, "adminRemote": true, "dht": dht},
		`right("echo"); right_prefix("admin.");`, RunOptions{DialLoopback: true, DHTTest: DHTTest{Tick: 50 * time.Millisecond}}), port
}

func dhtNodeLookup(t *testing.T, n *RunningNode, peer PeerID) string {
	t.Helper()
	rec, err := NodeDHTLookup(context.Background(), n, peer)
	if err != nil {
		t.Fatal(err)
	}
	return dhtRecordText(t, rec)
}

func TestDHTDiscovery(t *testing.T) {
	ctx := context.Background()
	a, portA := dhtTestNode(t, 1, map[string]any{"mode": "server"})
	client := map[string]any{"mode": "client", "bootstrap": []string{fmt.Sprintf("/ip4/127.0.0.1/udp/%d", portA)}}
	b, portB := dhtTestNode(t, 2, client)
	c, _ := dhtTestNode(t, 3, client)
	if b.DHTPort == portB {
		t.Error("a client takes any port")
	}
	defer func() { // seen once in thousands of runs: nothing was published within 20 s
		if t.Failed() {
			for _, n := range []*RunningNode{a, b, c} {
				t.Logf("port %d (wanted %d): %+v", n.DHTPort, n.DHTPortTaken, DHTRunStatusOf(ActiveDHT(n.dht)))
			}
		}
	}()
	dhtUntil(t, "B and C are published", func() bool {
		return dhtNodeLookup(t, a, b.PeerID) != "none" && dhtNodeLookup(t, a, c.PeerID) != "none"
	})
	at := fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", portB)
	if v, err := NodeCall(ctx, c, b.PeerID, "echo", []any{"hello"}, ConnectOptions{}); err != nil || v != "hello" {
		t.Errorf("a call only with the peer ID (DH15): %v %v", v, err)
	}
	wantEqual(t, "lookup", dhtNodeLookup(t, c, b.PeerID), at)
	wantEqual(t, "unknown", dhtNodeLookup(t, c, dhtTestID(t, 9).PeerID), "none")

	ask := func(n *RunningNode, peer PeerID, name string, args ...any) any {
		t.Helper()
		v, err := NodeCall(ctx, n, peer, name, append([]any{}, args...), ConnectOptions{})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return v
	}
	dht := ask(c, a.PeerID, "admin.status").(map[any]any)["dht"].(map[any]any)
	if n, _ := dht["inbound"].(uint64); n == 0 {
		t.Error("no request counted")
	}
	delete(dht, "inbound")
	wantEqual(t, "admin.status (DH19)", dht, map[any]any{"mode": "server", "state": "alone", "contacts": uint64(0), "verified": nil, "stored": uint64(3), "published": uint64(0), "weak-key": true})
	wantEqual(t, "admin.dht.lookup", dhtRecordText(t, ask(c, a.PeerID, "admin.dht.lookup", []byte(b.PeerID)).([]byte)), at)
	wantEqual(t, "admin.dht.lookup, unknown", ask(c, a.PeerID, "admin.dht.lookup", []byte(dhtTestID(t, 9).PeerID)), nil)
	if _, err := NodeCall(ctx, c, a.PeerID, "admin.dht.lookup", []any{[]byte{1}}, ConnectOptions{}); !dhtIsCode(err, 400) {
		t.Errorf("no peer ID: %v", err)
	}
	wantEqual(t, "node.dht.info of a server", ask(c, a.PeerID, DHTInfoName), []any{uint64(portA), true})
	wantEqual(t, "node.dht.info of a client", ask(c, b.PeerID, DHTInfoName), []any{uint64(b.DHTPort), false})
}

// A node that listens only with WebSocket on loopback has its DHT there too (ML13): only then it asks
// a contact there.
func TestDHTOnlyWebSocket(t *testing.T) {
	a, port := dhtTestNode(t, 1, map[string]any{"mode": "server"})
	b := findNode(t, 2, map[string]any{"listen": []string{"/ip4/127.0.0.1/tcp/0/ws"}, "announce": []string{"/ip4/127.0.0.1/tcp/1"}, "connect": map[string]any{"lookup": false},
		"dht": map[string]any{"mode": "client", "bootstrap": []string{fmt.Sprintf("/ip4/127.0.0.1/udp/%d", port)}}}, "", RunOptions{DHTTest: DHTTest{Tick: 50 * time.Millisecond}})
	dhtUntil(t, "B is published", func() bool { return dhtNodeLookup(t, a, b.PeerID) != "none" })
}

func dhtIsCode(err error, code uint64) bool {
	ce, ok := err.(*CallError)
	return ok && uint64(ce.Code) == code
}

func TestDHTConnectedServer(t *testing.T) {
	ctx := context.Background()
	a, portA := dhtTestNode(t, 1, map[string]any{"mode": "server"})
	b, _ := dhtTestNode(t, 2, map[string]any{"mode": "server"})
	c, portC := dhtTestNode(t, 3, true) // reachability unknown: client
	connect := func(n, to *RunningNode, port int) {
		if _, err := NodeConnect(ctx, n, to.PeerID, ConnectOptions{Addrs: [][]byte{mustMA(t, fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", port))}}); err != nil {
			t.Fatal(err)
		}
	}
	contacts := func(n *RunningNode) int { return DHTRunStatusOf(ActiveDHT(n.dht)).Contacts }
	connect(b, a, portA)
	dhtUntil(t, "both have each other (DH17)", func() bool { return contacts(a) == 1 && contacts(b) == 1 })
	connect(a, c, portC)
	dhtUntil(t, "C is in the DHT", func() bool { return dhtNodeLookup(t, b, c.PeerID) != "none" })

	// access and deletion: the contact in the table and in dht.cache (DH20)
	admin := func(name string) map[any]any {
		t.Helper()
		v, err := NodeCall(ctx, a, c.PeerID, name, []any{[]byte(a.PeerID)}, ConnectOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[any]any)
	}
	dhtUntil(t, "C knows A", func() bool { return len(admin("admin.privacy.export")["dht"].([]any)) == 1 })
	entry := admin("admin.privacy.export")["dht"].([]any)[0].(map[any]any)
	wantEqual(t, "address", entry["address"], fmt.Sprintf("127.0.0.1:%d", portA))
	wantEqual(t, "deleted", admin("admin.privacy.delete")["deleted"].(map[any]any)["dht"], uint64(1))
	cache := filepath.Join(filepath.Dir(c.Setup.Path), DHTCacheFile)
	CloseNode(c)
	if _, err := os.Stat(cache); err != nil {
		t.Error(err)
	}
}

func TestDHTOffNoMethods(t *testing.T) {
	ctx := context.Background()
	a, portA := dhtTestNode(t, 1, false)
	b, _ := dhtTestNode(t, 2, true)
	if _, err := NodeConnect(ctx, b, a.PeerID, ConnectOptions{Addrs: [][]byte{mustMA(t, fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", portA))}}); err != nil {
		t.Fatal(err)
	}
	v, err := NodeCall(ctx, b, a.PeerID, "admin.status", []any{}, ConnectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, there := v.(map[any]any)["dht"]; there || a.DHTPort != 0 {
		t.Errorf("status %v, port %d", v, a.DHTPort)
	}
	for name, args := range map[string][]any{DHTInfoName: {}, "admin.dht.lookup": {[]byte(b.PeerID)}} {
		if _, err := NodeCall(ctx, b, a.PeerID, name, args, ConnectOptions{}); !dhtIsCode(err, 404) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := NodeDHTLookup(ctx, a, b.PeerID); err == nil || !strings.Contains(err.Error(), `"dht"`) {
		t.Errorf("lookup: %v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(a.Setup.Path), DHTCacheFile)); !os.IsNotExist(err) {
		t.Errorf("dht.cache: %v", err)
	}
}

func TestDHTOwnAddrs(t *testing.T) {
	texts := func(list [][]byte) []string {
		var out []string
		for _, a := range list {
			s, _ := MultiaddrText(a)
			out = append(out, s)
		}
		return out
	}
	own := [][]byte{mustMA(t, "/ip4/203.0.113.5/tcp/4100"), mustMA(t, "/ip4/192.168.1.5/tcp/4100")}
	bound := []string{"192.168.1.5:4100", "10.0.0.7:4101", "127.0.0.1:4102", "203.0.113.9:4103", "[fe80::1]:4104"}
	var lan []netip.AddrPort
	for _, b := range bound {
		lan = append(lan, netip.MustParseAddrPort(b))
	}
	wantEqual(t, "private network", texts(dhtOwnAddrs(own, lan, []netip.AddrPort{netip.MustParseAddrPort("10.0.0.7:4100")})), []string{"/ip4/203.0.113.5/tcp/4100", "/ip4/192.168.1.5/tcp/4100", "/ip4/10.0.0.7/tcp/4101", "/ip4/10.0.0.7/udp/4100/quic-v1"})
	if got := dhtOwnAddrs(own, nil, nil); !slices.EqualFunc(got, own, bytes.Equal) {
		t.Errorf("public network: %v", texts(got))
	}
}

func TestDHTPathsAgainstAttackers(t *testing.T) {
	const now = uint64(dhtTestDay)*24*dhtTestHour + 12*dhtTestHour
	options := func(change func(*DHTServiceOptions)) func(*DHTServiceOptions) {
		return func(o *DHTServiceOptions) {
			o.Now = func() time.Time { return time.UnixMilli(int64(now)) }
			o.RequestsPerIP = 1_000_000
			if change != nil {
				change(o)
			}
		}
	}
	wanted := dhtTestID(t, 99)
	entry, err := CreateDHTEntry(wanted, dhtTestNet, [][]byte{dhtTestAddr(t, 99, 4100)}, 3600, now, dhtTestDay, dhtRandom(12))
	if err != nil {
		t.Fatal(err)
	}
	target := DHTTarget(entry.BlindKey)
	id := func(n byte) []byte { return DHTNodeID(dhtTestNet, dhtTestID(t, n).PeerID) }
	var sorted []byte
	for n := byte(1); n <= 40; n++ {
		sorted = append(sorted, n)
	}
	slices.SortFunc(sorted, func(a, b byte) int { return DHTCompareDistance(target, id(a), id(b)) })
	// the 12 nearest know and name only each other; the honest ones are farther away than all of them
	var evil []*DHTService
	for _, n := range sorted[:12] {
		evil = append(evil, dhtStart(t, n, options(nil)))
	}
	keeper, between := dhtStart(t, sorted[12], options(nil)), dhtStart(t, sorted[37], options(nil))
	one, two := dhtStart(t, sorted[38], options(nil)), dhtStart(t, sorted[39], options(nil))
	for _, s := range evil {
		for _, x := range evil {
			if x != s {
				DHTHint(s, dhtContactOf(x))
			}
		}
	}
	for _, s := range []*DHTService{one, two, keeper} {
		DHTHint(s, dhtContactOf(between))
	}
	dhtUntil(t, "they know each other", func() bool {
		return dhtCount(between) == 3 && !slices.ContainsFunc(evil, func(s *DHTService) bool { return dhtCount(s) != 11 })
	})
	if r := dhtAskOK(t, dhtStart(t, 50, options(dhtClient)), dhtAt(keeper), DHTQuery{Kind: DHTStoreCall, Entry: &entry}); r.Result != DHTStoreOK {
		t.Fatal(r.Result)
	}
	search := func(n byte, paths int) string {
		s := dhtStart(t, n, options(func(o *DHTServiceOptions) { dhtClient(o); o.Paths = paths }))
		start := []*DHTService{evil[11], one, two}
		if paths == 1 { // three attackers are nearer than the honest ones, who are therefore never asked
			start = append(start, evil[9:11]...)
		}
		for _, x := range start {
			DHTHint(s, dhtContactOf(x))
		}
		dhtUntil(t, "start contacts", func() bool { return dhtCount(s) == len(start) })
		return dhtRecordText(t, DHTLookup(context.Background(), s, wanted.PeerID, nil))
	}
	// one path is lost unless the honest ones happen to answer first
	alone := ""
	for n := byte(53); alone != "none" && n < 58; n++ {
		alone = search(n, 1)
	}
	wantEqual(t, "one path", alone, "none")
	if got := search(52, 3); got != dhtTestText(99, 4100) {
		t.Errorf("three paths: %s", got)
	}
}
