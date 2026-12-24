package alligator

// Counters per IP address do not stay until the restart (SPEC 14.3, PLANUNG PV19): what limits
// nothing any more goes, whoever is limited stays limited, and the timer ends with the listener.
// The same cases in js/src/counter-sweep.test.ts and in the modules of the Rust library.

import (
	"context"
	"crypto/rand"
	"maps"
	"net"
	"path/filepath"
	"slices"
	"testing"
	"testing/synctest"
	"time"
)

var (
	sweepOld = net.IPv4(192, 0, 2, 1).To4()
	sweepNew = net.IPv4(192, 0, 2, 2).To4()
)

// wantKeys checks the keys of a table of counters.
func wantKeys[V any](t *testing.T, what string, m map[string]V, want ...string) {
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
	dir := guestDir(t, 1, map[string]any{"invite": map[string]any{"groups": []string{"gaeste"}}}, "")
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
	wantKeys(t, "a share counts one minute", n.brake.shares, "", "relay:r2")
	now = now.Add(InviteWindow / 2)
	n.brake.shares["relay:r2"].running = 1
	sweepInviteBrake(n.brake, now)
	wantKeys(t, "failed attempts", n.brake.fails, "192.0.2.2", "relay:r2")
	wantKeys(t, "a running redemption keeps its share", n.brake.shares, "relay:r2")
	wrong("192.0.2.2", braked)
	wrong("192.0.2.1", refused)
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
	sweepNode(n)
	wantKeys(t, "own attempts", n.dialLimits.perIP, string(sweepOld))
	wantKeys(t, "checks of the DHT", n.checkLimits.perIP, string(sweepOld))
	wantKeys(t, "wrong codes", n.Setup.brake.fails)
}
