package wire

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
	conns chan *RPCConn
	stop  context.CancelFunc
}

func testService(t *testing.T, block chan struct{}, started chan struct{}) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) {
			if len(c.Args) != 1 {
				return nil, NewCallError(CodeBadRequest, "ein Argument")
			}
			return c.Args[0], nil
		}, Describe: map[string]any{"desc": "gibt das Argument zurück"}},
		{Name: "fail", ID: 9, Handler: func(_ context.Context, c Request) (any, error) {
			switch c.Args[0] {
			case "app":
				return nil, NewCallError(1001, "kein Platz")
			case "600":
				return nil, NewCallError(600, "unzulässig")
			case "panic":
				panic("x")
			case "nan":
				return func() {}, nil
			}
			return nil, errors.New("geheimes Detail")
		}},
		{Name: "block", ID: 10, Handler: func(ctx context.Context, c Request) (any, error) {
			if started != nil {
				started <- struct{}{}
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-block:
				return "frei", nil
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
	sc, err := DialHello(context.Background(), "tcp", n.addr, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, rpc)
	t.Cleanup(func() { CloseRPC(c) })
	return c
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
		t.Fatalf("Manifest nicht im Cache")
	}
	r, err := Invoke(ctx, c, 8, []any{map[any]any{"a": []any{uint64(1), 1.5, nil}}})
	if err != nil || r.(map[any]any)["a"].([]any)[1] != 1.5 {
		t.Fatalf("echo mit Map: %v %v", r, err)
	}
	d, err := Describe(ctx, c)
	if err != nil || d.(map[any]any)["echo"].(map[any]any)["desc"] != "gibt das Argument zurück" {
		t.Fatalf("$describe: %v %v", d, err)
	}
	if _, err := InvokeName(ctx, c, "gibtsnicht", nil); code(err) != CodeNotFound {
		t.Fatalf("unbekannter Name: %v", err)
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
		{MethodToken, []any{make([]byte, 16)}, CodeNotFound, ""}, // unbekannte token-ref
		{MethodToken, nil, CodeBadRequest, "token-ref erwartet"},
		{7, nil, CodeNotFound, ""},
		{MethodManifest, []any{"x"}, CodeBadRequest, ""},
		{8, nil, CodeBadRequest, "ein Argument"},
		{9, []any{"app"}, 1001, "kein Platz"},
		{9, []any{"600"}, CodeInternal, ""},
		{9, []any{"other"}, CodeInternal, ""},
		{9, []any{"panic"}, CodeInternal, ""},
		{9, []any{"nan"}, CodeInternal, ""},
	}
	for _, x := range cases {
		_, err := Invoke(ctx, c, x.method, x.args)
		var ce *CallError
		if !errors.As(err, &ce) || ce.Code != x.want || ce.Message != x.msg {
			t.Errorf("Methode %d %v: %v, erwartet %d %q", x.method, x.args, err, x.want, x.msg)
		}
	}
	if r, err := Invoke(ctx, c, 8, []any{"noch da"}); err != nil || r != "noch da" {
		t.Fatalf("Verbindung nach Fehlern: %v", err)
	}
}

func TestRPCResponderWaitsForInitiator(t *testing.T) {
	svc := testService(t, nil, nil)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	s := <-n.conns
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := Invoke(ctx, s, 8, []any{"zu früh"}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Responder durfte vor der ersten Nachricht senden: %v", err)
	}
	if _, err := Invoke(context.Background(), c, 8, []any{"x"}); err != nil {
		t.Fatal(err)
	}
	r, err := Invoke(context.Background(), s, 8, []any{"jetzt"})
	if err != nil || r != "jetzt" {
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
		t.Fatalf("erwartet 429, bekommen %v", err)
	}
	close(block)
	wg.Wait()
	for i := 0; i < 2; i++ {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	if _, err := Invoke(context.Background(), c, 8, []any{"x"}); err != nil {
		t.Fatalf("nach 429: %v", err)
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
		t.Fatalf("Abbruch: %v", err)
	}
	// Die ID bleibt belegt, bis ERROR 499 der Gegenseite da ist (B1).
	deadline := time.Now().Add(2 * time.Second)
	for {
		c.mu.Lock()
		n := len(c.out)
		c.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("ID nach Abbruch nicht freigegeben")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if r, err := Invoke(context.Background(), c, 8, []any{"x"}); err != nil || r != "x" {
		t.Fatalf("nach Abbruch: %v", err)
	}
}

// rawPeer verbindet sich und spricht Frames direkt.
func rawPeer(t *testing.T, n *testNode) *SecureConn {
	t.Helper()
	hc, _ := cfgs(t)
	sc, err := DialHello(context.Background(), "tcp", n.addr, hc, Hello{ManifestHash: make([]byte, HashSize)})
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
		t.Fatal("Verbindung nicht geschlossen")
	}
}

func TestRPCRawFrames(t *testing.T) {
	svc := testService(t, make(chan struct{}), nil)
	n := startNode(t, svc, RPCConfig{}, Limits{})

	sc := rawPeer(t, n)
	// echo("hi") mit genau den Bytes aus SPEC 6.2
	b, _ := EncodeFrames(Frame{Type: FrameCall, ID: 5, Method: 8, Args: []any{"hi"}})
	if len(b) != 8 {
		t.Fatalf("CALL %d Byte", len(b))
	}
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 5, Method: 8, Args: []any{"hi"}})
	if f := recvFrame(t, sc); f.Type != FrameDone || f.ID != 5 || f.Value != "hi" {
		t.Fatalf("DONE erwartet: %+v", f)
	}
	// Abbruch: ERROR vom Aufrufer → ERROR 499; danach darf die ID neu vergeben werden.
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}})
	sendFrames(t, sc, Frame{Type: FrameError, ID: 1, Code: CodeCanceled})
	if f := recvFrame(t, sc); f.Type != FrameError || f.ID != 1 || f.Code != CodeCanceled {
		t.Fatalf("ERROR 499 erwartet: %+v", f)
	}
	// ITEM zu einem kind-0-Aufruf → ERROR 400
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}})
	sendFrames(t, sc, Frame{Type: FrameItem, ID: 1, Value: "x", HasValue: true})
	if f := recvFrame(t, sc); f.Type != FrameError || f.ID != 1 || f.Code != CodeBadRequest {
		t.Fatalf("ERROR 400 erwartet: %+v", f)
	}
	// Frames zu unbekannten IDs, CREDIT, PAD, NOTIFY werden ignoriert
	sendFrames(t, sc, Frame{Type: FrameDone, ID: 77}, Frame{Type: FrameCredit, ID: 3, N: 8},
		Frame{Type: FramePad, Pad: make([]byte, 10)}, Frame{Type: FrameNotify, Method: 8, Args: []any{}},
		Frame{Type: FrameCall, ID: 3, Method: 8, Args: []any{"weiter"}})
	if f := recvFrame(t, sc); f.Type != FrameDone || f.Value != "weiter" {
		t.Fatalf("nach ignorierten Frames: %+v", f)
	}

	// Verbindungsfehler (SPEC 5.1)
	sc = rawPeer(t, n)
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 2, Method: 8, Args: []any{"x"}}) // falsche Parität
	expectClosed(t, sc)

	sc = rawPeer(t, n)
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}}, Frame{Type: FrameCall, ID: 1, Method: 10, Args: []any{}})
	expectClosed(t, sc)

	sc = rawPeer(t, n)
	Send(sc, []byte{0x84, 0x01}) // abgeschnittenes CBOR
	expectClosed(t, sc)
}

