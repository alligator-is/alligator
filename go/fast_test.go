package alligator

import (
	"context"
	"errors"
	"iter"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

var fast = map[string]any{"delivery": DeliveryFast}

type fastNode struct {
	svc   *Service
	notes chan any      // what the NOTIFY handler got
	got   chan any      // what the handler of duplex got
	hold  chan struct{} // flood ends once it closes
	sent  chan struct{} // flood has sent everything
}

func newFastNode(t *testing.T) *fastNode {
	n := &fastNode{notes: make(chan any, 4096), got: make(chan any, 4096), hold: make(chan struct{}), sent: make(chan struct{}, 16)}
	n.svc = mustService(t, []ServiceMethod{
		// counts until the caller has had enough
		{Name: "ticks", ID: 20, Kind: KindOutput, Describe: fast, Stream: func(ctx context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := uint64(0); ; i++ {
				if err := out(i); err != nil {
					return nil, err
				}
				select {
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-time.After(time.Millisecond):
				}
			}
		}},
		{Name: "flood", ID: 21, Kind: KindOutput, Describe: fast, Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := uint64(1); i <= r.Args[0].(uint64); i++ {
				if err := out(i); err != nil {
					return nil, err
				}
			}
			n.sent <- struct{}{}
			<-n.hold
			return "end", nil
		}},
		{Name: "moves", ID: 22, Kind: KindDuplex, Describe: fast, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				n.got <- v
				if err := out(v); err != nil {
					return nil, err
				}
			}
			return "end", nil
		}},
		{Name: "note", ID: 23, Kind: KindNotify, Describe: fast, Handler: func(_ context.Context, r Request) (any, error) {
			n.notes <- r.Args[0]
			return nil, nil
		}},
		{Name: "sum", ID: 24, Kind: KindInput, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			sum := uint64(0)
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				sum += v.(uint64)
			}
			return sum, nil
		}},
		{Name: "large", ID: 25, Kind: KindOutput, Describe: fast, Stream: func(_ context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			err := out(strings.Repeat("a", int(r.Args[0].(uint64))))
			if errors.Is(err, ErrFastSize) {
				return "too large", nil
			}
			return "sent", err
		}},
	})
	return n
}

// overAllWays runs a test over TCP, over QUIC and over QUIC to a peer that takes no datagrams.
func overAllWays(t *testing.T, test func(t *testing.T, n *fastNode, c, s *RPCConn)) {
	overAllWaysWith(t, newFastNode, test)
}

func overAllWaysWith(t *testing.T, make func(t *testing.T) *fastNode, test func(t *testing.T, n *fastNode, c, s *RPCConn)) {
	for _, way := range []string{"tcp", "quic", "quic without datagrams"} {
		t.Run(way, func(t *testing.T) {
			testOverQUIC = way != "tcp"
			defer func() { testOverQUIC = false }()
			n := make(t)
			node := startNode(t, n.svc, RPCConfig{}, Limits{})
			c := dialNode(t, node, mustService(t, nil), RPCConfig{})
			s := accepted(node, c)
			if HasDatagrams(c) != testOverQUIC || HasDatagrams(s) != testOverQUIC {
				t.Fatal("datagrams only over QUIC")
			}
			if way == "quic without datagrams" {
				for _, x := range []*RPCConn{c, s} {
					x.mu.Lock()
					x.fast.datagrams = false
					x.mu.Unlock()
				}
			}
			test(t, n, c, s)
		})
	}
}

func knowsFast(c *RPCConn, method uint64) func() bool {
	return func() bool { return peerTakesFast(c, method) }
}

// keptFast reads what a connection keeps about fast data.
func keptFast(c *RPCConn) (calls int, told bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.fast.calls), c.fast.told
}

