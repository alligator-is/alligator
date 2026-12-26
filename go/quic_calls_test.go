package alligator

import (
	"bytes"
	"context"
	"errors"
	"io"
	"iter"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Calls over QUIC with frames written by hand (SPEC 5.6): the rules for the streams, streams that are
// cut off or held back, and what the streams are good for.

func quicTestNode(t *testing.T, svc *Service, rpc RPCConfig) *testNode {
	t.Helper()
	_, ac := cfgs(t)
	return startQUICNode(t, svc, NodeConfig{Accept: ac, RPC: rpc})
}

func mustService(t *testing.T, methods []ServiceMethod) *Service {
	t.Helper()
	svc, err := NewService(methods)
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func rawQUIC(t *testing.T, n *testNode) *QUICConn {
	t.Helper()
	hc, _ := cfgs(t)
	c, err := DialQUIC(quicContext(t), n.from, n.quic.Addr, hc, Hello{ManifestHash: make([]byte, HashSize)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseQUIC(c) })
	sendFrames(t, c.Control, Frame{Type: FramePad}) // before anything else (5.6)
	return c
}

func framesOnStream(t *testing.T, s *QUICStream, frames ...Frame) {
	t.Helper()
	b, err := EncodeFrames(frames...)
	if err := errors.Join(err, SendQUIC(s, b)); err != nil {
		t.Fatal(err)
	}
}

func rawCall(t *testing.T, c *QUICConn, frames ...Frame) *QUICStream {
	t.Helper()
	s, err := OpenQUICStream(quicContext(t), c)
	if err != nil {
		t.Fatal(err)
	}
	framesOnStream(t, s, frames...)
	return s
}

func answerOn(t *testing.T, s *QUICStream) Frame {
	t.Helper()
	s.stream.SetReadDeadline(time.Now().Add(3 * time.Second))
	msg, err := RecvQUIC(s)
	if err != nil {
		t.Fatalf("no answer: %v", err)
	}
	fs, err := DecodeFrames(msg)
	if err != nil || len(fs) == 0 {
		t.Fatalf("frames: %v", err)
	}
	return fs[0]
}

func waitQUICClosed(t *testing.T, c *QUICConn) {
	t.Helper()
	select {
	case <-c.conn.Context().Done():
	case <-time.After(3 * time.Second):
		t.Fatal("connection not closed")
	}
}

func echoCall(id uint64, v any) Frame {
	return Frame{Type: FrameCall, ID: id, Method: 8, Args: []any{v}}
}

func TestQUICCallStreams(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	n := quicTestNode(t, testService(t, block, nil), RPCConfig{})
	c := rawQUIC(t, n)
	// a stream that was opened and never used does no harm
	if s, err := OpenQUICStream(quicContext(t), c); err != nil || FinishQUIC(s) != nil {
		t.Fatal(err)
	}
	old := rawCall(t, c, Frame{Type: FramePad}, echoCall(1, "a"))
	if f := answerOn(t, old); f.Type != FrameDone || f.ID != 1 || f.Value != "a" {
		t.Fatalf("DONE expected: %+v", f)
	}
	if _, err := RecvQUIC(old); err != io.EOF {
		t.Fatalf("the callee ends its side after the answer: %v", err)
	}
	// the ID is free: what still comes on the old stream does not touch the new call
	s := rawCall(t, c, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}})
	framesOnStream(t, old, Frame{Type: FrameError, ID: 1, Code: CodeCanceled})
	framesOnStream(t, rawCall(t, c, echoCall(3, "b")), Frame{Type: FramePad})
	time.Sleep(50 * time.Millisecond)
	framesOnStream(t, s, Frame{Type: FrameError, ID: 1, Code: CodeCanceled})
	if f := answerOn(t, s); f.Type != FrameError || f.Code != CodeCanceled {
		t.Fatalf("499 expected: %+v", f)
	}
}

