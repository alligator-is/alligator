package alligator

// Network change (step 4f.7, PLANUNG VM14): the rules of the watch, and what a node does on a
// change with an injected list of interfaces.

import (
	"context"
	"errors"
	"net"
	"net/url"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The watch: order does not count, a flap causes nothing, the hold-off doubles, lost
// connections count (VM14).
func TestNetWatchRules(t *testing.T) {
	const s = time.Second
	a := []string{"192.0.2.1", "2001:db8::1"}
	b := []string{"198.51.100.7"}
	w := NewNetWatch(a)
	now := time.UnixMilli(1_000_000)
	read := func(l []string, dt time.Duration) bool {
		now = now.Add(dt)
		return NetCheck(w, l, now)
	}
	expect := func(want bool, l []string, dt time.Duration, what string) {
		t.Helper()
		if got := read(l, dt); got != want {
			t.Fatalf("%s: %v", what, got)
		}
	}
	// another order of the same addresses is no change
	expect(false, []string{a[1], a[0]}, 30*s, "another order")
	// a flap: read once, back at the next read: nothing
	expect(false, b, 30*s, "flap, first read")
	expect(false, a, 30*s, "flap, back")
	expect(false, a, 30*s, "flap, still back")
	// a change counts once it is still there at the next read
	expect(false, b, 30*s, "first read of a change")
	expect(true, b, 30*s, "second read of a change")
	if w.Hold != NetHoldMin {
		t.Fatal("hold-off:", w.Hold)
	}
	expect(false, b, 30*s, "acted on once")
	// another change within the hold-off waits for it, then counts once; the hold-off doubles
	expect(false, a, 10*s, "first read")
	expect(false, a, 10*s, "within 60 s")
	expect(true, a, 40*s, "after the hold-off")
	if w.Hold != 2*NetHoldMin {
		t.Fatal("hold-off:", w.Hold)
	}
	// a list that changes every 2.5 min for 6 h: no chain, the hold-off grows to 30 min
	acts := 0
	for i := range 720 {
		l := b
		if i/5%2 == 1 {
			l = a
		}
		if read(l, 30*s) {
			acts++
		}
	}
	if w.Hold != NetHoldMax {
		t.Fatal("at most 30 min:", w.Hold)
	}
	if acts > 16 {
		t.Fatal(acts, "changes acted on in 6 h, of 144")
	}
	// quiet for the hold-off and 30 min more: back to 60 s
	other := a
	if SameAddrs(w.Last, a) {
		other = b
	}
	expect(false, w.Last, 2*NetHoldMax, "quiet")
	expect(false, other, 30*s, "first read after the quiet")
	expect(true, other, 30*s, "second read after the quiet")
	if w.Hold != NetHoldMin {
		t.Fatal("hold-off after the quiet:", w.Hold)
	}
	// lost connections: all of at least two within 5 s count at once, without a second read
	v := NewNetWatch(a)
	if NetLost(v, now, 0) {
		t.Fatal("one alone says nothing")
	}
	if NetLost(v, now.Add(6*s), 1) {
		t.Fatal("one of two")
	}
	if NetLost(v, now.Add(12*s), 0) {
		t.Fatal("6 s apart")
	}
	if !NetLost(v, now.Add(13*s), 0) {
		t.Fatal("two within 5 s, none open")
	}
	if !NetCheck(v, a, now.Add(13*s)) {
		t.Fatal("lost connections do not count")
	}
	// the real interfaces: without loopback, sorted, without duplicates
	if l, err := InterfaceAddrs(); err == nil && (slices.Contains(l, "127.0.0.1") || slices.Contains(l, "::1") || !slices.Equal(l, NormAddrs(l))) {
		t.Fatal("interfaces:", l)
	}
}

// A network change ends every waiting time, reports the peer idle and asks mDNS again (VM8,
// VM14, VM22).
func TestNetChangeEndsWaitingTimes(t *testing.T) {
	ctx := context.Background()
	var mu sync.Mutex
	var states []string
	var dials atomic.Int32
	notThere := errors.New("not there")
	mgr := newManager(PeerID(peerOf(1)), func(context.Context, PeerID, [][]byte, dialHow) (*RPCConn, error) {
		dials.Add(1)
		return nil, notThere
	}, managerOptions{onPeer: func(_ PeerID, s string) {
		mu.Lock()
		defer mu.Unlock()
		states = append(states, s)
	}})
	b := PeerID(peerOf(2))
	if _, err := managerConnect(ctx, mgr, b, ConnectOptions{}); !errors.Is(err, notThere) {
		t.Fatal("first:", err)
	}
	var be *BackoffError
	if _, err := managerConnect(ctx, mgr, b, ConnectOptions{}); !errors.As(err, &be) {
		t.Fatal("second:", err)
	}
	if dials.Load() != 1 {
		t.Fatal("waits without traffic:", dials.Load())
	}
	id, _ := NewIdentity(seedOf(1), ProfileClassic)
	lookup := NewLookup(id, NewAddressBook(0), nil, 0)
	_, seq0, _ := OwnRecord(lookup, nowMs())
	admin := NewAdmin(id.PeerID, ProfileClassic, 0, nil, time.Now())
	rechecks := 0
	quiet := &MDNSSearch{quiet: map[PeerID]time.Time{"b": time.Now()}}
	done := nodeNetChanged(netParts{mgr: mgr, lookup: lookup, admin: admin, now: time.Now, recheck: func() { rechecks++ }, mdnsQuiet: quiet})
	if !slices.Equal(done, []string{"record", "reach", "mdns"}) {
		t.Fatal("no kept peers, no punching, no pkarr, no relays:", done)
	}
	if _, seq, _ := OwnRecord(lookup, nowMs()); seq <= seq0 {
		t.Fatal("not a higher seq")
	}
	if rechecks != 1 {
		t.Fatal("rechecks:", rechecks)
	}
	quiet.mu.Lock()
	left := len(quiet.quiet)
	quiet.mu.Unlock()
	if left != 0 {
		t.Fatal("mDNS does not ask again at once")
	}
	mu.Lock()
	last := states[len(states)-1]
	mu.Unlock()
	if last != PeerIdle {
		t.Fatal("still reported in backoff:", last)
	}
	if _, err := managerConnect(ctx, mgr, b, ConnectOptions{}); !errors.Is(err, notThere) {
		t.Fatal("third:", err)
	}
	if dials.Load() != 2 {
		t.Fatal("not dialed again at once:", dials.Load())
	}
	managerClose(mgr, CloseNodeWait)
}

// netTest is an injected list of interfaces and what OnNetChange reported.
type netTest struct {
	mu      sync.Mutex
	ifs     []string
	changes [][]string
}

// netOpts: o with the interfaces of x, read every 20 ms, and the changes into x.
func netOpts(x *netTest, o RunOptions) RunOptions {
	o.Interfaces = func() []string {
		x.mu.Lock()
		defer x.mu.Unlock()
		return slices.Clone(x.ifs)
	}
	o.NetTick = 20 * time.Millisecond
	o.OnNetChange = func(parts []string) {
		x.mu.Lock()
		defer x.mu.Unlock()
		x.changes = append(x.changes, parts)
	}
	return o
}

func setIfs(x *netTest, ifs ...string) {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.ifs = ifs
}

func netChanges(x *netTest) [][]string {
	x.mu.Lock()
	defer x.mu.Unlock()
	return slices.Clone(x.changes)
}

// A network change: a new record with a higher seq, the reachability, kept peers anew next
// to the open connection; without one nothing (VM14).
func TestNetChangeRenewsRecordAndKeptPeers(t *testing.T) {
	ctx := context.Background()
	b := findNode(t, 2, nil, `right("echo");`, RunOptions{})
	x := &netTest{ifs: []string{"192.0.2.1", "2001:db8::1"}}
	a := findNode(t, 3, map[string]any{"connect": map[string]any{"keep": []string{ticketOf(t, b)}}}, `right("echo");`, netOpts(x, RunOptions{}))
	until(t, "A keeps B", func() bool { return liveConn(a, b.PeerID) != nil && liveConn(b, a.PeerID) != nil })
	before, beforeB := liveConn(a, b.PeerID), liveConn(b, a.PeerID)
	seqOf := func() uint64 {
		t.Helper()
		recs, err := LookupPeer(ctx, liveConn(b, a.PeerID), a.PeerID)
		if err != nil || len(recs) == 0 {
			t.Fatal("$lookup:", recs, err)
		}
		r, err := ParseAddressRecord(recs[0])
		if err != nil {
			t.Fatal(err)
		}
		return r.Seq
	}
	seq0 := seqOf()
	// the same addresses in another order: no change, no new connection, no new record
	setIfs(x, "2001:db8::1", "192.0.2.1")
	time.Sleep(300 * time.Millisecond)
	if cs := netChanges(x); len(cs) != 0 {
		t.Fatal("a change:", cs)
	}
	if liveConn(a, b.PeerID) != before {
		t.Fatal("a new connection")
	}
	if seqOf() != seq0 {
		t.Fatal("a new record")
	}
	// a change: once, with only the parts that are on (no pkarr, mDNS, relays)
	setIfs(x, "192.0.2.9")
	until(t, "A acts on the change", func() bool { return len(netChanges(x)) == 1 })
	if got := netChanges(x)[0]; !slices.Equal(got, []string{"record", "reach", "keep", "punch"}) {
		t.Fatal("parts:", got)
	}
	until(t, "a new connection to B replaces the old one (5.2)", func() bool {
		c := liveConn(a, b.PeerID)
		return c != nil && c != before
	})
	until(t, "B uses it too", func() bool {
		c := liveConn(b, a.PeerID)
		return c != nil && c != beforeB
	})
	if seqOf() <= seq0 {
		t.Fatal("not a higher seq")
	}
	if v, err := InvokeName(ctx, liveConn(a, b.PeerID), "echo", []any{"new"}); err != nil || v != "new" {
		t.Fatal("echo:", v, err)
	}
	// within the hold-off no second one
	setIfs(x, "192.0.2.10")
	time.Sleep(300 * time.Millisecond)
	if cs := netChanges(x); len(cs) != 1 {
		t.Fatal("changes:", cs)
	}
}

// Connections over TCP from an address the machine no longer has end at once, also within the hold-off,
// and count neither as lost ones nor against the kept peer, which is there again without waiting (NW2).
func TestNetChangeClosesConnsFromGoneAddress(t *testing.T) {
	var ahead atomic.Int64
	gone := atomic.Bool{}
	b := findNode(t, 45, nil, `right("echo");`, RunOptions{})
	// C only over WebSocket, which knows its own address too
	c := findNode(t, 46, map[string]any{"listen": []string{"/ip4/127.0.0.1/tcp/0/ws"}}, `right("echo");`, RunOptions{})
	wsURL, err := url.Parse(c.WebSockets[0])
	if err != nil {
		t.Fatal(err)
	}
	wsTicket, err := TicketText(Ticket{PeerID: c.PeerID, Addrs: [][]byte{mustMA(t, "/ip4/127.0.0.1/tcp/"+wsURL.Port()+"/ws")}})
	if err != nil {
		t.Fatal(err)
	}
	x := &netTest{ifs: []string{"192.0.2.1"}}
	o := netOpts(x, RunOptions{Now: func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }})
	o.OwnAddr = func(ip net.IP, _ string) bool { return !gone.Load() || !ip.IsLoopback() }
	a := findNode(t, 47, map[string]any{"connect": map[string]any{"keep": []string{ticketOf(t, b), wsTicket}}}, `right("echo");`, o)
	both := func(not ...*RPCConn) func() bool {
		return func() bool {
			for _, p := range []*RunningNode{b, c} {
				if l := liveConn(a, p.PeerID); l == nil || slices.Contains(not, l) {
					return false
				}
			}
			return true
		}
	}
	until(t, "A keeps B and C", both())
	b1, c1 := liveConn(a, b.PeerID), liveConn(a, c.PeerID)
	// the address is there: a change closes nothing by itself
	if !OwnAddr(net.IPv4(127, 0, 0, 1), "") || OwnAddr(net.IPv4(192, 0, 2, 123), "") {
		t.Fatal("OwnAddr: loopback is there, 192.0.2.123 is not")
	}
	gone.Store(true)
	setIfs(x, "192.0.2.2")
	until(t, "A acts on the change", func() bool { return len(netChanges(x)) == 1 })
	if !Closed(b1) || !Closed(c1) {
		t.Fatal("connections from the address that is gone are still open")
	}
	start := time.Now()
	until(t, "B and C are there again", both(b1, c1))
	if d := time.Since(start); d > 700*time.Millisecond {
		t.Fatal("waited like after a loss:", d)
	}
	// within the hold-off: closed too, without a second change
	b2, c2 := liveConn(a, b.PeerID), liveConn(a, c.PeerID)
	setIfs(x, "192.0.2.3")
	until(t, "closed within the hold-off", func() bool { return Closed(b2) && Closed(c2) })
	gone.Store(false)
	setIfs(x, "192.0.2.2")
	until(t, "B and C are there once more", both(b2, c2))
	// both closed within 5 s, but not lost: after the hold-off no change on their account
	ahead.Store(int64(3 * time.Minute))
	time.Sleep(200 * time.Millisecond)
	if n := len(netChanges(x)); n != 1 {
		t.Fatal("changes:", n)
	}
}