func TestFastItems(t *testing.T) {
	overAllWays(t, func(t *testing.T, _ *fastNode, c, _ *RPCConn) {
		s, err := Source(quicContext(t), c, "ticks")
		if err != nil {
			t.Fatal(err)
		}
		next := uint64(0)
		for range 50 {
			v, err := StreamRecv(quicContext(t), s)
			if err != nil || v.(uint64) < next {
				t.Fatalf("%v after %d, %v", v, next, err)
			}
			next = v.(uint64) + 1
		}
		if HasDatagrams(c) != s.e.viaDatagram {
			t.Error("the items came the wrong way")
		}
		StreamCancel(s)
	})
}

// The sender never waits for the reader, and the reader gets few old items and the newest one.
func TestFastSenderDoesNotWait(t *testing.T) {
	overAllWays(t, func(t *testing.T, n *fastNode, c, _ *RPCConn) {
		s, err := Source(quicContext(t), c, "flood", uint64(5000))
		if err != nil {
			t.Fatal(err)
		}
		select {
		case <-n.sent:
		case <-time.After(5 * time.Second):
			t.Fatal("the sender waits")
		}
		var got []uint64
		for len(got) == 0 || got[len(got)-1] != 5000 {
			v, err := StreamRecv(quicContext(t), s)
			if err != nil {
				t.Fatal(err)
			}
			got = append(got, v.(uint64))
		}
		if !slices.IsSorted(got) || len(got) > 200 {
			t.Fatalf("%d items: %v", len(got), got[:min(len(got), 40)])
		}
		close(n.hold)
		if r, err := StreamResult(quicContext(t), s); r != "end" || err != nil {
			t.Fatal(r, err)
		}
	})
}

func TestFastInputAfterFastArrived(t *testing.T) {
	overAllWays(t, func(t *testing.T, n *fastNode, c, s *RPCConn) {
		if _, told := keptFast(s); told || peerTakesFast(c, 22) {
			t.Fatal("$fast before anybody needs it")
		}
		d, err := Duplex(quicContext(t), c, "moves")
		if err != nil {
			t.Fatal(err)
		}
		waitFor(t, "no $fast", knowsFast(c, 22))
		if !peerTakesFast(c, 23) || peerTakesFast(c, 20) || peerTakesFast(c, 24) {
			t.Fatal("$fast names the methods with fast input and NOTIFYs")
		}
		for i := uint64(1); i <= 30; i++ {
			if err := StreamSend(quicContext(t), d, i); err != nil {
				t.Fatal(err)
			}
			if v, err := StreamRecv(quicContext(t), d); v != i || err != nil { // nothing is lost on 127.0.0.1
				t.Fatal(v, err)
			}
		}
		if err := StreamCloseSend(d); err != nil {
			t.Fatal(err)
		}
		if r, err := StreamResult(quicContext(t), d); r != "end" || err != nil {
			t.Fatal(r, err)
		}
		if err := StreamSend(quicContext(t), d, 1); !errors.Is(err, ErrStreamClosed) {
			t.Fatalf("after the end: %v", err)
		}
		waitFor(t, "ended calls are kept", func() bool { // the service may end its side a little later
			a, _ := keptFast(c)
			b, _ := keptFast(s)
			return a+b == 0
		})
	})
}

