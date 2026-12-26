package alligator

import (
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

type testNode struct {
	addr  string
	quic  *QUICEndpoint // with testOverQUIC, instead of addr
	from  *QUICEndpoint // who dials there
	conns chan *RPCConn
	stop  context.CancelFunc
}

func testService(t *testing.T, block chan struct{}, started chan struct{}) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) {
			if len(c.Args) != 1 {
				return nil, NewCallError(CodeBadRequest, "one argument")
			}
			return c.Args[0], nil
		}, Describe: map[string]any{"desc": "returns the argument"}},
		{Name: "fail", ID: 9, Handler: func(_ context.Context, c Request) (any, error) {
			switch c.Args[0] {
			case "app":
				return nil, NewCallError(1001, "no space")
			case "600":
				return nil, NewCallError(600, "not allowed")
			case "panic":
				panic("x")
			case "nan":
				return func() {}, nil
			}
			return nil, errors.New("secret detail")
		}},
		{Name: "block", ID: 10, Handler: func(ctx context.Context, c Request) (any, error) {
			if started != nil {
				started <- struct{}{}
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-block:
				return "free", nil
			}
		}},
		{Name: "whoami", ID: 11, Handler: func(_ context.Context, c Request) (any, error) {
			return []byte(c.Peer), nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func startNode(t *testing.T, svc *Service, rpc RPCConfig, limits Limits) *testNode {
	t.Helper()
	_, ac := cfgs(t)
	if testOverQUIC {
		return startQUICNode(t, svc, NodeConfig{Accept: ac, RPC: rpc, Limits: limits})
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	n := &testNode{addr: ln.Addr().String(), conns: make(chan *RPCConn, 16), stop: cancel}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: ac, RPC: rpc, Limits: limits, OnConn: func(c *RPCConn) { n.conns <- c }})
	t.Cleanup(cancel)
	return n
}

func dialNode(t *testing.T, n *testNode, svc *Service, rpc RPCConfig) *RPCConn {
	t.Helper()
	hc, _ := cfgs(t)
	sc, err := dialTest(context.Background(), n, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, rpc)
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

// accepted returns the other end of c, a connection of dialNode over which nothing has gone out: an empty
// message, as a pool sends it, makes it count there (SPEC 4).
func accepted(n *testNode, c *RPCConn) *RPCConn {
	send(c, c.lane, Frame{Type: FramePad})
	return <-n.conns
}

func code(err error) uint64 {
	var ce *CallError
	if errors.As(err, &ce) {
		return ce.Code
	}
	return 0
}

func TestRPCEchoAndManifest(t *testing.T) {
	svc := testService(t, nil, nil)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	cache := NewManifestCache(0)
	c := dialNode(t, n, svc, RPCConfig{Cache: cache})
	ctx := context.Background()
	for i := 0; i < 3; i++ {
		r, err := InvokeName(ctx, c, "echo", []any{"hi"})
		if err != nil || r != "hi" {
			t.Fatalf("echo: %v %v", r, err)
		}
	}
	if CacheLen(cache) != 1 {
		t.Fatalf("manifest not in cache")
	}
	r, err := Invoke(ctx, c, 8, []any{map[any]any{"a": []any{uint64(1), 1.5, nil}}})
	if err != nil || r.(map[any]any)["a"].([]any)[1] != 1.5 {
		t.Fatalf("echo with map: %v %v", r, err)
	}
	d, err := Describe(ctx, c)
	if err != nil || d.(map[any]any)["echo"].(map[any]any)["desc"] != "returns the argument" {
		t.Fatalf("$describe: %v %v", d, err)
	}
	if _, err := InvokeName(ctx, c, "doesnotexist", nil); code(err) != CodeNotFound {
		t.Fatalf("unknown name: %v", err)
	}
	who, err := InvokeName(ctx, c, "whoami", nil)
	if err != nil || PeerID(who.([]byte)) != mustID(t, seedOf(1)).PeerID {
		t.Fatalf("whoami: %v", err)
	}
}

func TestRPCErrorCodes(t *testing.T) {
	svc := testService(t, nil, nil)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx := context.Background()
	cases := []struct {
		method uint64
		args   []any
		want   uint64
		msg    string
	}{
		{99, nil, CodeNotFound, ""},
		{MethodToken, []any{make([]byte, 16)}, CodeNotFound, ""}, // unknown token-ref
		{MethodToken, nil, CodeBadRequest, "token-ref expected"},
		{7, nil, CodeNotFound, ""},
		{MethodManifest, []any{"x"}, CodeBadRequest, ""},
		{8, nil, CodeBadRequest, "one argument"},
		{9, []any{"app"}, 1001, "no space"},
		{9, []any{"600"}, CodeInternal, ""},
		{9, []any{"other"}, CodeInternal, ""},
		{9, []any{"panic"}, CodeInternal, ""},
		{9, []any{"nan"}, CodeInternal, ""},
	}
	for _, x := range cases {
		_, err := Invoke(ctx, c, x.method, x.args)
		var ce *CallError
		if !errors.As(err, &ce) || ce.Code != x.want || ce.Message != x.msg {
			t.Errorf("method %d %v: %v, expected %d %q", x.method, x.args, err, x.want, x.msg)
		}
	}
	if r, err := Invoke(ctx, c, 8, []any{"still there"}); err != nil || r != "still there" {
		t.Fatalf("connection after errors: %v", err)
	}
}

func TestRPCResponderWaitsForInitiator(t *testing.T) {
	svc := testService(t, nil, nil)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	select {
	case <-n.conns:
		t.Fatal("somebody hears of a connection before its first message")
	case <-time.After(100 * time.Millisecond):
	}
	if _, err := Invoke(context.Background(), c, 8, []any{"x"}); err != nil {
		t.Fatal(err)
	}
	r, err := Invoke(context.Background(), <-n.conns, 8, []any{"now"})
	if err != nil || r != "now" {
		t.Fatalf("Responder → Initiator: %v %v", r, err)
	}
}

func TestRPCTooManyInbound(t *testing.T) {
	block := make(chan struct{})
	started := make(chan struct{}, 8)
	svc := testService(t, block, started)
	n := startNode(t, svc, RPCConfig{MaxInbound: 2}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := Invoke(context.Background(), c, 10, nil)
			results <- err
		}()
	}
	<-started
	<-started
	if _, err := Invoke(context.Background(), c, 8, []any{"x"}); code(err) != CodeTooMany {
		t.Fatalf("expected 429, got %v", err)
	}
	close(block)
	wg.Wait()
	for i := 0; i < 2; i++ {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	if _, err := Invoke(context.Background(), c, 8, []any{"x"}); err != nil {
		t.Fatalf("after 429: %v", err)
	}
}

func TestRPCCancel(t *testing.T) {
	started := make(chan struct{}, 1)
	svc := testService(t, make(chan struct{}), started)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx, cancel := context.WithCancel(context.Background())
	go func() { <-started; cancel() }()
	if _, err := Invoke(ctx, c, 10, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel: %v", err)
	}
	// The ID stays taken until ERROR 499 from the other side has arrived (B1).
	deadline := time.Now().Add(2 * time.Second)
	for {
		c.mu.Lock()
		n := len(c.out)
		c.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("ID not released after cancel")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if r, err := Invoke(context.Background(), c, 8, []any{"x"}); err != nil || r != "x" {
		t.Fatalf("after cancel: %v", err)
	}
}

// rawPeer connects and speaks frames directly.
func rawPeer(t *testing.T, n *testNode) *SecureConn {
	t.Helper()
	hc, _ := cfgs(t)
	sc, err := dialTest(context.Background(), n, hc, Hello{ManifestHash: make([]byte, HashSize)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sc.Conn.Close() })
	return sc
}

func sendFrames(t *testing.T, sc *SecureConn, frames ...Frame) {
	t.Helper()
	b, err := EncodeFrames(frames...)
	if err != nil {
		t.Fatal(err)
	}
	if err := Send(sc, b); err != nil {
		t.Fatal(err)
	}
}

func recvFrame(t *testing.T, sc *SecureConn) Frame {
	t.Helper()
	sc.Conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	m, err := Recv(sc)
	if err != nil {
		t.Fatalf("Recv: %v", err)
	}
	fs, err := DecodeFrames(m)
	if err != nil || len(fs) != 1 {
		t.Fatalf("Frames: %v", err)
	}
	return fs[0]
}

func expectClosed(t *testing.T, sc *SecureConn) {
	t.Helper()
	sc.Conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := Recv(sc); err == nil {
		t.Fatal("connection not closed")
	}
}

func TestRPCRawFrames(t *testing.T) {
	svc := testService(t, make(chan struct{}), nil)
	n := startNode(t, svc, RPCConfig{}, Limits{})

	sc := rawPeer(t, n)
	// echo("hi") with exactly the bytes from SPEC 6.2
	b, _ := EncodeFrames(Frame{Type: FrameCall, ID: 5, Method: 8, Args: []any{"hi"}})
	if len(b) != 8 {
		t.Fatalf("CALL %d bytes", len(b))
	}
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 5, Method: 8, Args: []any{"hi"}})
	if f := recvFrame(t, sc); f.Type != FrameDone || f.ID != 5 || f.Value != "hi" {
		t.Fatalf("DONE expected: %+v", f)
	}
	// Cancel: ERROR from the caller → ERROR 499; afterwards the ID may be reassigned.
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}})
	sendFrames(t, sc, Frame{Type: FrameError, ID: 1, Code: CodeCanceled})
	if f := recvFrame(t, sc); f.Type != FrameError || f.ID != 1 || f.Code != CodeCanceled {
		t.Fatalf("ERROR 499 expected: %+v", f)
	}
	// ITEM for a kind 0 call → ERROR 400
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}})
	sendFrames(t, sc, Frame{Type: FrameItem, ID: 1, Value: "x", HasValue: true})
	if f := recvFrame(t, sc); f.Type != FrameError || f.ID != 1 || f.Code != CodeBadRequest {
		t.Fatalf("ERROR 400 expected: %+v", f)
	}
	// Frames for unknown IDs, CREDIT, PAD, NOTIFY are ignored
	sendFrames(t, sc, Frame{Type: FrameDone, ID: 77}, Frame{Type: FrameCredit, ID: 3, N: 8},
		Frame{Type: FramePad, Pad: make([]byte, 10)}, Frame{Type: FrameNotify, Method: 8, Args: []any{}},
		Frame{Type: FrameCall, ID: 3, Method: 8, Args: []any{"continue"}})
	if f := recvFrame(t, sc); f.Type != FrameDone || f.Value != "continue" {
		t.Fatalf("after ignored frames: %+v", f)
	}

	// connection error (SPEC 5.1)
	sc = rawPeer(t, n)
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 2, Method: 8, Args: []any{"x"}}) // wrong parity
	expectClosed(t, sc)

	sc = rawPeer(t, n)
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}}, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}})
	expectClosed(t, sc)

	sc = rawPeer(t, n)
	Send(sc, []byte{0x84, 0x01}) // truncated CBOR
	expectClosed(t, sc)
}