// A connection from before the watch starts, e.g. to a relay, belongs to it too (NW6).
func TestNetChangeKnowsConnsFromBeforeTheWatch(t *testing.T) {
	r := findNode(t, 50, map[string]any{"relay": map[string]any{"serve": true}}, `right("echo");`, RunOptions{})
	relay := "/ip4/127.0.0.1/tcp/" + strconv.Itoa(portOfNode(r)) + "/alg-relay/" + r.Peer
	x := &netTest{ifs: []string{"192.0.2.1"}}
	o := netOpts(x, RunOptions{})
	list, me := o.Interfaces, PeerID(peerOf(51))
	var first sync.Once
	o.Interfaces = func() []string { // the start of the watch waits until the relay is connected
		first.Do(func() {
			for end := time.Now().Add(8 * time.Second); liveConn(r, me) == nil && time.Now().Before(end); {
				time.Sleep(5 * time.Millisecond)
			}
			time.Sleep(200 * time.Millisecond) // the relay knows the connection a moment before A does
		})
		return list()
	}
	gone := atomic.Bool{}
	o.OwnAddr = func(net.IP, string) bool { return !gone.Load() }
	a := findNode(t, 51, map[string]any{"relay": map[string]any{"use": []string{relay}}}, `right("echo"); right("node.relay.reserve");`, o)
	before := liveConn(a, r.PeerID)
	if before == nil {
		t.Fatal("no connection to the relay before the watch")
	}
	gone.Store(true)
	setIfs(x, "192.0.2.2")
	until(t, "the connection to the relay ends", func() bool { return Closed(before) })
}