func TestQUICFramesInTheWrongPlace(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	n := quicTestNode(t, testService(t, block, nil), RPCConfig{})
	waits := Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}}
	for name, frames := range map[string][]Frame{
		"wrong parity":          {echoCall(2, "x")},
		"NOTIFY":                {{Type: FrameNotify, Method: 8, Args: []any{}}},
		"no CALL first":         {{Type: FrameCredit, ID: 1, N: 1}},
		"second CALL":           {waits, echoCall(3, "x")},
		"frame of another call": {waits, {Type: FrameError, ID: 3, Code: CodeCanceled}},
	} {
		t.Run(name, func(t *testing.T) {
			c := rawQUIC(t, n)
			rawCall(t, c, frames...)
			waitQUICClosed(t, c)
		})
	}
	t.Run("CALL on the first stream", func(t *testing.T) {
		c := rawQUIC(t, n)
		sendFrames(t, c.Control, echoCall(1, "x"))
		waitQUICClosed(t, c)
	})
	t.Run("ID in use", func(t *testing.T) {
		c := rawQUIC(t, n)
		rawCall(t, c, waits)
		time.Sleep(50 * time.Millisecond)
		rawCall(t, c, waits)
		waitQUICClosed(t, c)
	})
}

// rawQUICServer gives the connection a caller with ServeRPC has to a server that only does what the
// test writes.
func rawQUICServer(t *testing.T) (*RPCConn, *QUICConn) {
	t.Helper()
	from, to := openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true})
	client, server := quicPair(t, from, to, ProfileClassic)
	c := ServeRPC(client.Control, nil, RPCConfig{})
	t.Cleanup(func() { CloseRPC(c); CloseQUIC(server) })
	return c, server
}

func nextCall(t *testing.T, c *QUICConn) (*QUICStream, Frame) {
	t.Helper()
	s, err := AcceptQUICStream(quicContext(t), c)
	if err != nil {
		t.Fatal(err)
	}
	return s, answerOn(t, s)
}

// Somebody in the middle can end a stream without a trace in TLS. The call is lost then and not finished;
// what others still get arrives.
func TestQUICStreamCutOff(t *testing.T) {
	for name, cut := range map[string]func(*QUICStream){
		"ended":  func(s *QUICStream) { FinishQUIC(s) },
		"broken": BreakQUIC,
	} {
		t.Run(name, func(t *testing.T) {
			ctx := quicContext(t)
			c, server := rawQUICServer(t)
			out, err := OpenStream(ctx, c, 9, KindOutput, nil)
			if err != nil {
				t.Fatal(err)
			}
			s, call := nextCall(t, server)
			other := make(chan error, 1)
			go func() {
				v, err := Invoke(ctx, c, 8, nil)
				if err == nil && v != "late" {
					err = errors.New("wrong result")
				}
				other <- err
			}()
			s2, call2 := nextCall(t, server)
			framesOnStream(t, s, Frame{Type: FrameItem, ID: call.ID, Value: "one"})
			if v, err := StreamRecv(ctx, out); err != nil || v != "one" {
				t.Fatalf("item: %v %v", v, err)
			}
			cut(s)
			if _, err := StreamRecv(ctx, out); code(err) != CodeConnectionLost {
				t.Fatalf("cut off, but: %v", err)
			}
			if _, err := StreamResult(ctx, out); code(err) != CodeConnectionLost {
				t.Fatalf("cut off, but a result: %v", err)
			}
			if _, err := Invoke(ctx, c, 8, nil); code(err) != CodeGoingAway {
				t.Fatalf("a new call on it: %v", err)
			}
			framesOnStream(t, s2, Frame{Type: FrameDone, ID: call2.ID, Value: "late", HasValue: true})
			if err := <-other; err != nil {
				t.Fatalf("the other call: %v", err)
			}
			waitDone(t, "not closed", c)
		})
	}
	t.Run("at the callee", func(t *testing.T) {
		ended := make(chan string, 1)
		svc := mustService(t, []ServiceMethod{{Name: "wait", ID: 8, Handler: func(ctx context.Context, _ Request) (any, error) {
			<-ctx.Done()
			ended <- "cancelled"
			return nil, ctx.Err()
		}}})
		c := rawQUIC(t, quicTestNode(t, svc, RPCConfig{}))
		s := rawCall(t, c, Frame{Type: FrameCall, ID: 1, Method: 8, Args: []any{}})
		time.Sleep(50 * time.Millisecond)
		FinishQUIC(s)
		waitEnded(t, ended)
		waitQUICClosed(t, c)
	})
}