func TestRPCReceivedCodesAndConnectionLoss(t *testing.T) {
	// A raw server answers with disallowed codes and then drops the connection.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	hc, ac := cfgs(t)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		sc, err := AcceptHello(conn, ac, Hello{ManifestHash: make([]byte, HashSize)}, nil)
		if err != nil {
			return
		}
		for i := 0; ; i++ {
			m, err := Recv(sc)
			if err != nil {
				return
			}
			fs, _ := DecodeFrames(m)
			codes := []uint64{200, 502, 999, 1000}
			if i < len(codes) {
				b, _ := EncodeFrames(Frame{Type: FrameError, ID: fs[0].ID, Code: codes[i]})
				Send(sc, b)
			} else {
				sc.Conn.Close()
				return
			}
		}
	}()
	sc, err := DialHello(context.Background(), "tcp", ln.Addr().String(), hc, Hello{ManifestHash: make([]byte, HashSize)})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, nil, RPCConfig{})
	for _, want := range []uint64{500, 500, 500, 1000, CodeConnectionLost} {
		if _, err := Invoke(context.Background(), c, 8, nil); code(err) != want {
			t.Errorf("expected %d, got %v", want, err)
		}
	}
	<-RPCDone(c)
	if _, err := Invoke(context.Background(), c, 8, nil); code(err) != CodeConnectionLost {
		t.Errorf("after end of connection: %v", err)
	}
}

