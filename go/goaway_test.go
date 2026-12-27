package alligator

// Clean close with $goaway and ERROR 421 (PLANUNG VM11–VM13, step 4f.1).

import (
	"context"
	"slices"
	"testing"
	"time"
)

// goawayService: seen (31) reports its argument, wait (32) runs until release.
func goawayService(t *testing.T, got chan any, release chan struct{}) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "seen", ID: 31, Handler: func(_ context.Context, c Request) (any, error) {
			got <- c.Args[0]
			return nil, nil
		}},
		{Name: "wait", ID: 32, Handler: func(ctx context.Context, _ Request) (any, error) {
			select {
			case <-release:
				return "done", nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	end := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(end) {
			t.Fatal(what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func waitDone(t *testing.T, what string, c *RPCConn) {
	t.Helper()
	select {
	case <-RPCDone(c):
	case <-time.After(5 * time.Second):
		t.Fatal(what)
	}
}

func TestGoawayCrossingCallGets421(t *testing.T) {
	got := make(chan any, 8)
	svc := goawayService(t, got, make(chan struct{}))
	n := startNode(t, svc, RPCConfig{}, Limits{})
	hc, _ := cfgs(t)
	sc, err := dialTest(context.Background(), n, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sc.Conn.Close() })
	sendRaw := func(f Frame) {
		b, err := EncodeFrames(f)
		if err != nil {
			t.Fatal(err)
		}
		if err := Send(sc, b); err != nil {
			t.Fatal(err)
		}
	}
	recvRaw := func() Frame {
		msg, err := Recv(sc)
		if err != nil {
			t.Fatal(err)
		}
		fs, err := DecodeFrames(msg)
		if err != nil || len(fs) != 1 {
			t.Fatalf("frames %v %v", fs, err)
		}
		return fs[0]
	}
	sendRaw(Frame{Type: FrameCall, ID: 1, Method: 31, Args: []any{"a"}})
	if f := recvRaw(); f.Type != FrameDone || f.ID != 1 {
		t.Fatalf("answer: %+v", f)
	}
	<-got
	s := <-n.conns
	SendGoaway(s, GoawayEnd)
	if f := recvRaw(); f.Type != FrameNotify || f.Method != MethodGoaway || len(f.Args) != 1 {
		t.Fatalf("$goaway: %+v", f)
	}
	// the other side has not seen the $goaway yet: its CALL crosses it
	sendRaw(Frame{Type: FrameCall, ID: 3, Method: 31, Args: []any{"b"}})
	if f := recvRaw(); f.Type != FrameError || f.ID != 3 || f.Code != CodeGoingAway {
		t.Fatalf("crossing CALL: %+v", f)
	}
	expectNothing(t, got)
}

func TestGoawayReceivedRunningCallsFinish(t *testing.T) {
	got, release := make(chan any, 8), make(chan struct{})
	svc := goawayService(t, got, release)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx := context.Background()
	res := make(chan any, 1)
	go func() {
		v, err := Invoke(ctx, c, 32, nil)
		if err != nil {
			v = err
		}
		res <- v
	}()
	s := accepted(n, c)
	waitUntil(t, "call arrived", func() bool { return OpenCalls(s) == 1 })
	GoawayRPC(s, GoawayIdle, 0, 0)
	waitUntil(t, "$goaway arrived", func() bool { r, ok := GoawayReceived(c); return ok && r == GoawayIdle })
	if _, err := Invoke(ctx, c, 31, []any{"late"}); code(err) != CodeGoingAway {
		t.Fatalf("new call: %v", err)
	}
	if Closed(c) {
		t.Fatal("closed with a running call")
	}
	close(release)
	if v := <-res; v != "done" {
		t.Fatalf("running call: %v", v)
	}
	waitDone(t, "client not closed", c)
	waitDone(t, "server not closed", s)
	expectNothing(t, got)
}

func TestGoawayIdleAndGracefulClose(t *testing.T) {
	got := make(chan any, 8)
	svc := goawayService(t, got, make(chan struct{}))
	n := startNode(t, svc, RPCConfig{IdleTimeout: 150 * time.Millisecond}, Limits{})
	ctx := context.Background()
	c := dialNode(t, n, svc, RPCConfig{IdleTimeout: -1})
	if _, err := Invoke(ctx, c, 31, []any{1}); err != nil {
		t.Fatal(err)
	}
	<-got
	waitDone(t, "not closed after idle", c)
	if r, ok := GoawayReceived(c); !ok || r != GoawayIdle {
		t.Fatalf("reason %d %v", r, ok)
	}
	accepted(n, c)

	d := dialNode(t, n, svc, RPCConfig{})
	if _, err := Invoke(ctx, d, 31, []any{2}); err != nil {
		t.Fatal(err)
	}
	<-got
	s := accepted(n, d)
	CloseRPCGracefully(d, 2*time.Second)
	waitDone(t, "server side not closed", s)
	if r, ok := GoawayReceived(s); !ok || r != GoawayEnd {
		t.Fatalf("reason %d %v", r, ok)
	}

	// a call that comes too late did not run: 421, it may go elsewhere (DX18); 502 only without $goaway
	lost := dialNode(t, n, svc, RPCConfig{})
	CloseRPC(lost)
	waitDone(t, "not closed", lost)
	for x, want := range map[*RPCConn]uint64{c: CodeGoingAway, d: CodeGoingAway, lost: CodeConnectionLost} {
		if _, err := Invoke(ctx, x, 31, []any{"late"}); code(err) != want {
			t.Fatalf("late call: %v, want %d", err, want)
		}
	}
	expectNothing(t, got)
}

func TestCloseBalancerWaitsForRunningCall(t *testing.T) {
	arrived, release := make(chan struct{}, 1), make(chan struct{})
	svc, err := NewService([]ServiceMethod{{Name: "wait", ID: 32, Handler: func(ctx context.Context, _ Request) (any, error) {
		arrived <- struct{}{}
		select {
		case <-release:
			return "done", nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}}})
	if err != nil {
		t.Fatal(err)
	}
	n := startNode(t, svc, RPCConfig{}, Limits{})
	hc, _ := cfgs(t)
	var own *RPCConn
	b := NewBalancer(BalancerOptions{Providers: []PeerID{hc.Remote}, Only: true, NoWatch: true, Dial: func(ctx context.Context, peer PeerID) (*RPCConn, error) {
		sc, err := dialTest(ctx, n, hc, Hello{})
		if err != nil {
			return nil, err
		}
		own = ServeRPC(sc, nil, RPCConfig{})
		return own, nil
	}})
	res := make(chan any, 1)
	go func() {
		v, err := BalancedCall(context.Background(), b, "wait", nil, BalanceOptions{})
		if err != nil {
			v = err
		}
		res <- v
	}()
	s := <-n.conns
	<-arrived // not only `$manifest`, which comes before it
	closed := make(chan struct{})
	go func() { CloseBalancer(b); close(closed) }()
	time.Sleep(50 * time.Millisecond)
	if Closed(own) {
		t.Fatal("closed with a running call")
	}
	close(release)
	if v := <-res; v != "done" {
		t.Fatalf("running call: %v", v)
	}
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("CloseBalancer does not return")
	}
	if !Closed(own) {
		t.Fatal("own connection still open")
	}
	waitDone(t, "server side not closed", s)
	if r, ok := GoawayReceived(s); !ok || r != GoawayEnd {
		t.Fatalf("reason %d %v", r, ok)
	}
}

// The own $goaway overtakes no CALL that is just being opened, and the connection closes only once
// the answer of a finished call is queued (DX18): otherwise the caller gets 502.
func TestGoawayWaitsForFramesOnTheirWay(t *testing.T) {
	svc := goawayService(t, make(chan any, 10), make(chan struct{}))
	n := startNode(t, svc, RPCConfig{}, Limits{})
	hc, _ := cfgs(t)
	sc, err := dialTest(context.Background(), n, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	defer sc.Conn.Close()
	pad, _ := EncodeFrames(Frame{Type: FramePad})
	if err := Send(sc, pad); err != nil {
		t.Fatal(err)
	}
	s := <-n.conns
	s.mu.Lock()
	s.unsent++ // the step of a call is done, its answer not queued yet
	s.mu.Unlock()
	s.opening.RLock() // an own CALL has its ID and is not queued yet
	bye, _ := EncodeFrames(Frame{Type: FrameNotify, Method: MethodGoaway, Args: []any{uint64(GoawayDuplicate)}})
	if err := Send(sc, bye); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, "$goaway arrived", func() bool { _, ok := GoawayReceived(s); return ok })
	go GoawayRPC(s, GoawayDuplicate, 0, 0)
	time.Sleep(50 * time.Millisecond)
	send(s, s.lane, Frame{Type: FrameCall, ID: 0, Method: 31, Args: []any{"a"}})
	s.opening.RUnlock()
	time.Sleep(DefaultDrainGrace/4 + 100*time.Millisecond) // the watch has looked at least once
	sendAll(s, s.lane, []Frame{{Type: FrameDone, ID: 1}})
	sc.Conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var types []int
	for {
		msg, err := Recv(sc)
		if err != nil {
			break // closed after the last frame
		}
		fs, _ := DecodeFrames(msg)
		for _, f := range fs {
			types = append(types, int(f.Type))
		}
	}
	if want := []int{int(FrameCall), int(FrameNotify), int(FrameDone)}; !slices.Equal(types, want) {
		t.Fatalf("frames %v, want %v", types, want)
	}
	waitDone(t, "not closed", s)
}

// A connection over QUIC can end (endSoon) while $goaway of the other side is still on its way, or after
// it: the second one used to close a closed channel, and the whole program ended. OnGoingAway comes once.
func TestGoawayAfterTheEndBegan(t *testing.T) {
	for _, name := range []string{"end first", "own first", "other first"} {
		t.Run(name, func(t *testing.T) {
			release := make(chan struct{})
			svc := goawayService(t, make(chan any, 8), release)
			n := startNode(t, svc, RPCConfig{}, Limits{})
			c := dialNode(t, n, svc, RPCConfig{})
			s := <-n.conns
			called := 0
			c.mu.Lock()
			c.onGoingAway = func() { called++ }
			c.mu.Unlock()
			done := make(chan error, 1)
			go func() {
				_, err := Invoke(context.Background(), c, 32, nil)
				done <- err
			}()
			waitUntil(t, "the call does not arrive", func() bool { return OpenCalls(s) == 1 })
			switch name {
			case "end first": // the call is open, so the connection still has a moment
				endSoon(c)
				SendGoaway(s, GoawayEnd)
				waitUntil(t, "$goaway does not arrive", func() bool { _, ok := GoawayReceived(c); return ok })
				SendGoaway(c, GoawayEnd)
			case "own first":
				SendGoaway(c, GoawayEnd)
				endSoon(c)
				onGoaway(c, []any{uint64(GoawayEnd)})
			default:
				onGoaway(c, []any{uint64(GoawayEnd)})
				endSoon(c)
				SendGoaway(c, GoawayEnd)
			}
			if !GoingAway(c) {
				t.Fatal("still open for new calls")
			}
			close(release)
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			waitDone(t, "stays open", c)
			if called != 1 {
				t.Fatalf("onGoingAway called %d times", called)
			}
		})
	}
}
