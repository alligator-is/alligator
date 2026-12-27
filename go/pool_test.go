package alligator

import (
	"bytes"
	"context"
	"errors"
	"net"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// poolNode is a node with service, listener and pool; who answers with its name,
// slow waits for release.
type poolNode struct {
	name    string
	seed    []byte
	id      PeerID
	addr    string
	svc     *Service
	pool    *Pool
	dials   atomic.Int64
	slow    atomic.Int64 // calls of `slow` that have arrived
	release chan struct{}
}

func startPoolNode(t *testing.T, name string, seedByte byte) *poolNode {
	t.Helper()
	n := &poolNode{name: name, seed: bytes.Repeat([]byte{seedByte}, 32), release: make(chan struct{})}
	id, err := NewIdentity(n.seed, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	n.id = id.PeerID
	n.svc, err = NewService([]ServiceMethod{
		{Name: "who", ID: 8, Handler: func(context.Context, Request) (any, error) { return n.name, nil }},
		{Name: "slow", ID: 9, Handler: func(ctx context.Context, _ Request) (any, error) {
			n.slow.Add(1)
			select {
			case <-n.release:
				return "done", nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	n.pool = NewPool(n.id, nil, 50*time.Millisecond)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	n.addr = ln.Addr().String()
	ctx, cancel := context.WithCancel(context.Background())
	go ServeListener(ctx, ln, n.svc, NodeConfig{
		Accept: AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: n.seed}},
		OnConn: func(c *RPCConn) { PoolAdd(n.pool, c) },
		RPC:    RPCConfig{PingTimeout: time.Second},
	})
	t.Cleanup(func() {
		PoolClose(n.pool)
		cancel()
	})
	return n
}

// canDial sets the dial function from from to to.
func canDial(from, to *poolNode) {
	from.pool.Dial = func(ctx context.Context, peer PeerID) (*RPCConn, error) {
		from.dials.Add(1)
		cfg := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: from.seed, Remote: peer}
		sc, err := DialHello(ctx, "tcp", to.addr, cfg, Hello{ManifestHash: from.svc.ManifestHash})
		if err != nil {
			return nil, err
		}
		return ServeRPC(sc, from.svc, RPCConfig{}), nil
	}
}

// twoPoolNodes: a has the smaller peer ID.
func twoPoolNodes(t *testing.T) (*poolNode, *poolNode) {
	x, y := startPoolNode(t, "x", 1), startPoolNode(t, "y", 2)
	a, b := x, y
	if y.id < x.id {
		a, b = y, x
	}
	canDial(a, b)
	canDial(b, a)
	return a, b
}

func TestPoolSimultaneousDial(t *testing.T) {
	a, b := twoPoolNodes(t)
	ctx := context.Background()
	errs := make(chan error, 2)
	go func() { _, err := PoolGet(ctx, a.pool, b.id); errs <- err }()
	go func() { _, err := PoolGet(ctx, b.pool, a.id); errs <- err }()
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	if a.dials.Load() != 1 || b.dials.Load() != 1 {
		t.Fatalf("dialed: %d %d", a.dials.Load(), b.dials.Load())
	}
	waitFor(t, "one connection each", func() bool {
		in := PoolPeek(b.pool, a.id)
		return len(PoolConns(a.pool, b.id)) == 1 && len(PoolConns(b.pool, a.id)) == 1 && in != nil && !in.SC.Initiator
	})
	keepA, keepB := PoolConns(a.pool, b.id)[0], PoolConns(b.pool, a.id)[0]
	if !keepA.SC.Initiator || keepB.SC.Initiator {
		t.Fatal("preferred must be the one dialed by a (smaller peer ID)")
	}
	if r, err := Call(ctx, keepA, "who"); err != nil || r != b.name {
		t.Fatalf("a → b: %v %v", r, err)
	}
	if r, err := Call(ctx, keepB, "who"); err != nil || r != a.name {
		t.Fatalf("b → a: %v %v", r, err)
	}
	if c, _ := PoolGet(ctx, a.pool, b.id); c != keepA || a.dials.Load() != 1 {
		t.Fatal("no new dial expected")
	}
}

func TestPoolDrainKeepsOpenCall(t *testing.T) {
	a, b := twoPoolNodes(t)
	ctx := context.Background()
	// b dials first; this connection is not the preferred one (b has the larger ID).
	old, err := PoolGet(ctx, b.pool, a.id)
	if err != nil || !old.SC.Initiator {
		t.Fatal(err)
	}
	pending := make(chan any, 1)
	go func() { r, _ := Call(ctx, old, "slow"); pending <- r }()
	waitFor(t, "the call at a", func() bool { return a.slow.Load() == 1 })
	// a dials itself (e.g. because it did not know the old one yet): the preferred one.
	keep, err := a.pool.Dial(ctx, b.id)
	if err != nil {
		t.Fatal(err)
	}
	PoolAdd(a.pool, keep)
	waitFor(t, "old one draining", func() bool { return Draining(old) })
	time.Sleep(120 * time.Millisecond) // longer than DrainGrace, but a call is open
	if Closed(old) {
		t.Fatal("old connection closed despite open call")
	}
	close(a.release)
	if r := <-pending; r != "done" {
		t.Fatalf("open call: %v", r)
	}
	waitFor(t, "old one closed", func() bool { return Closed(old) })
	if c, err := PoolGet(ctx, b.pool, a.id); err != nil || c.SC.Initiator {
		t.Fatalf("b now uses the one dialed by a: %v", err)
	}
}

func TestPoolDialOnce(t *testing.T) {
	a, b := twoPoolNodes(t)
	ctx := context.Background()
	got := make(chan *RPCConn, 10)
	for range 10 {
		go func() {
			c, err := PoolGet(ctx, a.pool, b.id)
			if err != nil {
				t.Error(err)
			}
			got <- c
		}()
	}
	first := <-got
	for range 9 {
		if c := <-got; c != first {
			t.Fatal("different connections")
		}
	}
	if a.dials.Load() != 1 {
		t.Fatalf("dialed %d times", a.dials.Load())
	}
	CloseRPC(first)
	waitFor(t, "out of the pool", func() bool { return len(PoolConns(a.pool, b.id)) == 0 })
	if r, err := Call(ctx, mustPoolGet(t, a.pool, b.id), "who"); err != nil || r != b.name {
		t.Fatalf("new: %v %v", r, err)
	}
	if a.dials.Load() != 2 {
		t.Fatalf("dialed %d times", a.dials.Load())
	}
	// An error while dialing reaches all waiters.
	a.pool.Dial = func(context.Context, PeerID) (*RPCConn, error) { return nil, errors.New("gone") }
	last := mustPoolGet(t, a.pool, b.id) // before b closes it
	PoolClose(b.pool)
	CloseRPC(last)
	waitFor(t, "out of the pool", func() bool { return len(PoolConns(a.pool, b.id)) == 0 })
	if _, err := PoolGet(ctx, a.pool, b.id); err == nil || err.Error() != "gone" {
		t.Fatalf("error while dialing: %v", err)
	}
}

// rawDial: a connection from from to to that nobody has added to a pool yet; a race may still
// drop it.
func rawDial(t *testing.T, from, to *poolNode, features uint64) *RPCConn {
	t.Helper()
	cfg := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: from.seed, Remote: to.id}
	sc, err := DialHello(context.Background(), "tcp", to.addr, cfg, Hello{Features: features, ManifestHash: from.svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, from.svc, RPCConfig{})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func mustCall(t *testing.T, c *RPCConn, want string) {
	t.Helper()
	if r, err := Call(context.Background(), c, "who"); err != nil || r != want {
		t.Fatalf("who: %v %v", r, err)
	}
}

// Two dialed at once: the acceptor waits which one the initiator keeps (SPEC 5.2, PLANUNG 4f.8).
func TestPoolRaceWaitsForInitiator(t *testing.T) {
	a, b := twoPoolNodes(t)
	first := rawDial(t, a, b, 0)
	second := rawDial(t, a, b, 0)
	time.Sleep(120 * time.Millisecond) // longer than DrainGrace
	if n := len(PoolConns(b.pool, a.id)); n != 0 {
		t.Fatal("neither counts yet:", n)
	}
	// a keeps the older one and closes the other without a word
	PoolAdd(a.pool, first)
	CloseRPC(second)
	waitFor(t, "b sees it", func() bool { return len(PoolConns(b.pool, a.id)) == 1 })
	mustCall(t, mustPoolGet(t, b.pool, a.id), a.name) // b may send too, without a call of a
	if len(PoolConns(b.pool, a.id)) != 1 || Draining(first) || Closed(first) || b.dials.Load() != 0 {
		t.Fatal("the one kept by a must stay")
	}
}

// A new accepted connection replaces the old one only with its first message (SPEC 5.2).
func TestPoolNewOneCountsWithFirstMessage(t *testing.T) {
	a, b := twoPoolNodes(t)
	old := mustPoolGet(t, a.pool, b.id)
	waitFor(t, "b counts it", func() bool { return PoolPeek(b.pool, a.id) != nil })
	inOld := PoolPeek(b.pool, a.id)
	fresh := rawDial(t, a, b, 0)
	time.Sleep(120 * time.Millisecond)
	if !slices.Equal(PoolConns(b.pool, a.id), []*RPCConn{inOld}) || Draining(old) || Closed(old) {
		t.Fatal("still the old one")
	}
	PoolAdd(a.pool, fresh)
	waitFor(t, "the old one is gone", func() bool { return Closed(old) })
	waitFor(t, "b uses the new one", func() bool {
		return PoolPeek(b.pool, a.id) != inOld && len(PoolConns(b.pool, a.id)) == 1
	})
	mustCall(t, mustPoolGet(t, b.pool, a.id), a.name)
}

// A replaced connection whose other side is gone without a word: b asks once and lets go of it, although a call on
// it still runs (SPEC 5.2, PLANUNG ND1). Otherwise it would take one of the places of a for a minute.
func TestPoolReplacedAndGone(t *testing.T) {
	a, b := twoPoolNodes(t)
	line, frozen := freezingProxy(t, b.addr)
	old := rawDial(t, a, &poolNode{addr: line, id: b.id}, 0)
	PoolAdd(a.pool, old)
	go Call(context.Background(), old, "slow")
	waitFor(t, "the call at b", func() bool { return b.slow.Load() == 1 })
	inOld := PoolPeek(b.pool, a.id)
	frozen.Store(true)
	start := time.Now()
	PoolAdd(a.pool, rawDial(t, a, b, 0))
	waitFor(t, "b lets go of it", func() bool { return Closed(inOld) })
	if d := time.Since(start); d > 15*time.Second {
		t.Fatal("too late:", d)
	}
	waitFor(t, "only the new one", func() bool { return len(PoolConns(b.pool, a.id)) == 1 })
	mustCall(t, mustPoolGet(t, b.pool, a.id), a.name)
}

// The other side hears of the connection only once it is in the own pool: it may drain the older
// one at once, and then nothing must be missing here (PLANUNG 4f.8).
func TestPoolAddTellsAfterwards(t *testing.T) {
	a, b := twoPoolNodes(t)
	c := rawDial(t, a, b, 0)
	a.pool.mu.Lock()
	added := make(chan struct{})
	go func() { PoolAdd(a.pool, c); close(added) }()
	time.Sleep(150 * time.Millisecond)
	told := len(PoolConns(b.pool, a.id)) > 0
	a.pool.mu.Unlock()
	<-added
	if told {
		t.Fatal("b was told before the connection was in the pool of a")
	}
	waitFor(t, "b counts it", func() bool { return PoolPeek(b.pool, a.id) != nil })
}

// A much newer connection replaces the old one, whoever dialed it (SPEC 5.2, PLANUNG 4f.8).
func TestPoolMuchNewerReplaces(t *testing.T) {
	a, b := twoPoolNodes(t)
	a.pool.ReplaceAfter, b.pool.ReplaceAfter = 100*time.Millisecond, 100*time.Millisecond
	old := mustPoolGet(t, a.pool, b.id) // by a, the smaller peer ID: preferred otherwise
	time.Sleep(200 * time.Millisecond)
	// b dials again, as if the old one were gone at b
	fresh := rawDial(t, b, a, 0)
	PoolAdd(b.pool, fresh)
	waitFor(t, "the old one is gone", func() bool { return Closed(old) })
	time.Sleep(120 * time.Millisecond)
	if Closed(fresh) || Draining(fresh) || PoolPeek(b.pool, a.id) != fresh {
		t.Fatal("the new one must stay")
	}
	c := mustPoolGet(t, a.pool, b.id)
	if c.SC.Initiator {
		t.Fatal("a must use the one dialed by b")
	}
	mustCall(t, c, b.name)
}

// A connection that only asks a question never competes, but closes with the pool (FeatureProbe).
func TestPoolProbe(t *testing.T) {
	a, b := twoPoolNodes(t)
	keep := mustPoolGet(t, a.pool, b.id)
	probe := rawDial(t, a, b, FeatureProbe)
	mustCall(t, probe, b.name)
	time.Sleep(120 * time.Millisecond)
	if n := len(PoolConns(b.pool, a.id)); n != 1 {
		t.Fatalf("%d connections in the pool", n)
	}
	if Draining(keep) || Closed(keep) || Draining(probe) || Closed(probe) {
		t.Fatal("both stay")
	}
	CloseRPC(keep)
	waitFor(t, "gone", func() bool { return len(PoolConns(b.pool, a.id)) == 0 })
	if PoolPeek(b.pool, a.id) != nil {
		t.Fatal("never preferred")
	}
	PoolClose(b.pool)
	waitFor(t, "the probe closes too", func() bool { return Closed(probe) })
}

func mustPoolGet(t *testing.T, p *Pool, peer PeerID) *RPCConn {
	t.Helper()
	c, err := PoolGet(context.Background(), p, peer)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestHelloEmptyManifestHash(t *testing.T) {
	b := startPoolNode(t, "b", 2)
	var inbound atomic.Pointer[RPCConn]
	b.pool = NewPool(b.id, nil, 0)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go ServeListener(ctx, ln, b.svc, NodeConfig{
		Accept: AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: b.seed}},
		OnConn: func(c *RPCConn) { inbound.Store(c) },
	})
	cfg := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: bytes.Repeat([]byte{3}, 32), Remote: b.id}
	sc, err := DialHello(ctx, "tcp", ln.Addr().String(), cfg, Hello{}) // without ManifestHash
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, nil, RPCConfig{})
	defer CloseRPC(c)
	if r, err := Call(ctx, c, "who"); err != nil || r != "b" { // lifts the send block (B7)
		t.Fatalf("who: %v %v", r, err)
	}
	waitFor(t, "accepted", func() bool { return inbound.Load() != nil })
	in := inbound.Load()
	defer CloseRPC(in)
	if !bytes.Equal(in.SC.RemoteHello.ManifestHash, EmptyManifestHash) {
		t.Fatalf("Hash: %x", in.SC.RemoteHello.ManifestHash)
	}
	if ms, err := RemoteManifest(ctx, in); err != nil || len(ms) != 0 {
		t.Fatalf("manifest of the caller: %v %v", ms, err)
	}
	empty, _ := NewService(nil)
	if !bytes.Equal(empty.ManifestHash, EmptyManifestHash) {
		t.Fatal("EmptyManifestHash does not match the empty manifest")
	}
	if _, err := EncodeHello(Hello{ManifestHash: make([]byte, 15)}, false); !errors.Is(err, ErrValue) || !strings.Contains(err.Error(), "ManifestHash must have 16 bytes") {
		t.Fatalf("wrong length: %v", err)
	}
}
