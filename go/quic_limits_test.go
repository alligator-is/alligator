package alligator

import (
	"bytes"
	"context"
	"encoding/hex"
	"io"
	"iter"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
)

// Over QUIC, too: an accepted connection counts only from the first message on (SPEC 4, 5.6), the oldest
// handshake makes room (9.2), and a peer that does not take what waits for it holds nobody up (6.5).

type quicLiveNode struct {
	*testNode
	gate *Gate
}

func (n *quicLiveNode) counts() [3]int { return (&liveNode{gate: n.gate}).counts() }

func startQUICLive(t *testing.T, limits func(*Limits), timeout time.Duration) *quicLiveNode {
	t.Helper()
	l := DefaultLimits()
	l.HandshakeRate = 1000
	limits(&l)
	g := NewGate(l)
	_, ac := cfgs(t)
	ac.Timeout = timeout
	return &quicLiveNode{startQUICNode(t, testService(t, nil, nil), NodeConfig{Accept: ac, Gate: g, Limits: l}), g}
}

// silentQUIC has done the handshake and says nothing, like the replay of a recorded one.
func silentQUIC(t *testing.T, n *testNode) *QUICConn {
	t.Helper()
	hc, _ := cfgs(t)
	c, err := DialQUIC(quicContext(t), n.from, n.quic.Addr, hc, Hello{ManifestHash: make([]byte, HashSize)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseQUIC(c) })
	return c
}

func TestQUICCountsFromTheFirstMessage(t *testing.T) {
	n := startQUICLive(t, func(l *Limits) { l.PerPeer = 1 }, 1500*time.Millisecond)
	ghosts := []*QUICConn{silentQUIC(t, n.testNode), silentQUIC(t, n.testNode)}
	untilOK(t, "running handshakes, no place of the peer", func() bool { return n.counts() == [3]int{2, 2, 0} })
	// a call does not count before a message on the first stream, and it is not run
	call := rawCall(t, ghosts[0], echoCall(1, "early"))
	time.Sleep(200 * time.Millisecond)
	if n.counts() != [3]int{2, 2, 0} || len(n.conns) != 0 {
		t.Fatal("it counts:", n.counts())
	}
	sendFrames(t, ghosts[0].Control, Frame{Type: FramePad})
	if f := answerOn(t, call); f.Type != FrameDone || f.Value != "early" {
		t.Fatalf("the call goes on: %+v", f)
	}
	wantEqual(t, "counts", n.counts(), [3]int{1, 2, 1})
	<-n.conns
	// after the time for a handshake the other one is gone
	waitQUICClosed(t, ghosts[1])
	untilOK(t, "one is left", func() bool { return n.counts() == [3]int{0, 1, 1} })
}

// Whoever calls at once greets on the first stream, without a pool and without the wait of 2 s.
func TestQUICFirstCallGreets(t *testing.T) {
	n := startQUICLive(t, func(*Limits) {}, 0)
	c := dialNode(t, n.testNode, testService(t, nil, nil), RPCConfig{})
	start := time.Now()
	liveEcho(t, c, "1")
	if d := time.Since(start); d > FirstMessageAfter/2 {
		t.Error("took", d)
	}
	sent := c.sentMessages.Load()
	liveEcho(t, c, "2")
	wantEqual(t, "greeted once", c.sentMessages.Load()-sent, uint64(1))
}

func TestQUICOldestHandshakeMakesRoom(t *testing.T) {
	n := startQUICLive(t, func(l *Limits) { l.Handshakes = 3 }, 0)
	var idle []*QUICConn
	for i := range 3 {
		idle = append(idle, silentQUIC(t, n.testNode))
		untilOK(t, "it runs", func() bool { return n.counts()[0] == i+1 })
	}
	c := dialNode(t, n.testNode, testService(t, nil, nil), RPCConfig{})
	liveEcho(t, c, "1")
	waitQUICClosed(t, idle[0])
	if QUICClosed(idle[1]) || QUICClosed(idle[2]) {
		t.Error("not only the oldest one went")
	}
	wantEqual(t, "counts", n.counts(), [3]int{2, 3, 1})
}

// floodService: flood sends big items for as long as it may.
func floodService(t *testing.T, sent *atomic.Int64) *Service {
	return mustService(t, []ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, r Request) (any, error) { return r.Args[0], nil }},
		{Name: "flood", ID: 11, Kind: KindOutput, Stream: func(_ context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for ; sent.Load() < slowItems; sent.Add(1) {
				if err := out(bigValue); err != nil {
					return nil, err
				}
			}
			return nil, nil
		}},
	})
}

