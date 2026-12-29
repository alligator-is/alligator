package alligator

// Counters per IP address do not stay until the restart (SPEC 13.3, PLANUNG PV19, PV24): what limits
// nothing any more goes, whoever is limited stays limited, and the timer ends with the listener.
// The same cases in js/src/counter-sweep.test.ts and in the modules of the Rust library.

import (
	"context"
	"crypto/rand"
	"maps"
	"net"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

var (
	sweepOld = net.IPv4(192, 0, 2, 1).To4()
	sweepNew = net.IPv4(192, 0, 2, 2).To4()
)

// wantKeys checks the keys of a table of counters.
func wantKeys[K ~string, V any](t *testing.T, what string, m map[K]V, want ...K) {
	t.Helper()
	slices.Sort(want)
	if got := slices.Sorted(maps.Keys(m)); !slices.Equal(got, want) {
		t.Fatalf("%s: %q, want %q", what, got, want)
	}
}

func TestSweepGate(t *testing.T) {
	l := DefaultLimits()
	l.HandshakeRate, l.KeyFetchesPerIP = 1, 1
	g := NewGate(l)
	now := time.Unix(1000, 0)
	g.now = func() time.Time { return now }
	admit := func(ip net.IP) bool {
		_, ok := AdmitConn(g, &net.TCPAddr{IP: ip})
		return ok
	}
	fetch := func(ip net.IP) bool { return AdmitKeyFetch(g, &Admission{ip: string(ip)}) }
	first := admit(sweepOld)
	now = now.Add(500 * time.Millisecond)
	if !first || !admit(sweepNew) {
		t.Fatal("rate too early")
	}
	now = now.Add(500 * time.Millisecond)
	SweepGate(g)
	wantKeys(t, "rate", g.rate, string(sweepNew))
	if admit(sweepNew) || !admit(sweepOld) {
		t.Fatal("the sweep changed the rate per IP")
	}

	first = fetch(sweepOld)
	now = now.Add(30 * time.Second)
	if !first || !fetch(sweepNew) {
		t.Fatal("fetches too early")
	}
	now = now.Add(30 * time.Second)
	SweepGate(g)
	wantKeys(t, "fetches", g.keyFetches, string(sweepNew))
	if fetch(sweepNew) {
		t.Fatal("the sweep lifted the limit of fetches")
	}
	now = now.Add(30 * time.Second)
	SweepGate(g)
	if len(g.rate) != 0 || len(g.keyFetches) != 0 {
		t.Fatal("counters stay:", len(g.rate), len(g.keyFetches))
	}
	if g.perIP[string(sweepOld)] != 2 {
		t.Fatal("open connections no longer count")
	}
}

func TestSweepDialLimits(t *testing.T) {
	now := time.Unix(1000, 0)
	d := NewDialLimits(8, 1, func() time.Time { return now })
	old, recent := mustMA(t, "/ip4/192.0.2.1/tcp/1"), mustMA(t, "/ip4/192.0.2.2/tcp/1")
	first := TakeDialIP(d, old)
	now = now.Add(30 * time.Second)
	if !first || !TakeDialIP(d, recent) {
		t.Fatal("limited too early")
	}
	now = now.Add(30 * time.Second)
	SweepDialLimits(d)
	wantKeys(t, "attempts", d.perIP, string(sweepNew))
	if TakeDialIP(d, recent) || !TakeDialIP(d, old) {
		t.Fatal("the sweep changed the limit per target IP")
	}
}

func TestSweepInviteBrake(t *testing.T) {
	dir := guestDir(t, 1, map[string]any{"invite": map[string]any{"groups": []string{"visitors"}}}, "")
	loaded, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	hook := NewInviteHook(n, func() time.Time { return now })
	wrong := func(from, want string) {
		t.Helper()
		code := make([]byte, InviteCodeLen)
		rand.Read(code)
		_, _, err := hook(context.Background(), InviteQuery{Peer: PeerID(peerOf(3)), From: from, Args: []any{code}})
		if got := errText(err); got != want {
			t.Fatalf("%s: %s", from, got)
		}
	}
	refused, braked := "403 "+InviteRefused, "429 "+InviteTooMany
	wrong("192.0.2.1", refused)
	wrong("relay:r1", refused)
	now = now.Add(InviteWindow / 2)
	for range InviteFailures {
		wrong("192.0.2.2", refused)
	}
	wrong("relay:r2", refused)
	sweepInviteBrake(n.brake, now)
	wantKeys(t, "the window still runs", n.brake.fails, "192.0.2.1", "192.0.2.2", "relay:r1", "relay:r2")
	wantKeys(t, "a wrong code uses up no share", n.brake.shares)
	for k, ago := range map[string]time.Duration{"": 0, "relay:r1": time.Minute, "relay:r2": 59 * time.Second} {
		n.brake.shares[k] = &inviteShare{minute: now.Add(-ago), count: 1}
	}
	sweepInviteBrake(n.brake, now)
	wantKeys(t, "a share counts one minute", n.brake.shares, "", "relay:r2")
	now = now.Add(InviteWindow / 2)
	n.brake.shares["relay:r2"].running = 1
	sweepInviteBrake(n.brake, now)
	wantKeys(t, "failed attempts", n.brake.fails, "192.0.2.2", "relay:r2")
	wantKeys(t, "a running redemption keeps its share", n.brake.shares, "relay:r2")
	wrong("192.0.2.2", braked)
	wrong("192.0.2.1", refused)
}

func TestSweepGuests(t *testing.T) {
	l := DefaultGuestLimits
	l.PerMinute = 1
	b := newGuestBook(l)
	at := func(s int64) time.Time { return time.Unix(1000+s, 0) }
	if !b.attempt("old", at(0)) || !b.attempt("new", at(30)) || b.enter("new", "target") == nil {
		t.Fatal("limited too early")
	}
	sweepGuests(b, at(59))
	wantKeys(t, "the minute still runs", b.tries, "old", "new")
	if b.attempt("old", at(59)) {
		t.Fatal("the sweep lifted the limit")
	}
	sweepGuests(b, at(60))
	wantKeys(t, "attempts", b.tries)
	if b.total != 1 || len(b.open) != 3 { // source, target and both
		t.Fatal("open connections no longer count")
	}
	if !b.attempt("old", at(60)) {
		t.Fatal("limited after the minute")
	}
}

func TestSweepDHTGuard(t *testing.T) {
	l := DefaultDHTGuardLimits()
	l.RequestsPerIP, l.StoresPerIP = 1, 1
	g := NewDHTGuard(l)
	ask := func(nonce string, clock int64, want DHTVerdict) {
		t.Helper()
		if got := DHTAdmit(g, "old", "old", nonce, 1000, 1000, clock); got != want {
			t.Fatalf("at %d: %s", clock, got)
		}
	}
	ask("a", 100_000, DHTOk)
	first := DHTAdmitStore(g, "old", 100_000)
	DHTGuardSweep(g, 100_999)
	wantKeys(t, "the second still runs", g.requests.counts, "old")
	ask("b", 100_999, DHTRate)
	DHTGuardSweep(g, 101_000)
	wantKeys(t, "requests", g.requests.counts)
	wantKeys(t, "the minute still runs", g.stores.counts, "old")
	if !first || DHTAdmitStore(g, "old", 159_999) {
		t.Fatal("the sweep changed the limit of store")
	}
	DHTGuardSweep(g, 160_000)
	wantKeys(t, "store", g.stores.counts)
}

// The service of the DHT sweeps with its own timer (DHTSweep).
func TestDHTSweepsItsGuard(t *testing.T) {
	var clock atomic.Int64
	clock.Store(100_000)
	s := dhtStart(t, 1, func(o *DHTServiceOptions) { o.Clock = clock.Load })
	count := func() int {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.guard.stores.counts)
	}
	s.mu.Lock()
	DHTAdmitStore(s.guard, "old", clock.Load())
	s.mu.Unlock()
	dhtSweep(s)
	if count() != 1 {
		t.Fatal("swept within the minute")
	}
	clock.Add(60_000)
	dhtSweep(s)
	if count() != 0 {
		t.Fatal("not swept after the minute")
	}
}