// The other side refuses a new connection as a duplicate, because it still counts on the one that is gone
// here: the kept peer waits until that one is given up (5.2) instead of trying every second (NW5).
func TestKeptPeerWaitsUntilTheOldConnIsGivenUp(t *testing.T) {
	b := findNode(t, 48, nil, `right("echo");`, RunOptions{})
	a := findNode(t, 49, map[string]any{"connect": map[string]any{"keep": []string{ticketOf(t, b)}}}, `right("echo");`, RunOptions{})
	p := a.mgr.pool
	p.mu.Lock()
	p.ReplaceAfter = 2 * time.Second
	p.mu.Unlock()
	until(t, "A keeps B", func() bool { return liveConn(a, b.PeerID) != nil && liveConn(b, a.PeerID) != nil })
	first, firstB := liveConn(a, b.PeerID), liveConn(b, a.PeerID)
	CloseRPC(first)
	other := func(not ...*RPCConn) *RPCConn {
		if c := liveConn(b, a.PeerID); c != nil && !slices.Contains(not, c) && MayInitiate(c.SC) {
			return c
		}
		return nil
	}
	until(t, "A connects again", func() bool { return other(firstB) != nil })
	second := other(firstB)
	GoawayRPC(second, GoawayDuplicate, 0, 0)
	until(t, "A connects once more", func() bool { return other(firstB, second) != nil })
	if d := time.Since(first.opened); d < 2900*time.Millisecond || d > 4500*time.Millisecond {
		t.Fatal("not 3 s after the setup of the old one:", d)
	}
}

