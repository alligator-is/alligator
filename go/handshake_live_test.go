package alligator

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"slices"
	"testing"
	"time"
)

// An accepted connection counts only from the first valid message of its peer on (SPEC 4, 5.2, PLANUNG
// HS1), connections that send nothing keep nobody out (HS2), and every failed handshake closes alike (HS3).

// liveNode: a node with a pool, and everything somebody could hear of a connection.
type liveNode struct {
	addr  string
	id    PeerID
	gate  *Gate
	pool  *Pool
	log   *AuditLog
	conns chan *RPCConn
}

// counts: running handshakes, connections in total, peers with a place.
func (n *liveNode) counts() [3]int {
	n.gate.mu.Lock()
	defer n.gate.mu.Unlock()
	return [3]int{len(n.gate.handshakes), n.gate.total, len(n.gate.perPeer)}
}

func startLive(t *testing.T, profile Profile, limits func(*Limits), accept AcceptConfig) *liveNode {
	t.Helper()
	id, err := NewIdentity(seedOf(1), profile)
	if err != nil {
		t.Fatal(err)
	}
	l := DefaultLimits()
	l.HandshakeRate = 1000
	if limits != nil {
		limits(&l)
	}
	log, _ := NewAuditLog(AuditOptions{}, time.Now())
	n := &liveNode{id: id.PeerID, gate: NewGate(l), log: log, conns: make(chan *RPCConn, 16)}
	n.pool = NewPool(n.id, func(context.Context, PeerID) (*RPCConn, error) { return nil, ErrConnection }, 0)
	accept.Handshake = HandshakeConfig{Profile: profile, AppKey: "test", Seed: seedOf(1), Keys: NewKeyCache(16), Net: accept.Handshake.Net}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	n.addr = ln.Addr().String()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); PoolClose(n.pool) })
	go ServeListener(ctx, ln, testService(t, nil, nil), NodeConfig{Accept: accept, Gate: n.gate, Limits: l, RPC: RPCConfig{Audit: log}, OnConn: func(c *RPCConn) {
		PoolAdd(n.pool, c)
		n.conns <- c
	}})
	return n
}

func (n *liveNode) caller(profile Profile) HandshakeConfig {
	return HandshakeConfig{Profile: profile, AppKey: "test", Seed: seedOf(2), Remote: n.id, Keys: NewKeyCache(16)}
}

