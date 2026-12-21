package wire

import (
	"bytes"
	"context"
	"errors"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// poolNode ist ein Knoten mit Dienst, Listener und Pool; who antwortet mit seinem Namen,
// slow wartet auf release.
type poolNode struct {
	name    string
	seed    []byte
	id      PeerID
	addr    string
	svc     *Service
	pool    *Pool
	dials   atomic.Int64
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
			select {
			case <-n.release:
				return "fertig", nil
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
	})
	t.Cleanup(func() {
		PoolClose(n.pool)
		cancel()
	})
	return n
}

// canDial setzt die Wählfunktion von from zu to.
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

// twoPoolNodes: a hat die kleinere Peer-ID.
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
		t.Fatalf("gewählt: %d %d", a.dials.Load(), b.dials.Load())
	}
	waitFor(t, "je eine Verbindung", func() bool {
		return len(PoolConns(a.pool, b.id)) == 1 && len(PoolConns(b.pool, a.id)) == 1
	})
	keepA, keepB := PoolConns(a.pool, b.id)[0], PoolConns(b.pool, a.id)[0]
	if !keepA.SC.Initiator || keepB.SC.Initiator {
		t.Fatal("bevorzugt muss die von a (kleinere Peer-ID) gewählte sein")
	}
	if r, err := Call(ctx, keepA, "who"); err != nil || r != b.name {
		t.Fatalf("a → b: %v %v", r, err)
	}
	if r, err := Call(ctx, keepB, "who"); err != nil || r != a.name {
		t.Fatalf("b → a: %v %v", r, err)
	}
	if c, _ := PoolGet(ctx, a.pool, b.id); c != keepA || a.dials.Load() != 1 {
		t.Fatal("kein neues Wählen erwartet")
	}
}

func TestPoolDrainKeepsOpenCall(t *testing.T) {
	a, b := twoPoolNodes(t)
	ctx := context.Background()
	// b wählt zuerst; diese Verbindung ist nicht die bevorzugte (b hat die größere ID).
	old, err := PoolGet(ctx, b.pool, a.id)
	if err != nil || !old.SC.Initiator {
		t.Fatal(err)
	}
	pending := make(chan any, 1)
	go func() { r, _ := Call(ctx, old, "slow"); pending <- r }()
	time.Sleep(20 * time.Millisecond)
	// a wählt selbst (z. B. weil es die alte noch nicht kannte): die bevorzugte.
	keep, err := a.pool.Dial(ctx, b.id)
	if err != nil {
		t.Fatal(err)
	}
	PoolAdd(a.pool, keep)
	waitFor(t, "alte im Abbau", func() bool { return Draining(old) })
	time.Sleep(120 * time.Millisecond) // länger als DrainGrace, aber ein Aufruf ist offen
	if Closed(old) {
		t.Fatal("alte Verbindung trotz offenem Aufruf geschlossen")
	}
	close(a.release)
	if r := <-pending; r != "fertig" {
		t.Fatalf("offener Aufruf: %v", r)
	}
	waitFor(t, "alte geschlossen", func() bool { return Closed(old) })
	if c, err := PoolGet(ctx, b.pool, a.id); err != nil || c.SC.Initiator {
		t.Fatalf("b nutzt jetzt die von a gewählte: %v", err)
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
			t.Fatal("verschiedene Verbindungen")
		}
	}
	if a.dials.Load() != 1 {
		t.Fatalf("%d mal gewählt", a.dials.Load())
	}
	CloseRPC(first)
	waitFor(t, "aus dem Pool", func() bool { return len(PoolConns(a.pool, b.id)) == 0 })
	if r, err := Call(ctx, mustPoolGet(t, a.pool, b.id), "who"); err != nil || r != b.name {
		t.Fatalf("neu: %v %v", r, err)
	}
	if a.dials.Load() != 2 {
		t.Fatalf("%d mal gewählt", a.dials.Load())
	}
	// Ein Fehler beim Wählen kommt bei allen Wartenden an.
	a.pool.Dial = func(context.Context, PeerID) (*RPCConn, error) { return nil, errors.New("weg") }
	PoolClose(b.pool)
	CloseRPC(mustPoolGet(t, a.pool, b.id))
	waitFor(t, "aus dem Pool", func() bool { return len(PoolConns(a.pool, b.id)) == 0 })
	if _, err := PoolGet(ctx, a.pool, b.id); err == nil || err.Error() != "weg" {
		t.Fatalf("Fehler beim Wählen: %v", err)
	}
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
	sc, err := DialHello(ctx, "tcp", ln.Addr().String(), cfg, Hello{}) // ohne ManifestHash
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, nil, RPCConfig{})
	defer CloseRPC(c)
	if r, err := Call(ctx, c, "who"); err != nil || r != "b" { // hebt die Sendesperre auf (B7)
		t.Fatalf("who: %v %v", r, err)
	}
	waitFor(t, "angenommen", func() bool { return inbound.Load() != nil })
	in := inbound.Load()
	defer CloseRPC(in)
	if !bytes.Equal(in.SC.RemoteHello.ManifestHash, EmptyManifestHash) {
		t.Fatalf("Hash: %x", in.SC.RemoteHello.ManifestHash)
	}
	if ms, err := RemoteManifest(ctx, in); err != nil || len(ms) != 0 {
		t.Fatalf("Manifest des Aufrufers: %v %v", ms, err)
	}
	empty, _ := NewService(nil)
	if !bytes.Equal(empty.ManifestHash, EmptyManifestHash) {
		t.Fatal("EmptyManifestHash passt nicht zum leeren Manifest")
	}
	if _, err := EncodeHello(Hello{ManifestHash: make([]byte, 15)}, false); !errors.Is(err, ErrValue) || !strings.Contains(err.Error(), "ManifestHash muss 16 Byte") {
		t.Fatalf("falsche Länge: %v", err)
	}
}