// $goaway can overtake a CALL that was sent before it. It says how many there are, and the other side
// waits for them, but not forever.
func TestQUICGoawayWaitsForCalls(t *testing.T) {
	n := quicTestNode(t, testService(t, nil, nil), RPCConfig{})
	bye := func(calls uint64) Frame {
		return Frame{Type: FrameNotify, Method: MethodGoaway, Args: []any{uint64(GoawayEnd), calls}}
	}
	c := rawQUIC(t, n)
	sendFrames(t, c.Control, bye(1))
	time.Sleep(200 * time.Millisecond)
	if f := answerOn(t, rawCall(t, c, echoCall(1, "late"))); f.Type != FrameDone || f.Value != "late" {
		t.Fatalf("DONE expected: %+v", f)
	}
	start := time.Now()
	if _, err := Recv(c.Control); err != nil { // its $goaway
		t.Fatal(err)
	}
	if _, err := Recv(c.Control); err != io.EOF {
		t.Fatalf("end expected: %v", err)
	}
	if d := time.Since(start); d > DefaultDrainGrace {
		t.Fatalf("closed only after %v", d)
	}
	<-n.conns
	c = rawQUIC(t, n)
	sendFrames(t, c.Control, bye(1)) // held back forever
	// 2 s of silence, then 2 s for the graceful close, which nobody answers
	waitDone(t, "waits forever for a call that does not come", <-n.conns)
}

// Both sides end the connection while calls go back and forth: each call is answered or did surely
// not run (421), none is lost.
func TestQUICGoawayLosesNothing(t *testing.T) {
	round := func(t *testing.T) {
		t.Parallel()
		var ran atomic.Int64
		svc := mustService(t, []ServiceMethod{{Name: "count", ID: 8, Handler: func(context.Context, Request) (any, error) { return uint64(ran.Add(1)), nil }}})
		n := quicTestNode(t, svc, RPCConfig{})
		c := dialNode(t, n, svc, RPCConfig{})
		var answered atomic.Int64
		var wg sync.WaitGroup
		for range 8 {
			wg.Go(func() {
				for {
					_, err := Invoke(context.Background(), c, 8, nil)
					if code(err) == CodeGoingAway {
						return
					}
					if err != nil {
						t.Errorf("lost: %v", err)
						return
					}
					answered.Add(1)
				}
			})
		}
		s := <-n.conns
		time.Sleep(5 * time.Millisecond)
		GoawayRPC(s, GoawayEnd, 0, 0)
		wg.Wait()
		waitDone(t, "server", s)
		waitDone(t, "client", c)
		if ran.Load() != answered.Load() {
			t.Fatalf("%d ran, %d answered", ran.Load(), answered.Load())
		}
	}
	for range 20 {
		t.Run("round", round)
	}
}