func liveDial(t *testing.T, n *liveNode, cfg HandshakeConfig) *RPCConn {
	t.Helper()
	svc := testService(t, nil, nil)
	sc, err := DialHello(context.Background(), "tcp", n.addr, cfg, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, RPCConfig{})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func liveEcho(t *testing.T, c *RPCConn, x string) {
	t.Helper()
	if v, err := Invoke(context.Background(), c, 8, []any{x}); err != nil || v != x {
		t.Fatal(v, err)
	}
}

// rawConn sends bytes and reports what comes back and after which time the other side has closed.
type rawConn struct {
	conn   net.Conn
	got    chan int
	closed chan time.Duration
}

func liveRaw(t *testing.T, addr string, bytes []byte) *rawConn {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	r, from := &rawConn{conn, make(chan int, 16), make(chan time.Duration, 1)}, time.Now()
	go func() {
		b := make([]byte, 8192)
		for {
			n, err := conn.Read(b)
			if err != nil {
				r.closed <- time.Since(from)
				return
			}
			r.got <- n
		}
	}()
	if len(bytes) > 0 {
		conn.Write(bytes)
	}
	return r
}

func (r *rawConn) isOpen() bool { return len(r.closed) == 0 }

func (r *rawConn) end(t *testing.T) time.Duration {
	t.Helper()
	select {
	case d := <-r.closed:
		return d
	case <-time.After(5 * time.Second):
		t.Fatal("not closed")
		return 0
	}
}

// liveFirst: message 1 of cfg as it goes over the line, written down by somebody without any key.
func liveFirst(t *testing.T, cfg HandshakeConfig) []byte {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	first := make(chan []byte, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		head := make([]byte, 2)
		io.ReadFull(conn, head)
		msg := make([]byte, binary.BigEndian.Uint16(head))
		io.ReadFull(conn, msg)
		first <- append(head, msg...)
	}()
	if _, err := DialHello(context.Background(), "tcp", ln.Addr().String(), cfg, Hello{ManifestHash: manifestHash()}); err == nil {
		t.Fatal("nobody has answered")
	}
	return <-first
}

func TestReplayCountsForNothing(t *testing.T) {
	for _, profile := range []Profile{ProfileClassic, ProfilePQ} {
		t.Run(fmt.Sprint(profile), func(t *testing.T) {
			t.Parallel()
			n := startLive(t, profile, func(l *Limits) { l.PerPeer = 1 }, AcceptConfig{Timeout: 1500 * time.Millisecond, FailureDelay: -1})
			cfg := n.caller(profile)
			victim, _ := NewIdentity(cfg.Seed, profile)
			// once for real: in pq each side has the key of the other from then on
			c := liveDial(t, n, cfg)
			liveEcho(t, c, "1")
			in := <-n.conns
			CloseRPC(c)
			<-RPCDone(in)
			untilOK(t, "the place is free", func() bool { return n.counts() == [3]int{} })
			m1 := liveFirst(t, cfg)

			var ghosts []*rawConn
			for range 3 {
				ghosts = append(ghosts, liveRaw(t, n.addr, m1))
			}
			for _, g := range ghosts {
				if got := <-g.got; got < 50 {
					t.Fatal("it is answered, nobody can tell yet:", got)
				}
			}
			// still running handshakes, no place of the peer is taken, nobody has heard of it
			wantEqual(t, "counts", n.counts(), [3]int{3, 3, 0})
			if len(n.conns) != 0 || PoolPeek(n.pool, victim.PeerID) != nil {
				t.Fatal("a replay is a connection")
			}
			// the real one comes in, although only one connection per peer is allowed, and it is the one in use
			real := liveDial(t, n, cfg)
			liveEcho(t, real, "2")
			if in := <-n.conns; PoolPeek(n.pool, victim.PeerID) != in {
				t.Error("not the one in use")
			}
			for _, g := range ghosts {
				if !g.isOpen() {
					t.Error("closed before its time")
				}
			}
			// after the time for a handshake they are gone
			for _, g := range ghosts {
				if d := g.end(t); d > 3*time.Second {
					t.Error(d)
				}
			}
			untilOK(t, "one is left", func() bool { return n.counts() == [3]int{0, 1, 1} })
			liveEcho(t, real, "3")
		})
	}
}

// The time for the first message is what is left of the time for the handshake.
func TestFirstMessageHasTheTimeOfTheHandshake(t *testing.T) {
	n := startLive(t, ProfileClassic, nil, AcceptConfig{Timeout: 600 * time.Millisecond, FailureDelay: -1})
	m1 := liveFirst(t, n.caller(ProfileClassic))
	late := liveRaw(t, n.addr, nil)
	time.Sleep(400 * time.Millisecond)
	late.conn.Write(m1)
	if d := late.end(t); d < 500*time.Millisecond || d > 900*time.Millisecond {
		t.Error(d)
	}
	// a first message that is wrong ends it at once
	wrong := liveRaw(t, n.addr, m1)
	<-wrong.got
	wrong.conn.Write(append([]byte{0, 32}, make([]byte, 32)...))
	if d := wrong.end(t); d > 400*time.Millisecond {
		t.Error(d)
	}
	untilOK(t, "nothing is left", func() bool { return n.counts() == [3]int{} })
}

// Between message 1 and the first message the peer was excluded, or others of it have come.
func TestFirstMessageLooksAgain(t *testing.T) {
	out := false
	keys := &NetworkKeys{Now: func() KeysNow { return KeysNow{Active: "test", Accept: []string{"test"}} }, Excluded: func(PeerID) bool { return out }}
	n := startLive(t, ProfileClassic, func(l *Limits) { l.PerPeer = 1 }, AcceptConfig{Handshake: HandshakeConfig{Net: keys}, FailureDelay: -1})
	cfg := n.caller(ProfileClassic)
	one, two := liveDial(t, n, cfg), liveDial(t, n, cfg)
	liveEcho(t, one, "1")
	send(two, two.lane, Frame{Type: FramePad})
	<-RPCDone(two)
	wantRejected := func(want ...string) {
		t.Helper()
		var got []string
		for _, e := range AuditEntries(n.log, 0) {
			if e.Kind == "rejected" {
				got = append(got, e.Detail)
			}
		}
		if !slices.Equal(got, want) {
			t.Error(got, "expected", want)
		}
	}
	wantRejected("peer")
	liveEcho(t, one, "2")
	CloseRPC(one)
	untilOK(t, "the place is free", func() bool { return n.counts() == [3]int{} })
	three := liveDial(t, n, cfg)
	out = true
	send(three, three.lane, Frame{Type: FramePad})
	<-RPCDone(three)
	wantRejected("peer")
	untilOK(t, "nothing is left", func() bool { return n.counts() == [3]int{} })
	if len(n.conns) != 1 {
		t.Error("somebody has heard of it")
	}
}

func TestSilentDialerStaysConnected(t *testing.T) {
	n := startLive(t, ProfileClassic, nil, AcceptConfig{Timeout: FirstMessageAfter + time.Second})
	c := liveDial(t, n, n.caller(ProfileClassic))
	third := n.caller(ProfileClassic)
	third.Seed = seedOf(3)
	busy := liveDial(t, n, third)
	time.Sleep(FirstMessageAfter / 2)
	wantEqual(t, "nothing sent, nothing known", []int{int(c.sentMessages.Load()), len(n.conns)}, []int{0, 0})
	liveEcho(t, busy, "1")
	<-n.conns
	sent := busy.sentMessages.Load()
	time.Sleep(FirstMessageAfter/2 + 1500*time.Millisecond)
	wantEqual(t, "one message", []int{int(c.sentMessages.Load()), len(n.conns)}, []int{1, 1})
	liveEcho(t, c, "1")
	wantEqual(t, "who has said something sends nothing more", busy.sentMessages.Load(), sent)
}

func TestOldestHandshakeMakesRoom(t *testing.T) {
	n := startLive(t, ProfileClassic, func(l *Limits) { l.Handshakes, l.PerIP = 8, 100 }, AcceptConfig{FailureDelay: -1})
	var idle []*rawConn
	for i := range 8 {
		idle = append(idle, liveRaw(t, n.addr, nil))
		untilOK(t, "it runs", func() bool { return n.counts()[0] == i+1 })
	}
	c := liveDial(t, n, n.caller(ProfileClassic))
	liveEcho(t, c, "1")
	if d := idle[0].end(t); d > 2*time.Second {
		t.Error("the oldest one stays", d)
	}
	for _, r := range idle[1:] {
		if !r.isOpen() {
			t.Error("not only the oldest one went")
		}
	}
	wantEqual(t, "counts", n.counts(), [3]int{7, 8, 1})
	e := AuditEntries(n.log, 0)
	if len(e) != 1 || e[0].Kind != "rejected" || e[0].Detail != "handshakes" || e[0].IP != "127.0.0.1" {
		t.Errorf("%+v", e)
	}
	// a connection that is there is none of them
	for range 20 {
		liveRaw(t, n.addr, nil)
	}
	liveEcho(t, c, "2")
	untilOK(t, "eight again", func() bool { return n.counts() == [3]int{8, 9, 1} })
}

func TestFailedHandshakesCloseAlike(t *testing.T) {
	const delay, timeout = 400 * time.Millisecond, 300 * time.Millisecond
	n := startLive(t, ProfileClassic, func(l *Limits) { l.PerIP = 100 }, AcceptConfig{Timeout: timeout, FailureDelay: delay})
	garbage := make([]byte, 96)
	rand.Read(garbage)
	for _, c := range []struct {
		name  string
		bytes []byte
		from  time.Duration
	}{{"length 0", []byte{0, 0}, 0}, {"garbage", append([]byte{0, 96}, garbage...), 0}, {"nothing", nil, timeout}} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			var all []*rawConn
			for range 12 {
				all = append(all, liveRaw(t, n.addr, c.bytes))
			}
			var ms []time.Duration
			for _, r := range all {
				ms = append(ms, r.end(t))
			}
			if lo, hi := slices.Min(ms), slices.Max(ms); lo < c.from-10*time.Millisecond || hi < c.from+100*time.Millisecond || hi > c.from+delay+time.Second {
				t.Error(ms)
			}
		})
	}
}