// A wake of the relay loops counts also when it comes while a loop is busy (NW4).
func TestRelaySleepSeesAnEarlierWake(t *testing.T) {
	w := newRelayWake()
	seen, _ := relayWoken(w)
	wakeRelays(w)
	start := time.Now()
	if !relaySleep(context.Background(), w, seen, 5*time.Second) || time.Since(start) > time.Second {
		t.Fatal("slept through the wake")
	}
}

// After a network change the node tries hole punching again at once, despite the waiting
// time (VM7, VM14).
func TestNetChangePunchesAgain(t *testing.T) {
	ctx := context.Background()
	r := findNode(t, 40, map[string]any{"relay": map[string]any{"serve": true}}, `right("echo");`, RunOptions{})
	relayText := "/ip4/127.0.0.1/tcp/" + strconv.Itoa(portOfNode(r)) + "/alg-relay/" + r.Peer
	relayAddr := mustMA(t, relayText)
	b := findNode(t, 41, map[string]any{"relay": map[string]any{"use": []string{relayText}}}, `right("echo"); right("node.relay.reserve"); right("node.relay.accept");`, RunOptions{})
	// a node with A's peer ID uses up B's node.nat.punch for A (3 per minute, 12.4) ...
	c := findNode(t, 42, map[string]any{"connect": map[string]any{"punch": false}}, `right("echo"); right("node.relay.connect");`, RunOptions{})
	viaRelay := dialOverRelay(t, c, b, relayAddr)
	for range 3 {
		if _, err := InvokeName(ctx, viaRelay, "node.nat.punch", []any{[]any{mustMA(t, "/ip4/127.0.0.1/tcp/9")}}); err != nil {
			t.Fatal("node.nat.punch:", err)
		}
	}
	CloseRPC(viaRelay)
	CloseNode(c)
	// ... so the hole punching of A fails and waits 30 min
	x := &netTest{ifs: []string{"192.0.2.1"}}
	onA, statesA := recordStates(b.PeerID)
	a := findNode(t, 42, nil, `right("echo"); right("node.relay.connect");`, netOpts(x, RunOptions{OnPeer: onA}))
	if _, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{Addrs: [][]byte{relayAddr}}); err != nil {
		t.Fatal(err)
	}
	punched := func() int {
		n := 0
		for _, s := range statesA() {
			if s == PeerPunching {
				n++
			}
		}
		return n
	}
	until(t, "the first hole punching ends", func() bool {
		s := statesA()
		return punched() == 1 && len(s) > 0 && s[len(s)-1] == PeerRelayed
	})
	time.Sleep(300 * time.Millisecond)
	if n := punched(); n != 1 {
		t.Fatal("does not wait, also with the relayed connection open:", statesA())
	}
	// a network change: at once a new attempt
	setIfs(x, "192.0.2.2")
	until(t, "A acts on the change", func() bool { return len(netChanges(x)) == 1 })
	if got := netChanges(x)[0]; !slices.Contains(got, "punch") {
		t.Fatal("parts:", got)
	}
	until(t, "a second hole punching", func() bool { return punched() == 2 })
}