func TestSweepDialbacks(t *testing.T) {
	at := func(s int64) time.Time { return time.Unix(1000+s, 0) }
	d := newDialbacks()
	d.running = 1
	d.last["old"] = []dialed{{"192.0.2.1:1", at(0)}}
	d.last["both"] = []dialed{{"192.0.2.1:1", at(0)}, {"192.0.2.1:2", at(30)}}
	sweepDialbacks(d, at(59))
	wantKeys(t, "the minute still runs", d.last, "old", "both")
	sweepDialbacks(d, at(60))
	wantKeys(t, "dialbacks", d.last, "both")
	if want := []dialed{{"192.0.2.1:2", at(30)}}; !slices.Equal(d.last["both"], want) || d.running != 1 {
		t.Fatal(d.last, d.running)
	}
}

func TestSweepPunch(t *testing.T) {
	at := func(s int64) time.Time { return time.Unix(1000+s, 0) }
	p := newPunchCtx()
	p.calls["old"] = []time.Time{at(0)}
	p.calls["both"] = []time.Time{at(0), at(30)}
	p.pending["old"] = punchPending{at: at(60).Add(-PunchSyncWindow)}
	p.pending["new"] = punchPending{at: at(61).Add(-PunchSyncWindow)}
	sweepPunch(p, at(60))
	wantKeys(t, "calls", p.calls, "both")
	if !slices.Equal(p.calls["both"], []time.Time{at(30)}) {
		t.Fatal(p.calls)
	}
	wantKeys(t, "candidates", p.pending, "new")
}

