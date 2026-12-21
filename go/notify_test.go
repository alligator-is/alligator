package alligator

import (
	"context"
	"fmt"
	"testing"
	"time"
)

// notifyService: event (kind 4) reports its arguments, seen (kind 0) likewise, slow (kind 4)
// waits for release or cancellation.
func notifyService(t *testing.T, got chan any, release chan struct{}, ended chan error) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "event", ID: 30, Kind: KindNotify, Handler: func(_ context.Context, c Request) (any, error) {
			got <- c.Args[0]
			return "gets discarded", nil
		}},
		{Name: "seen", ID: 31, Handler: func(_ context.Context, c Request) (any, error) {
			got <- c.Args[0]
			return nil, nil
		}},
		{Name: "slow", ID: 32, Kind: KindNotify, Handler: func(ctx context.Context, c Request) (any, error) {
			select {
			case <-release:
				ended <- nil
			case <-ctx.Done():
				ended <- ctx.Err()
			}
			return nil, nil
		}},
		{Name: "crash", ID: 33, Kind: KindNotify, Handler: func(context.Context, Request) (any, error) {
			panic("x")
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func expectNothing(t *testing.T, got chan any) {
	t.Helper()
	select {
	case v := <-got:
		t.Fatalf("handler called: %v", v)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestNotify(t *testing.T) {
	got, release, ended := make(chan any, 8), make(chan struct{}), make(chan error, 8)
	svc := notifyService(t, got, release, ended)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx := context.Background()

	// NOTIFY [0, 8, ["hi"]] costs 7 bytes (IDs below 24 cost 1 byte), no response.
	if b, _ := EncodeFrames(Frame{Type: FrameNotify, Method: 8, Args: []any{"hi"}}); len(b) != 7 {
		t.Fatalf("NOTIFY %d bytes", len(b))
	}
	if err := Notify(ctx, c, "event", "hi"); err != nil {
		t.Fatal(err)
	}
	if v := <-got; v != "hi" {
		t.Fatalf("argument: %v", v)
	}
	// by name only to kind 4
	if err := Notify(ctx, c, "seen", "x"); code(err) != CodeBadRequest {
		t.Fatalf("Notify to kind 0: %v", err)
	}
	// A crashed handler does not disturb the connection.
	Notify(ctx, c, 33)
	if err := Notify(ctx, c, 30, "after"); err != nil || <-got != "after" {
		t.Fatalf("after crash: %v", err)
	}
	// CALL to kind 4 → 400, handler does not run (SPEC 6.2)
	if _, err := Invoke(ctx, c, 30, []any{"x"}); code(err) != CodeBadRequest {
		t.Fatalf("CALL to kind 4: %v", err)
	}
	expectNothing(t, got)
	// Results of the handler are discarded: no own calls open, nothing arrived.
	c.mu.Lock()
	open := len(c.out)
	c.mu.Unlock()
	if open != 0 {
		t.Fatalf("open calls: %d", open)
	}
	// End of connection cancels running handlers.
	Notify(ctx, c, 32)
	time.Sleep(50 * time.Millisecond)
	CloseRPC(c)
	select {
	case err := <-ended:
		if err == nil {
			t.Fatal("handler not cancelled")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("handler keeps running")
	}
}

func TestGracefulCloseDeliversQueuedNotify(t *testing.T) {
	got, release, ended := make(chan any, 8), make(chan struct{}), make(chan error, 8)
	svc := notifyService(t, got, release, ended)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	for round := range 5 {
		c := dialNode(t, n, svc, RPCConfig{})
		want := fmt.Sprintf("r%d", round)
		// queued, then closed at once: the frame still goes out (SPEC 6.6)
		if err := Notify(context.Background(), c, "event", want); err != nil {
			t.Fatal(err)
		}
		CloseRPCGracefully(c, 2*time.Second)
		if !isClosed(c) {
			t.Fatal("not closed")
		}
		select {
		case v := <-got:
			if v != want {
				t.Fatalf("argument: %v", v)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("NOTIFY %d did not arrive", round)
		}
	}
}

func TestNotifyRawFrames(t *testing.T) {
	got, release, ended := make(chan any, 8), make(chan struct{}), make(chan error, 8)
	svc := notifyService(t, got, release, ended)
	n := startNode(t, svc, RPCConfig{MaxInbound: 1}, Limits{})
	sc := rawPeer(t, n)

	// Wrongly addressed: to kind 0, to an unknown and to a protocol method →
	// silently discarded; afterwards the connection answers normally.
	sendFrames(t, sc, Frame{Type: FrameNotify, Method: 31, Args: []any{"a"}},
		Frame{Type: FrameNotify, Method: 99, Args: []any{}},
		Frame{Type: FrameNotify, Method: MethodManifest, Args: []any{}},
		Frame{Type: FrameCall, ID: 1, Method: 31, Args: []any{"b"}})
	if f := recvFrame(t, sc); f.Type != FrameDone || f.ID != 1 {
		t.Fatalf("DONE expected: %+v", f)
	}
	if v := <-got; v != "b" {
		t.Fatalf("only the CALL may arrive: %v", v)
	}
	expectNothing(t, got)

	// Limit (MaxInbound 1): a running NOTIFY handler occupies the slot; a second
	// NOTIFY is discarded, a CALL gets 429 (SPEC 6.5).
	sendFrames(t, sc, Frame{Type: FrameNotify, Method: 32, Args: []any{}})
	time.Sleep(50 * time.Millisecond)
	sendFrames(t, sc, Frame{Type: FrameNotify, Method: 30, Args: []any{"too many"}},
		Frame{Type: FrameCall, ID: 3, Method: 31, Args: []any{"too many"}})
	if f := recvFrame(t, sc); f.Type != FrameError || f.ID != 3 || f.Code != CodeTooMany {
		t.Fatalf("429 expected: %+v", f)
	}
	expectNothing(t, got)
	close(release)
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	sendFrames(t, sc, Frame{Type: FrameNotify, Method: 30, Args: []any{"free again"}})
	if v := <-got; v != "free again" {
		t.Fatalf("after release: %v", v)
	}
}
