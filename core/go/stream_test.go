package alligator

import (
	"context"
	"errors"
	"io"
	"iter"
	"sync/atomic"
	"testing"
	"time"
)

// streamService offers streams: count (source), sum (sink), pipe (duplex), flood
// (source without end), hold (sink that reads nothing) and broken (source with error).
func streamService(t *testing.T, flooded *atomic.Int64, floodEnd chan error) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "count", ID: 20, Kind: KindOutput, Stream: func(ctx context.Context, c Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := int(c.Args[0].(uint64))
			for i := 0; i < n; i++ {
				if err := out(uint64(i)); err != nil {
					return nil, err
				}
			}
			return uint64(n), nil
		}},
		{Name: "sum", ID: 21, Kind: KindInput, Stream: func(ctx context.Context, c Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			var sum uint64
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				sum += v.(uint64)
			}
			return sum, nil
		}},
		{Name: "pipe", ID: 22, Kind: KindDuplex, Stream: func(ctx context.Context, c Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			n := uint64(0)
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				if err := out(v); err != nil {
					return nil, err
				}
				n++
			}
			return n, nil
		}},
		{Name: "flood", ID: 23, Kind: KindOutput, Stream: func(ctx context.Context, c Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for {
				if err := out("x"); err != nil {
					floodEnd <- err
					return nil, err
				}
				flooded.Add(1)
			}
		}},
		{Name: "hold", ID: 24, Kind: KindInput, Stream: func(ctx context.Context, c Request, _ iter.Seq2[any, error], _ func(any) error) (any, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		}},
		{Name: "broken", ID: 25, Kind: KindOutput, Stream: func(ctx context.Context, c Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := 0; i < 3; i++ {
				out(uint64(i))
			}
			return nil, NewCallError(1001, "broken")
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func streamPair(t *testing.T) (*RPCConn, *atomic.Int64, chan error) {
	t.Helper()
	flooded := &atomic.Int64{}
	floodEnd := make(chan error, 1)
	svc := streamService(t, flooded, floodEnd)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	return dialNode(t, n, svc, RPCConfig{}), flooded, floodEnd
}

func TestStreamSourceSinkDuplex(t *testing.T) {
	c, _, _ := streamPair(t)
	ctx := context.Background()

	// Source with 10 000 items and result
	s, err := OpenStreamName(ctx, c, "count", []any{uint64(10000)})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10000; i++ {
		v, err := StreamRecv(ctx, s)
		if err != nil || v != uint64(i) {
			t.Fatalf("item %d: %v %v", i, v, err)
		}
	}
	if _, err := StreamRecv(ctx, s); err != io.EOF {
		t.Fatalf("end: %v", err)
	}
	if r, err := StreamResult(ctx, s); err != nil || r != uint64(10000) {
		t.Fatalf("result: %v %v", r, err)
	}

	// Sink with 10 000 items and result
	s, err = OpenStreamName(ctx, c, "sum", nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 10000; i++ {
		if err := StreamSend(ctx, s, uint64(i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := StreamCloseSend(s); err != nil {
		t.Fatal(err)
	}
	if err := StreamSend(ctx, s, uint64(1)); err == nil {
		t.Fatal("send after DONE")
	}
	if r, err := StreamResult(ctx, s); err != nil || r != uint64(50005000) {
		t.Fatalf("sum: %v %v", r, err)
	}

	// Duplex echo: sending and reading in two goroutines
	s, err = OpenStreamName(ctx, c, "pipe", nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for i := 0; i < 1000; i++ {
			StreamSend(ctx, s, uint64(i))
		}
		StreamCloseSend(s)
	}()
	for i := 0; i < 1000; i++ {
		if v, err := StreamRecv(ctx, s); err != nil || v != uint64(i) {
			t.Fatalf("Echo %d: %v %v", i, v, err)
		}
	}
	if r, err := StreamResult(ctx, s); err != nil || r != uint64(1000) {
		t.Fatalf("duplex result: %v %v", r, err)
	}

	// Error after three items: first the items, then the error
	s, _ = OpenStreamName(ctx, c, "broken", nil)
	for i := 0; i < 3; i++ {
		if v, err := StreamRecv(ctx, s); err != nil || v != uint64(i) {
			t.Fatalf("before the error: %v %v", v, err)
		}
	}
	if _, err := StreamRecv(ctx, s); code(err) != 1001 {
		t.Fatalf("error expected: %v", err)
	}
	if _, err := StreamResult(ctx, s); code(err) != 1001 || err.(*CallError).Message != "broken" {
		t.Fatalf("result error: %v", err)
	}
}

// waitFor waits until cond holds.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal(what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestStreamBackpressure(t *testing.T) {
	c, flooded, floodEnd := streamPair(t)
	ctx := context.Background()

	// Slow reader: the sender stops after 16 items (SPEC 6.3).
	s, err := OpenStreamName(ctx, c, "flood", nil)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "16 items sent", func() bool { return flooded.Load() == StreamWindow })
	time.Sleep(100 * time.Millisecond)
	if n := flooded.Load(); n != StreamWindow {
		t.Fatalf("sent without credit: %d", n)
	}
	c.mu.Lock()
	queued := len(s.e.items)
	c.mu.Unlock()
	if queued != StreamWindow {
		t.Fatalf("buffer at the receiver: %d", queued)
	}
	// 7 processed: no CREDIT yet; the 8th gives 8 new credits.
	for i := 0; i < 7; i++ {
		StreamRecv(ctx, s)
	}
	time.Sleep(50 * time.Millisecond)
	if n := flooded.Load(); n != StreamWindow {
		t.Fatalf("CREDIT too early: %d", n)
	}
	StreamRecv(ctx, s)
	waitFor(t, "8 more items after CREDIT", func() bool { return flooded.Load() == StreamWindow+StreamRefill })
	// Cancel: the handler sees the cancellation, the ID becomes free.
	StreamCancel(s)
	if err := <-floodEnd; !errors.Is(err, context.Canceled) {
		t.Fatalf("Handler: %v", err)
	}
	waitFor(t, "ID free", func() bool { c.mu.Lock(); defer c.mu.Unlock(); return len(c.out) == 0 })
	if _, err := StreamResult(ctx, s); !errors.Is(err, context.Canceled) {
		t.Fatalf("result after cancel: %v", err)
	}

	// Sink that reads nothing: the 17th item waits until ctx expires; then cancel with 499.
	s, err = OpenStreamName(ctx, c, "hold", nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < StreamWindow; i++ {
		if err := StreamSend(ctx, s, "x"); err != nil {
			t.Fatal(err)
		}
	}
	short, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
	defer cancel()
	if err := StreamSend(short, s, "x"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("17th item: %v", err)
	}
	waitFor(t, "ID free after cancel", func() bool { c.mu.Lock(); defer c.mu.Unlock(); return len(c.out) == 0 })
	if r, err := Invoke(ctx, c, 8, nil); code(err) != CodeNotFound || r != nil {
		t.Fatalf("connection afterwards: %v %v", r, err) // method 8 does not exist here
	}
}

func TestStreamRawFrames(t *testing.T) {
	svc := streamService(t, &atomic.Int64{}, make(chan error, 1))
	n := startNode(t, svc, RPCConfig{}, Limits{})

	// 17 items without credit to a sink → ERROR 400 (SPEC 6.3)
	sc := rawPeer(t, n)
	fs := []Frame{{Type: FrameCall, ID: 1, Method: 24, Args: []any{}}}
	for i := 0; i < 17; i++ {
		fs = append(fs, Frame{Type: FrameItem, ID: 1, Value: "x"})
	}
	sendFrames(t, sc, fs...)
	if f := recvFrame(t, sc); f.Type != FrameError || f.ID != 1 || f.Code != CodeBadRequest {
		t.Fatalf("ERROR 400 expected: %+v", f)
	}

	// Sink reads 8 items → CREDIT 8; after DONE the result.
	fs = []Frame{{Type: FrameCall, ID: 3, Method: 21, Args: []any{}}}
	for i := 0; i < 8; i++ {
		fs = append(fs, Frame{Type: FrameItem, ID: 3, Value: uint64(i)})
	}
	sendFrames(t, sc, fs...)
	if f := recvFrame(t, sc); f.Type != FrameCredit || f.ID != 3 || f.N != StreamRefill {
		t.Fatalf("CREDIT 8 expected: %+v", f)
	}
	sendFrames(t, sc, Frame{Type: FrameDone, ID: 3})
	if f := recvFrame(t, sc); f.Type != FrameDone || f.ID != 3 || f.Value != uint64(28) {
		t.Fatalf("sum expected: %+v", f)
	}

	// ITEM after DONE of the input → ERROR 400 (SPEC 0.13, Appendix E)
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 5, Method: 24, Args: []any{}},
		Frame{Type: FrameDone, ID: 5}, Frame{Type: FrameItem, ID: 5, Value: "late"})
	if f := recvFrame(t, sc); f.Type != FrameError || f.ID != 5 || f.Code != CodeBadRequest {
		t.Fatalf("ERROR 400 expected after DONE: %+v", f)
	}

	// Source: 16 items, then standstill until CREDIT
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 7, Method: 20, Args: []any{uint64(20)}})
	got := 0
	for got < StreamWindow {
		sc.Conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		m, err := Recv(sc)
		if err != nil {
			t.Fatal(err)
		}
		frames, _ := DecodeFrames(m)
		for _, f := range frames {
			if f.Type != FrameItem || f.ID != 7 {
				t.Fatalf("ITEM expected: %+v", f)
			}
			got++
		}
	}
	sc.Conn.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	if _, err := Recv(sc); err == nil {
		t.Fatal("ITEM without credit")
	}
}