func TestFastNotify(t *testing.T) {
	overAllWays(t, func(t *testing.T, n *fastNode, c, _ *RPCConn) {
		if err := Notify(quicContext(t), c, "note", 0); err != nil { // still over the connection
			t.Fatal(err)
		}
		if v := <-n.notes; v != uint64(0) {
			t.Fatal(v)
		}
		waitFor(t, "no $fast", knowsFast(c, 23))
		for i := uint64(1); i <= 20; i++ {
			if err := Notify(quicContext(t), c, "note", i); err != nil {
				t.Fatal(err)
			}
			select {
			case v := <-n.notes:
				if v != i {
					t.Fatal(v)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("NOTIFY %d is missing", i)
			}
		}
		if err := Notify(quicContext(t), c, "note", strings.Repeat("a", MaxFastFrame)); !errors.Is(err, ErrFastSize) {
			t.Fatalf("too large: %v", err)
		}
	})
}

func TestFastSize(t *testing.T) {
	overAllWays(t, func(t *testing.T, _ *fastNode, c, _ *RPCConn) {
		// [2, id, text]: 1 + 1 + 1 bytes and 3 in front of the text
		for size, want := range map[uint64]string{MaxFastFrame - 6: "sent", MaxFastFrame - 5: "too large"} {
			s, err := Source(quicContext(t), c, "large", size)
			if err != nil {
				t.Fatal(err)
			}
			if r, err := StreamResult(quicContext(t), s); r != want || err != nil {
				t.Errorf("%d: %v, %v", size, r, err)
			}
		}
	})
}

func TestFastIsNoDescriptionOfACall(t *testing.T) {
	h := func(context.Context, Request) (any, error) { return nil, nil }
	_, err := NewService([]ServiceMethod{{Name: "a", ID: 8, Handler: h, Describe: fast}})
	if err == nil || !strings.Contains(err.Error(), "delivery: kind") {
		t.Fatalf("kind 0: %v", err)
	}
	if _, err = NewService([]ServiceMethod{{Name: "a", ID: 8, Kind: KindNotify, Handler: h, Describe: map[string]any{"delivery": "slow"}}}); err == nil {
		t.Fatal("unknown value accepted")
	}
}

// rawFast is a connection with frames and datagrams written by hand.
type rawFast struct {
	t *testing.T
	n *fastNode
	c *QUICConn
	s *DatagramSealer
	// the other end
	peer *RPCConn
}

func newRawFast(t *testing.T) *rawFast {
	n := newFastNode(t)
	node := quicTestNode(t, n.svc, RPCConfig{})
	c := rawQUIC(t, node)
	return &rawFast{t, n, c, NewDatagramSealer(c.send), <-node.conns}
}

func (r *rawFast) datagram(counter uint64, frames ...Frame) {
	r.t.Helper()
	b, err := EncodeFrames(frames...)
	if err != nil {
		r.t.Fatal(err)
	}
	r.s.n = counter
	msg, err := SealDatagram(r.s, b)
	if err := errors.Join(err, r.c.conn.SendDatagram(msg)); err != nil {
		r.t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond) // in this order
}

func (r *rawFast) expect(ch chan any, want ...any) {
	r.t.Helper()
	for _, w := range want {
		select {
		case v := <-ch:
			if v != w {
				r.t.Fatalf("got %v, want %v", v, w)
			}
		case <-time.After(3 * time.Second):
			r.t.Fatalf("%v is missing", w)
		}
	}
	select {
	case v := <-ch:
		r.t.Fatalf("got %v, too", v)
	case <-time.After(50 * time.Millisecond):
	}
}

func item(id uint64, v any) Frame { return Frame{Type: FrameItem, ID: id, Value: v} }

func TestFastDatagramsByHand(t *testing.T) {
	r := newRawFast(t)
	r.datagram(0, item(4, "before the call")) // the first stream of a caller has the number 4
	s := rawCall(t, r.c, Frame{Type: FrameCall, ID: 1, Method: 22, Args: []any{}})
	if s.ID != 4 {
		t.Fatalf("stream %d", s.ID)
	}
	if f := recvFrame(t, r.c.Control); f.Method != MethodFast || !slices.Equal(f.Args, []any{uint64(22), uint64(23)}) {
		t.Fatalf("instead of $fast: %v", f)
	}
	framesOnStream(t, s, item(1, "stream"))
	r.expect(r.n.got, "stream")
	r.datagram(5, item(4, "five"))
	r.datagram(4, item(4, "older"))
	r.datagram(5, item(4, "twice"))
	r.datagram(6, item(1, "ID instead of the stream"))
	r.datagram(7, item(8, "unknown stream"))
	framesOnStream(t, s, item(1, "stream after the first datagram"))
	if err := r.c.conn.SendDatagram([]byte("garbage")); err != nil {
		t.Fatal(err)
	}
	r.datagram(8, item(4, "eight"), Frame{Type: FramePad, Pad: make([]byte, 20)})
	r.expect(r.n.got, "five", "eight")

	// answers come in datagrams, too, with the number of the stream
	o := NewDatagramOpener(r.c.recv)
	for i, want := range []any{"stream", "five", "eight"} {
		b, err := r.c.conn.ReceiveDatagram(quicContext(t))
		if err != nil {
			t.Fatal(err)
		}
		pt, n, ok := OpenDatagram(o, b)
		f, content := datagramFrame(pt)
		if !ok || !content || n != uint64(i) || f.ID != 4 || f.Value != want {
			t.Fatalf("datagram %d: %v %v %v", n, ok, content, f)
		}
	}

	// the input is closed: nothing more arrives, and the ID is free for another call
	framesOnStream(t, s, Frame{Type: FrameDone, ID: 1})
	if f := answerOn(t, s); f.Type != FrameDone || f.Value != "end" {
		t.Fatalf("result: %v", f)
	}
	if err := FinishQUIC(s); err != nil {
		t.Fatal(err)
	}
	r.datagram(9, item(4, "late"))
	second := rawCall(t, r.c, Frame{Type: FrameCall, ID: 1, Method: 22, Args: []any{}})
	r.datagram(10, item(4, "late, and the ID is in use again"))
	r.datagram(11, item(second.ID, "second call"))
	r.expect(r.n.got, "second call")

	// NOTIFY: each one counts for itself, in any order
	note := func(v any) Frame { return Frame{Type: FrameNotify, Method: 23, Args: []any{v}} }
	r.datagram(21, note("b"))
	r.datagram(20, note("a"))
	r.datagram(21, note("again"))
	r.datagram(22, Frame{Type: FrameNotify, Method: MethodGoaway, Args: []any{uint64(GoawayEnd)}})
	r.datagram(23, Frame{Type: FrameNotify, Method: 99, Args: []any{}})
	r.datagram(24, Frame{Type: FrameNotify, Method: MethodFast, Args: []any{uint64(50)}})
	r.expect(r.n.notes, "b", "a")
	if GoingAway(r.peer) || peerTakesFast(r.peer, 50) {
		t.Fatal("a datagram carries nothing of the protocol itself")
	}

	// a method without the word takes nothing from datagrams
	sum := rawCall(t, r.c, Frame{Type: FrameCall, ID: 3, Method: 24, Args: []any{}}, item(3, 1))
	time.Sleep(20 * time.Millisecond)
	r.datagram(25, item(sum.ID, 100))
	framesOnStream(t, sum, item(3, 2), Frame{Type: FrameDone, ID: 3})
	if f := answerOn(t, sum); f.Value != uint64(3) {
		t.Fatalf("sum: %v", f)
	}
}

func TestFastWrongDatagramEndsTheConnection(t *testing.T) {
	for name, frames := range map[string][]Frame{
		"call":      {echoCall(1, "x")},
		"two items": {item(4, 1), item(4, 2)},
		"padding":   {{Type: FramePad}},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRawFast(t)
			r.datagram(0, frames...)
			waitQUICClosed(t, r.c)
		})
	}
}

