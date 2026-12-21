package alligator

// Liveness in three levels (SPEC 4, PLANUNG LB1–LB6): keepalive, $ping while calls are
// open, maximum duration of handlers and blocked sends (ERROR 504).

import (
	"context"
	"errors"
	"io"
	"iter"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

// livenessService: hang (kind 0) waits for its cancellation; short (timeoutS 1) likewise;
// flood (kind 2, timeoutS 1) and pausable (kind 2) send 40 items; slow answers after 600 ms.
func livenessService(t *testing.T, ended chan string) *Service {
	t.Helper()
	wait := func(ctx context.Context, _ Request) (any, error) {
		<-ctx.Done()
		ended <- "aborted"
		return nil, ctx.Err()
	}
	items := func(ctx context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
		for n := range 40 {
			if err := out(uint64(n)); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}
	svc, err := NewService([]ServiceMethod{
		{Name: "hang", ID: 30, Handler: wait},
		{Name: "short", ID: 31, Handler: wait, Describe: map[string]any{"timeoutS": uint64(1)}},
		{Name: "flood", ID: 32, Kind: KindOutput, Stream: items, Describe: map[string]any{"timeoutS": uint64(1)}},
		{Name: "pausable", ID: 33, Kind: KindOutput, Stream: items},
		{Name: "slow", ID: 34, Handler: func(context.Context, Request) (any, error) {
			time.Sleep(600 * time.Millisecond)
			return "ok", nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

// freezingProxy forwards TCP until frozen; then it swallows everything in both directions
// without closing, like a computer that has crashed.
func freezingProxy(t *testing.T, to string) (string, *atomic.Bool) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	frozen := &atomic.Bool{}
	go func() {
		for {
			a, err := ln.Accept()
			if err != nil {
				return
			}
			b, err := net.Dial("tcp", to)
			if err != nil {
				a.Close()
				continue
			}
			t.Cleanup(func() { a.Close(); b.Close() })
			pipe := func(r, w net.Conn) {
				buf := make([]byte, 65536)
				for {
					n, err := r.Read(buf)
					if err != nil {
						return
					}
					if !frozen.Load() {
						if _, err := w.Write(buf[:n]); err != nil {
							return
						}
					}
				}
			}
			go pipe(a, b)
			go pipe(b, a)
		}
	}()
	return ln.Addr().String(), frozen
}

var fastPing = RPCConfig{PingAfter: 100 * time.Millisecond, PingTimeout: 200 * time.Millisecond}

func waitEnded(t *testing.T, ended chan string) string {
	t.Helper()
	select {
	case s := <-ended:
		return s
	case <-time.After(3 * time.Second):
		t.Fatal("handler did not end")
		return ""
	}
}

func TestPingAnswersNull(t *testing.T) {
	svc := livenessService(t, make(chan string, 8))
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx := context.Background()
	if v, err := Invoke(ctx, c, MethodPing, nil); err != nil || v != nil {
		t.Fatalf("$ping: %v %v", v, err)
	}
	if _, err := Invoke(ctx, c, MethodPing, []any{uint64(1)}); code(err) != CodeBadRequest {
		t.Fatalf("$ping with argument: %v", err)
	}
}

func TestLostPeerEndsOpenCallsWith502(t *testing.T) {
	svc := livenessService(t, make(chan string, 8))
	n := startNode(t, svc, RPCConfig{}, Limits{})
	addr, frozen := freezingProxy(t, n.addr)
	hc, _ := cfgs(t)
	sc, err := DialHello(context.Background(), "tcp", addr, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, fastPing)
	t.Cleanup(func() { CloseRPC(c) })
	res := make(chan error, 1)
	go func() {
		_, err := InvokeName(context.Background(), c, "hang", nil)
		res <- err
	}()
	time.Sleep(50 * time.Millisecond)
	frozen.Store(true)
	t0 := time.Now()
	select {
	case err := <-res:
		if code(err) != CodeConnectionLost {
			t.Fatalf("expected 502: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("call still open")
	}
	if !Closed(c) || time.Since(t0) > 2*time.Second {
		t.Fatalf("closed %v after %v", Closed(c), time.Since(t0))
	}
}

func TestLivingPeerWithQuietCallStaysConnected(t *testing.T) {
	svc := livenessService(t, make(chan string, 8))
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, fastPing)
	before, _ := SentStats(c)
	// 600 ms without a byte from the other side: pings go out and are answered
	if v, err := InvokeName(context.Background(), c, "slow", nil); err != nil || v != "ok" {
		t.Fatalf("slow: %v %v", v, err)
	}
	if Closed(c) {
		t.Fatal("closed")
	}
	if after, _ := SentStats(c); after < before+3 { // manifest, call, ping
		t.Fatalf("no ping sent: %d → %d", before, after)
	}
}

func TestIdleConnectionSendsNothing(t *testing.T) {
	svc := livenessService(t, make(chan string, 8))
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, fastPing)
	m0, f0 := SentStats(c)
	time.Sleep(500 * time.Millisecond)
	if m1, f1 := SentStats(c); m1 != m0 || f1 != f0 || Closed(c) {
		t.Fatalf("idle sent %d/%d messages/frames", m1-m0, f1-f0)
	}
}

func TestHandlerTooLongEndsWith504(t *testing.T) {
	ended := make(chan string, 8)
	svc := livenessService(t, ended)
	n := startNode(t, svc, RPCConfig{HandlerTimeout: 200 * time.Millisecond}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx := context.Background()
	t0 := time.Now()
	if _, err := InvokeName(ctx, c, "hang", nil); code(err) != CodeTimeout || time.Since(t0) > 2*time.Second {
		t.Fatalf("expected 504 soon: %v after %v", err, time.Since(t0))
	}
	if s := waitEnded(t, ended); s != "aborted" {
		t.Fatal(s)
	}
	// the connection stays and the slot is free again
	if _, err := Invoke(ctx, c, MethodPing, nil); err != nil {
		t.Fatal(err)
	}
}

func TestTimeoutSFromDescribeWins(t *testing.T) {
	ended := make(chan string, 8)
	svc := livenessService(t, ended)
	n := startNode(t, svc, RPCConfig{HandlerTimeout: time.Minute}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	t0 := time.Now()
	_, err := InvokeName(context.Background(), c, "short", nil)
	d := time.Since(t0)
	if code(err) != CodeTimeout || d < 900*time.Millisecond || d > 3*time.Second {
		t.Fatalf("expected 504 after about 1 s: %v after %v", err, d)
	}
	if s := waitEnded(t, ended); s != "aborted" {
		t.Fatal(s)
	}
}

func TestReaderWithoutCreditsEndsWith504OnlyWithTimeoutS(t *testing.T) {
	svc := livenessService(t, make(chan string, 8))
	// short default: it must not end streams (a reader may pause, PLANUNG LB4)
	n := startNode(t, svc, RPCConfig{HandlerTimeout: 100 * time.Millisecond}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx := context.Background()

	s, err := OpenStreamName(ctx, c, "pausable", nil)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	got := 0
	for {
		_, err := StreamRecv(ctx, s)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("pausable after %d items: %v", got, err)
		}
		got++
	}
	if _, err := StreamResult(ctx, s); err != nil || got != 40 {
		t.Fatalf("pausable: %d items, %v", got, err)
	}

	s, err = OpenStreamName(ctx, c, "flood", nil)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(1600 * time.Millisecond)
	got = 0
	for {
		_, err = StreamRecv(ctx, s)
		if err != nil {
			break
		}
		got++
	}
	if errors.Is(err, io.EOF) {
		_, err = StreamResult(ctx, s)
	}
	if code(err) != CodeTimeout || got > StreamWindow {
		t.Fatalf("flood: %d items, %v", got, err)
	}
}

func TestTCPKeepAliveIsOn(t *testing.T) {
	if KeepAlive.Idle != 30*time.Second || KeepAlive.Count != 3 || !KeepAlive.Enable {
		t.Fatalf("keepalive: %+v", KeepAlive)
	}
}