func TestRPCIdleTimeout(t *testing.T) {
	svc := testService(t, nil, nil)
	n := startNode(t, svc, RPCConfig{IdleTimeout: 80 * time.Millisecond}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{IdleTimeout: -1})
	if _, err := Invoke(context.Background(), c, 8, []any{"x"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-RPCDone(c):
	case <-time.After(2 * time.Second):
		t.Fatal("idle timeout does not apply")
	}
}

func TestGateLimits(t *testing.T) {
	g := NewGate(Limits{Total: 3, PerPeer: 1, PerIP: 2, Handshakes: 3, HandshakeRate: 100})
	ip1 := &net.TCPAddr{IP: net.ParseIP("192.0.2.1")}
	ip2 := &net.TCPAddr{IP: net.ParseIP("2001:db8::1")}
	ip2b := &net.TCPAddr{IP: net.ParseIP("2001:db8::ffff")} // same /64
	a1, ok1 := AdmitConn(g, ip1)
	_, ok2 := AdmitConn(g, ip1)
	if _, ok := AdmitConn(g, ip1); !ok1 || !ok2 || ok {
		t.Fatal("limit per IPv4 address")
	}
	a3, ok3 := AdmitConn(g, ip2)
	if _, ok := AdmitConn(g, ip2b); !ok3 || ok {
		t.Fatal("limit in total or per /64")
	}
	ReleaseConn(g, a1)
	ReleaseConn(g, a1) // releasing twice does no harm
	a4, ok := AdmitConn(g, ip2b)
	if !ok {
		t.Fatal("after release")
	}
	p := mustID(t, seedOf(1)).PeerID
	if !AdmitPeer(g, a3, p) || AdmitPeer(g, a4, p) {
		t.Fatal("limit per peer ID")
	}
	ReleaseConn(g, a3)
	if AdmitPeer(g, a3, p) {
		t.Fatal("one that is gone counts")
	}
	if !AdmitPeer(g, a4, p) {
		t.Fatal("peer after release")
	}

	// handshakes per IP and second
	now := time.Unix(1000, 0)
	g = NewGate(Limits{Total: 100, PerPeer: 4, PerIP: 100, Handshakes: 100, HandshakeRate: 2})
	g.now = func() time.Time { return now }
	for i := 0; i < 2; i++ {
		a, ok := AdmitConn(g, ip1)
		if !ok {
			t.Fatal("rate too early")
		}
		HandshakeDone(g, a)
	}
	if _, ok := AdmitConn(g, ip1); ok {
		t.Fatal("rate per IP does not apply")
	}
	now = now.Add(time.Second)
	if _, ok := AdmitConn(g, ip1); !ok {
		t.Fatal("rate after one second")
	}
	// running handshakes
	g = NewGate(Limits{Total: 100, PerPeer: 4, PerIP: 100, Handshakes: 1, HandshakeRate: 100})
	a, _ := AdmitConn(g, ip1)
	if _, ok := AdmitConn(g, ip2); ok {
		t.Fatal("limit of running handshakes")
	}
	wantEqual(t, "why", RejectReason(g, ip2), "handshakes")
	HandshakeDone(g, a)
	if _, ok := AdmitConn(g, ip2); !ok {
		t.Fatal("after handshake end")
	}
	// what the audit log says, also while the table of handshakes is full
	g = NewGate(Limits{Total: 100, PerPeer: 4, PerIP: 2, Handshakes: 2, HandshakeRate: 100})
	for range 2 {
		AdmitConn(g, ip1)
	}
	_, ok = AdmitConn(g, ip1)
	wantEqual(t, "per IP", []any{ok, RejectReason(g, ip1)}, []any{false, "ip"})
	g = NewGate(Limits{Total: 100, PerPeer: 4, PerIP: 100, Handshakes: 2, HandshakeRate: 2})
	for range 2 {
		AdmitConn(g, ip1)
	}
	_, ok = AdmitConn(g, ip1)
	wantEqual(t, "rate", []any{ok, RejectReason(g, ip1)}, []any{false, "rate"})
}

func TestListenerPerPeerLimit(t *testing.T) {
	svc := testService(t, nil, nil)
	l := DefaultLimits()
	l.PerPeer = 1
	n := startNode(t, svc, RPCConfig{}, l)
	accepted(n, dialNode(t, n, svc, RPCConfig{}))
	hc, _ := cfgs(t)
	if _, err := dialTest(context.Background(), n, hc, Hello{ManifestHash: svc.ManifestHash}); !errors.Is(err, ErrHandshake) {
		t.Fatalf("second connection of the same peer: %v", err)
	}
}

func TestTruncateUTF8(t *testing.T) {
	s := strings.Repeat("ü", 600) // 1200 bytes
	got := truncateUTF8(s, errorMessageMaxSize)
	if len(got) != 1024 || !utf8.ValidString(got) {
		t.Fatalf("%d bytes, valid %v", len(got), utf8.ValidString(got))
	}
	if got := truncateUTF8("a"+strings.Repeat("ü", 600), 1024); len(got) != 1023 || !utf8.ValidString(got) {
		t.Fatalf("at character boundary: %d bytes", len(got))
	}
	if truncateUTF8("short", 1024) != "short" {
		t.Fatal("short")
	}
}

// More own calls than MaxOutbound wait instead of triggering 429 at the counterpart (SPEC 6.5).
func TestRPCOutboundLimit(t *testing.T) {
	block := make(chan struct{})
	started := make(chan struct{}, 8)
	svc := testService(t, block, started)
	n := startNode(t, svc, RPCConfig{MaxInbound: 2}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{MaxOutbound: 2})
	errs := make(chan error, 3)
	for range 3 {
		go func() {
			_, err := Invoke(context.Background(), c, 10, nil)
			errs <- err
		}()
	}
	<-started
	<-started
	select {
	case <-started:
		t.Fatal("third call runs although only 2 may be open")
	case err := <-errs:
		t.Fatalf("third call finished: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(block)
	for range 3 {
		if err := <-errs; err != nil {
			t.Fatalf("call: %v", err)
		}
	}
}