// What the application does not fetch: the newest items stay, and they do not count twice.
func TestFastReceiverKeepsTheNewest(t *testing.T) {
	r := newRawFast(t)
	node := quicTestNode(t, r.n.svc, RPCConfig{})
	c := dialNode(t, node, mustService(t, nil), RPCConfig{})
	s, err := Source(quicContext(t), c, "flood", uint64(0))
	if err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	for i := range uint64(100) {
		if answer := takeFast(c, s.e, i, item(s.e.lane.stream.ID, i)); answer != nil {
			t.Error(answer)
		}
	}
	c.mu.Unlock()
	if n := BufferedBytes(c); n != 16*ValueSize(uint64(99)) {
		t.Errorf("%d bytes wait", n)
	}
	for want := uint64(84); want < 100; want++ {
		if v, err := StreamRecv(quicContext(t), s); v != want || err != nil {
			t.Fatal(v, err)
		}
	}
	if n := BufferedBytes(c); n != 0 {
		t.Errorf("%d bytes are left", n)
	}
	close(r.n.hold)
}

func TestFastOldestNotifyGoes(t *testing.T) {
	r := newRawFast(t)
	c := dialNode(t, quicTestNode(t, r.n.svc, RPCConfig{}), mustService(t, nil), RPCConfig{})
	c.mu.Lock()
	c.fast.sending = true // nobody takes them away
	c.mu.Unlock()
	for i := range uint64(40) {
		f := Frame{Type: FrameNotify, Method: 23, Args: []any{i}}
		b, _ := EncodeFrames(f)
		if err := notifyFast(c, f, b); err != nil {
			t.Fatal(err)
		}
	}
	for want := uint64(8); want < 40; want++ {
		fs, err := DecodeFrames(nextDatagram(c))
		if err != nil || fs[0].Args[0] != want {
			t.Fatal(fs, err)
		}
	}
	if nextDatagram(c) != nil || c.fast.notes != 0 {
		t.Fatal("something is left")
	}
}