func TestRPCReceivedCodesAndConnectionLoss(t *testing.T) {
	// Ein roher Server antwortet mit unzulässigen Codes und bricht dann die Verbindung ab.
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
			t.Errorf("erwartet %d, bekommen %v", want, err)
		}
	}
	<-RPCDone(c)
	if _, err := Invoke(context.Background(), c, 8, nil); code(err) != CodeConnectionLost {
		t.Errorf("nach Verbindungsende: %v", err)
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
		t.Fatal("Idle-Timeout greift nicht")
	}
}

func TestGateLimits(t *testing.T) {
	g := NewGate(Limits{Total: 3, PerPeer: 1, PerIP: 2, Handshakes: 3, HandshakeRate: 100})
	ip1 := &net.TCPAddr{IP: net.ParseIP("192.0.2.1")}
	ip2 := &net.TCPAddr{IP: net.ParseIP("2001:db8::1")}
	ip2b := &net.TCPAddr{IP: net.ParseIP("2001:db8::ffff")} // gleiches /64
	a1, ok1 := AdmitConn(g, ip1)
	_, ok2 := AdmitConn(g, ip1)
	if _, ok := AdmitConn(g, ip1); !ok1 || !ok2 || ok {
		t.Fatal("Grenze pro IPv4-Adresse")
	}
	a3, ok3 := AdmitConn(g, ip2)
	if _, ok := AdmitConn(g, ip2b); !ok3 || ok {
		t.Fatal("Grenze insgesamt bzw. pro /64")
	}
	ReleaseConn(g, a1)
	ReleaseConn(g, a1) // zweimal freigeben schadet nicht
	a4, ok := AdmitConn(g, ip2b)
	if !ok {
		t.Fatal("nach Freigabe")
	}
	p := mustID(t, seedOf(1)).PeerID
	if !AdmitPeer(g, a3, p) || AdmitPeer(g, a4, p) {
		t.Fatal("Grenze pro Peer-ID")
	}
	ReleaseConn(g, a3)
	if !AdmitPeer(g, a4, p) {
		t.Fatal("Peer nach Freigabe")
	}

	// Handshakes pro IP und Sekunde
	now := time.Unix(1000, 0)
	g = NewGate(Limits{Total: 100, PerPeer: 4, PerIP: 100, Handshakes: 100, HandshakeRate: 2})
	g.now = func() time.Time { return now }
	for i := 0; i < 2; i++ {
		a, ok := AdmitConn(g, ip1)
		if !ok {
			t.Fatal("Rate zu früh")
		}
		HandshakeDone(g, a)
	}
	if _, ok := AdmitConn(g, ip1); ok {
		t.Fatal("Rate pro IP greift nicht")
	}
	now = now.Add(time.Second)
	if _, ok := AdmitConn(g, ip1); !ok {
		t.Fatal("Rate nach einer Sekunde")
	}
	// laufende Handshakes
	g = NewGate(Limits{Total: 100, PerPeer: 4, PerIP: 100, Handshakes: 1, HandshakeRate: 100})
	a, _ := AdmitConn(g, ip1)
	if _, ok := AdmitConn(g, ip2); ok {
		t.Fatal("Grenze laufender Handshakes")
	}
	HandshakeDone(g, a)
	if _, ok := AdmitConn(g, ip2); !ok {
		t.Fatal("nach Handshake-Ende")
	}
}