// More calls than the other side allows streams: the rest waits, and $ping still has one.
func TestQUICMoreCallsThanStreams(t *testing.T) {
	const calls = QUICStreams + 50
	block := make(chan struct{})
	started := make(chan struct{}, calls)
	svc := testService(t, block, started)
	c := dialNode(t, quicTestNode(t, svc, RPCConfig{MaxInbound: 2 * calls}), svc, RPCConfig{MaxOutbound: 2 * calls})
	errs := make(chan error, calls)
	for range calls {
		go func() { _, err := Invoke(quicContext(t), c, 10, nil); errs <- err }()
	}
	for range QUICCalls {
		<-started
	}
	for range 40 {
		if !pingWithin(c, c.cfg.PingTimeout) {
			t.Fatal("no stream left for $ping")
		}
	}
	if len(started) != 0 {
		t.Fatal("more calls than streams")
	}
	close(block)
	for range calls {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
}

// Calls on many streams are read at the same time. The limit for open calls holds all the same.
func TestQUICLimitWithManyStreams(t *testing.T) {
	const calls, limit = 64, 8
	for range 30 {
		block := make(chan struct{})
		started := make(chan struct{}, calls)
		svc := testService(t, block, started)
		c := dialNode(t, quicTestNode(t, svc, RPCConfig{MaxInbound: limit}), svc, RPCConfig{})
		errs := make(chan error, calls)
		for range calls {
			go func() { _, err := Invoke(quicContext(t), c, 10, nil); errs <- err }()
		}
		for range calls - limit {
			if err := <-errs; codeOfErr(err) != CodeTooMany {
				t.Fatal(err)
			}
		}
		close(block)
		for range limit {
			if err := <-errs; err != nil {
				t.Fatal(err)
			}
		}
		if len(started) != limit {
			t.Fatalf("%d calls started", len(started))
		}
	}
}

// The same ID on two streams at the same moment is an error, no matter which one is read first.
func TestQUICSameIDAtTheSameMoment(t *testing.T) {
	svc := testService(t, make(chan struct{}), make(chan struct{}, 64))
	for range 30 {
		c := rawQUIC(t, quicTestNode(t, svc, RPCConfig{})) // each its own node: 10 handshakes per second
		for range 2 {
			go func() {
				b, _ := EncodeFrames(Frame{Type: FrameCall, ID: 1, Method: 10})
				if s, err := OpenQUICStream(context.Background(), c); err == nil {
					_ = SendQUIC(s, b) // the other one may already have ended the connection
				}
			}()
		}
		waitQUICClosed(t, c)
	}
}

// A call that is cancelled while its handler sends: nothing may follow the answer on its stream, that
// would end the connection.
func TestQUICCancelWhileSending(t *testing.T) {
	svc := mustService(t, []ServiceMethod{
		{Name: "flood", ID: 8, Kind: KindOutput, Stream: func(_ context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := uint64(0); ; i++ {
				if err := out(i); err != nil {
					return nil, err
				}
			}
		}},
	})
	c := dialNode(t, quicTestNode(t, svc, RPCConfig{}), svc, RPCConfig{})
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			for range 100 {
				ctx, cancel := context.WithCancel(quicContext(t))
				s, err := OpenStream(ctx, c, 8, KindOutput, nil)
				for i := 0; err == nil && i < 20; i++ {
					_, err = StreamRecv(ctx, s)
				}
				cancel()
				if err != nil {
					t.Error(err)
					return
				}
				StreamCancel(s)
			}
		})
	}
	wg.Wait()
	if Closed(c) {
		t.Fatal("the connection has ended")
	}
}

// Over TCP a full budget holds up the whole connection (TestByteBudget), here only the call that fills it.
func TestQUICSlowReaderHoldsUpOnlyItself(t *testing.T) {
	svc := mustService(t, []ServiceMethod{
		{Name: "who", ID: 8, Handler: func(context.Context, Request) (any, error) { return "b", nil }},
		{Name: "big", ID: 9, Kind: KindOutput, Stream: func(_ context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := range 40 {
				if err := out(bytes.Repeat([]byte{byte(i)}, 20_000)); err != nil {
					return nil, err
				}
			}
			return nil, nil
		}},
	})
	const budget = 50_000
	ctx := quicContext(t)
	c := dialNode(t, quicTestNode(t, svc, RPCConfig{}), svc, RPCConfig{MaxBufferedBytes: budget})
	s, err := Source(ctx, c, "big")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "budget reached", func() bool { return BufferedBytes(c) > budget })
	if r, err := Call(ctx, c, "who"); err != nil || r != "b" {
		t.Fatalf("held up by the other call: %v %v", r, err)
	}
	if n := BufferedBytes(c); n > budget+MaxPlaintext {
		t.Fatalf("more than one message above the budget: %d", n)
	}
	items := 0
	for v, err := range Items(ctx, s) {
		if err != nil || v.([]byte)[0] != byte(items) {
			t.Fatalf("item %d: %v", items, err)
		}
		items++
	}
	if items != 40 || BufferedBytes(c) != 0 {
		t.Fatalf("%d items, %d bytes left", items, BufferedBytes(c))
	}
}