// A connection over which only fast NOTIFYs go is not idle.
func TestFastNotifyKeepsTheConnection(t *testing.T) {
	r := newRawFast(t)
	c := dialNode(t, quicTestNode(t, r.n.svc, RPCConfig{}), mustService(t, nil), RPCConfig{IdleTimeout: 300 * time.Millisecond})
	if err := Notify(quicContext(t), c, "note", 0); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "no $fast", knowsFast(c, 23))
	for range 40 {
		if err := Notify(quicContext(t), c, "note", 1); err != nil {
			t.Fatal(err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if GoingAway(c) {
		t.Fatal("closed as idle")
	}
	waitFor(t, "never idle", func() bool { return GoingAway(c) })
}

// Only the first $fast counts, and strange entries do no harm.
func TestFastFromAStranger(t *testing.T) {
	c := &RPCConn{}
	onFast(c, []any{uint64(5), "x", nil, uint64(6)})
	onFast(c, []any{uint64(7)})
	if !peerTakesFast(c, 5) || !peerTakesFast(c, 6) || peerTakesFast(c, 7) || len(c.fast.peer) != 2 {
		t.Fatal(c.fast.peer)
	}
	c = &RPCConn{}
	many := make([]any, 5000)
	for i := range many {
		many[i] = uint64(i)
	}
	if onFast(c, many); len(c.fast.peer) != maxFastMethods {
		t.Fatal(len(c.fast.peer))
	}
}

// A wrong item of the input ends the call with 400, also from a datagram.
func TestFastInputIsChecked(t *testing.T) {
	var ended atomic.Bool
	svc := mustService(t, []ServiceMethod{{Name: "numbers", ID: 30, Kind: KindInput,
		Describe: map[string]any{"delivery": "fast", "input": map[string]any{"t": "uint"}},
		Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			for _, err := range in {
				if err != nil {
					ended.Store(true)
					return nil, err
				}
			}
			return nil, nil
		}}})
	c := rawQUIC(t, quicTestNode(t, svc, RPCConfig{}))
	r := &rawFast{t: t, c: c, s: NewDatagramSealer(c.send)}
	s := rawCall(t, c, Frame{Type: FrameCall, ID: 1, Method: 30, Args: []any{}})
	recvFrame(t, c.Control) // $fast: the call has started
	r.datagram(0, item(s.ID, 1))
	r.datagram(1, item(s.ID, "text"))
	if f := answerOn(t, s); f.Type != FrameError || f.Code != CodeBadRequest {
		t.Fatalf("got %v", f)
	}
	waitFor(t, "the handler runs on", ended.Load)
}