// idleListener is a listener nobody connects to.
type idleListener struct{ closed chan struct{} }

func (l idleListener) Accept() (net.Conn, error) { <-l.closed; return nil, net.ErrClosed }
func (l idleListener) Close() error              { close(l.closed); return nil }
func (l idleListener) Addr() net.Addr            { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }

func TestListenerSweeps(t *testing.T) {
	svc, err := NewService(nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, serve := range map[string]serveFunc{
		"TCP": ServeListener,
		"WebSocket": func(ctx context.Context, ln net.Listener, svc *Service, cfg NodeConfig) error {
			return ServeWS(ctx, ln, svc, cfg, WSServeOptions{})
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				g := NewGate(DefaultLimits())
				count := func() int {
					g.mu.Lock()
					defer g.mu.Unlock()
					return len(g.rate)
				}
				ctx, cancel := context.WithCancel(t.Context())
				go serve(ctx, idleListener{make(chan struct{})}, svc, NodeConfig{Gate: g})
				synctest.Wait()
				AdmitConn(g, &net.TCPAddr{IP: sweepOld})
				time.Sleep(CounterSweep - time.Second)
				if count() != 1 {
					t.Fatal("swept before a minute")
				}
				time.Sleep(2 * time.Second)
				if count() != 0 {
					t.Fatal("not swept after a minute")
				}
				cancel()
				synctest.Wait()
				AdmitConn(g, &net.TCPAddr{IP: sweepOld})
				time.Sleep(2 * CounterSweep)
				if count() != 1 {
					t.Fatal("the timer goes on after the listener")
				}
			})
		})
	}
}

func TestSweepNode(t *testing.T) {
	n := findNode(t, 1, nil, "", RunOptions{})
	at := mustMA(t, "/ip4/192.0.2.1/tcp/1")
	past := time.Now().Add(-time.Hour)
	for _, d := range []*DialLimits{n.dialLimits, n.checkLimits} {
		TakeDialIP(d, at)
		d.perIP[string(sweepNew)] = []time.Time{past}
	}
	n.Setup.brake.fails["192.0.2.2"] = &inviteFails{start: past, n: 1}
	n.guests.attempt("old", past)
	n.dialbacks.last["old"] = []dialed{{"192.0.2.2:1", past}}
	n.dialbacks.last["new"] = []dialed{{"192.0.2.1:1", time.Now()}}
	n.punch.calls["old"] = []time.Time{past}
	n.punch.calls["new"] = []time.Time{time.Now()}
	sweepNode(n)
	wantKeys(t, "guests", n.guests.tries)
	wantKeys(t, "dialbacks", n.dialbacks.last, "new")
	wantKeys(t, "calls of node.nat.punch", n.punch.calls, "new")
	wantKeys(t, "own attempts", n.dialLimits.perIP, string(sweepOld))
	wantKeys(t, "checks of the DHT", n.checkLimits.perIP, string(sweepOld))
	wantKeys(t, "wrong codes", n.Setup.brake.fails)
}