func TestListenerPerPeerLimit(t *testing.T) {
	svc := testService(t, nil, nil)
	l := DefaultLimits()
	l.PerPeer = 1
	n := startNode(t, svc, RPCConfig{}, l)
	dialNode(t, n, svc, RPCConfig{})
	hc, _ := cfgs(t)
	if _, err := DialHello(context.Background(), "tcp", n.addr, hc, Hello{ManifestHash: svc.ManifestHash}); !errors.Is(err, ErrHandshake) {
		t.Fatalf("zweite Verbindung desselben Peers: %v", err)
	}
}

func TestTruncateUTF8(t *testing.T) {
	s := strings.Repeat("ü", 600) // 1200 Byte
	got := truncateUTF8(s, errorMessageMaxSize)
	if len(got) != 1024 || !utf8.ValidString(got) {
		t.Fatalf("%d Byte, gültig %v", len(got), utf8.ValidString(got))
	}
	if got := truncateUTF8("a"+strings.Repeat("ü", 600), 1024); len(got) != 1023 || !utf8.ValidString(got) {
		t.Fatalf("an Zeichengrenze: %d Byte", len(got))
	}
	if truncateUTF8("kurz", 1024) != "kurz" {
		t.Fatal("kurz")
	}
}

// Mehr eigene Aufrufe als MaxOutbound warten, statt beim Gegenüber 429 auszulösen (SPEC 6.5).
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
		t.Fatal("dritter Aufruf läuft, obwohl nur 2 offen sein dürfen")
	case err := <-errs:
		t.Fatalf("dritter Aufruf beendet: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(block)
	for range 3 {
		if err := <-errs; err != nil {
			t.Fatalf("Aufruf: %v", err)
		}
	}
}
