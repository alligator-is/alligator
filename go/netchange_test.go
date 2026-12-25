package alligator

// Network change (step 4f.7, PLANUNG VM14): the rules of the watch, and what a node does on a
// change with an injected list of interfaces.

import (
	"context"
	"errors"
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