// One stream that the peer does not read holds up neither the items nor the answers of other calls.
func TestQUICSlowStream(t *testing.T) {
	var sent atomic.Int64
	n := quicTestNode(t, floodService(t, &sent), RPCConfig{WriteTimeout: 2 * time.Second})
	// otherwise the stream nobody reads would use up the first window of the whole connection
	n.from.dialer = func(ctx context.Context, addr net.Addr) (*quic.Conn, error) {
		tls, err := quicTLS()
		if err != nil {
			return nil, err
		}
		conf := quicConfig()
		conf.InitialConnectionReceiveWindow = QUICWindow
		return n.from.transport.Dial(ctx, addr, tls, conf)
	}
	raw := rawQUIC(t, n)
	flood := func(id uint64) *QUICStream {
		return rawCall(t, raw, Frame{Type: FrameCall, ID: id, Method: 11, Args: []any{}}, Frame{Type: FrameCredit, ID: id, N: 1_000_000})
	}
	flood(1)
	c := <-n.conns
	untilOK(t, "full", func() bool { return WaitingBytes(c) > SendHigh })
	stopped, w := settled(&sent, c)
	if stopped >= slowItems || w > SendHigh+61_000 {
		t.Fatal("sent and waiting:", stopped, w)
	}
	// another stream still sends, one item after the other
	second := flood(3)
	for range 20 {
		second.stream.SetReadDeadline(time.Now().Add(3 * time.Second))
		if msg, err := RecvQUIC(second); err != nil || len(msg) < 50_000 {
			t.Fatal(len(msg), err)
		}
	}
	if w := WaitingBytes(c); w > SendHigh+2*61_000 {
		t.Error("waiting:", w)
	}
	// and as long as the peer takes anything, the connection stays
	for start, id := time.Now(), uint64(5); time.Since(start) < 3*time.Second; id += 2 {
		if f := answerOn(t, rawCall(t, raw, echoCall(id, "x"))); f.Value != "x" {
			t.Fatalf("%+v", f)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if Closed(c) {
		t.Fatal("closed although the peer reads")
	}
	// it takes nothing any more: lost
	untilOK(t, "closed", func() bool { return Closed(c) })
}

// A peer that calls and reads no answer: the node stops reading, and what it keeps has a limit.
func TestQUICUnreadAnswers(t *testing.T) {
	n := quicTestNode(t, floodService(t, new(atomic.Int64)), RPCConfig{WriteTimeout: 1500 * time.Millisecond})
	raw := rawQUIC(t, n)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	go func() {
		for id := uint64(1); ; id += 2 {
			s, err := OpenQUICStream(ctx, raw)
			if err != nil {
				return // all streams are in use: the node does not finish one whose answer waits
			}
			b, _ := EncodeFrames(echoCall(id, bigValue))
			if SendQUIC(s, b) != nil {
				return
			}
		}
	}()
	c, most := <-n.conns, 0
	untilOK(t, "closed", func() bool { most = max(most, WaitingBytes(c)); return Closed(c) })
	if most <= SendHigh || most > MaxWaiting+mostAnswers*61_000 {
		t.Error("waiting at most:", most)
	}
}

// Over QUIC the next CALL may overtake the ERROR of a canceled one, so that one keeps its slot until the
// answer is here.
func TestQUICCanceledCallKeepsItsSlot(t *testing.T) {
	from, to := openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true})
	client, server := quicPair(t, from, to, ProfileClassic)
	c := ServeRPC(client.Control, nil, RPCConfig{MaxOutbound: 1})
	t.Cleanup(func() { CloseRPC(c); CloseQUIC(server) })
	ctx, cancel := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() { _, err := Invoke(ctx, c, 8, nil); first <- err }()
	s, f := nextCall(t, server)
	cancel()
	if err := <-first; err != context.Canceled {
		t.Fatal(err)
	}
	if e := answerOn(t, s); e.Type != FrameError || e.Code != CodeCanceled {
		t.Fatalf("499 expected: %+v", e)
	}
	short, stop := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer stop()
	if _, err := Invoke(short, c, 8, nil); err != context.DeadlineExceeded {
		t.Fatal("the slot is free too early:", err)
	}
	framesOnStream(t, s, Frame{Type: FrameError, ID: f.ID, Code: CodeCanceled})
	second := make(chan error, 1)
	go func() { _, err := Invoke(context.Background(), c, 8, nil); second <- err }()
	s, f = nextCall(t, server)
	framesOnStream(t, s, Frame{Type: FrameDone, ID: f.ID})
	if err := <-second; err != nil {
		t.Fatal(err)
	}
	if _, err := RecvQUIC(s); err != io.EOF {
		t.Fatal("the caller ends its side:", err)
	}
}

// Each port has a key of its own for resets (QU6b); the values are the same in rust/src/quic.rs.
func TestQUICResetKeys(t *testing.T) {
	seed := bytes.Repeat([]byte{1}, 32)
	key := func(at *net.UDPAddr) string { return hex.EncodeToString(quicResetKey(seed, at)[:]) }
	wantEqual(t, "IPv4", key(&net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 4100}), "137f059df9f301d14abcf88ee04b61b1939894513b2a44d557d5b7caf9b165e0")
	wantEqual(t, "IPv6", key(&net.UDPAddr{IP: net.IPv6zero, Port: 4100}), "3e373dab40613a6775090b607a5c61ded92c9bbfa49ced438e99861f8b7f9787")
	if key(nil) == key(nil) {
		t.Fatal("a port that only dials has a key for this run")
	}
	if quicResetKey(nil, nil) != nil {
		t.Fatal("no seed, no resets")
	}
	e := openTestQUIC(t, QUICOptions{Addr: "127.0.0.1:0", Listen: true, Seed: seed})
	wantEqual(t, "the port in use", hex.EncodeToString(e.transport.StatelessResetKey[:]), key(e.Addr))
}

// An attempt from the port of a service has to prove its address, which a forged one cannot (QU6d).
func TestQUICAttemptsOfServices(t *testing.T) {
	e := openTestQUIC(t, QUICOptions{Addr: "127.0.0.1:0", Listen: true})
	for port, want := range map[int]bool{53: true, 123: true, 500: true, 0: true, 54: false, 4100: false} {
		wantEqual(t, "port", e.transport.VerifySourceAddress(&net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: port}), want)
	}
}
