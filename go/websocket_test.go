package alligator

// WebSocket transport (SPEC 3.1, PLANUNG WS.4): frames, upgrade, Origin, proxies,
// liveness, closing, backpressure, limits and TLS.

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// wsTestLimits: many test connections from 127.0.0.1 within a second.
var wsTestLimits = Limits{Total: 1024, PerPeer: 64, PerIP: 64, Handshakes: 64, HandshakeRate: 1000}

type wsTestNode struct {
	port  int
	conns chan *RPCConn
}

func startWSNode(t *testing.T, o WSServeOptions, nc NodeConfig) *wsTestNode {
	t.Helper()
	svc := testService(t, nil, nil)
	_, ac := cfgs(t)
	if nc.Accept.Handshake.Seed == nil {
		nc.Accept = ac
	}
	if nc.Limits == (Limits{}) && nc.Gate == nil {
		nc.Limits = wsTestLimits
	}
	n := &wsTestNode{conns: make(chan *RPCConn, 16)}
	nc.OnConn = func(c *RPCConn) { n.conns <- c }
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	n.port = ln.Addr().(*net.TCPAddr).Port
	ctx, cancel := context.WithCancel(context.Background())
	go ServeWS(ctx, ln, svc, nc, o)
	t.Cleanup(func() {
		cancel()
		for {
			select {
			case c := <-n.conns:
				CloseRPC(c)
			default:
				return
			}
		}
	})
	return n
}

func wsMa(t *testing.T, port int, rest string) []byte {
	t.Helper()
	b, err := ParseMultiaddr("/ip4/127.0.0.1/tcp/" + strconv.Itoa(port) + rest)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func dialWSAddr(t *testing.T, port int, rest string) (*RPCConn, error) {
	t.Helper()
	hc, _ := cfgs(t)
	svc := testService(t, nil, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sc, err := DialAddrs(ctx, [][]byte{wsMa(t, port, rest)}, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		return nil, err
	}
	c := ServeRPC(sc, svc, RPCConfig{})
	t.Cleanup(func() { CloseRPC(c) })
	return c, nil
}

func echo(t *testing.T, c *RPCConn, v any) any {
	t.Helper()
	r, err := InvokeName(context.Background(), c, "echo", []any{v})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func nextConn(t *testing.T, n *wsTestNode) *RPCConn {
	t.Helper()
	select {
	case c := <-n.conns:
		return c
	case <-time.After(3 * time.Second):
		t.Fatal("no server connection")
	}
	return nil
}

func TestWSEchoAndPath(t *testing.T) {
	n := startWSNode(t, WSServeOptions{}, NodeConfig{})
	c, err := dialWSAddr(t, n.port, "/ws")
	if err != nil {
		t.Fatal(err)
	}
	if r := echo(t, c, "hi"); r != "hi" {
		t.Fatalf("echo %v", r)
	}
	big := bytes.Repeat([]byte{7}, 60000)
	if r := echo(t, c, big); !bytes.Equal(r.([]byte), big) {
		t.Fatal("large echo")
	}
	if a := nextConn(t, n).SC.Conn.RemoteAddr().(*net.TCPAddr); !a.IP.IsLoopback() {
		t.Fatalf("remote %v", a)
	}
	// a listener with http-path takes only its path
	p := startWSNode(t, WSServeOptions{Path: "/alligator"}, NodeConfig{})
	d, err := dialWSAddr(t, p.port, "/ws/http-path/alligator")
	if err != nil {
		t.Fatal(err)
	}
	if r := echo(t, d, uint64(1)); r != uint64(1) {
		t.Fatalf("echo %v", r)
	}
	if _, err := dialWSAddr(t, p.port, "/ws/http-path/other"); err == nil {
		t.Fatal("other path accepted")
	}
}

// wsPair is a raw client socket and a server-side wsLink whose reader reports into msgs
// and errs.
type wsPair struct {
	raw  net.Conn
	link *wsLink
	msgs chan []byte
	errs chan error
}

func newWSPair(t *testing.T, server bool, timers WSTimers) *wsPair {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	raw, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	s, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	if !server { // the link is the client side
		raw, s = s, raw
	}
	p := &wsPair{raw: raw, link: newWSLink(s, server, nil, nil, timers), msgs: make(chan []byte, 16), errs: make(chan error, 1)}
	t.Cleanup(func() {
		raw.Close()
		p.link.Close()
	})
	go func() {
		for {
			m, err := p.link.ReadMessage()
			if err != nil {
				p.errs <- err
				return
			}
			p.msgs <- m
		}
	}()
	return p
}

func (p *wsPair) wantErr(t *testing.T, what string) error {
	t.Helper()
	select {
	case err := <-p.errs:
		if len(p.msgs) > 0 {
			t.Fatalf("%s: message delivered", what)
		}
		return err
	case <-time.After(3 * time.Second):
		t.Fatalf("%s: no error", what)
	}
	return nil
}

func (p *wsPair) wantMsg(t *testing.T) []byte {
	t.Helper()
	select {
	case m := <-p.msgs:
		return m
	case err := <-p.errs:
		t.Fatalf("error instead of message: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("no message")
	}
	return nil
}

// frame is a frame as a client sends it, with FIN, mask and RSV to choose.
func frame(op byte, payload []byte, fin, mask bool, rsv byte) []byte {
	f := EncodeWSFrame(op, payload, mask)
	if !fin {
		f[0] &= 0x7f
	}
	f[0] |= rsv
	return f
}

func TestWSFrameSizes(t *testing.T) {
	a := newWSPair(t, true, WSTimers{})
	a.raw.Write(frame(2, bytes.Repeat([]byte{1}, 65535), true, true, 0))
	if m := a.wantMsg(t); len(m) != 65535 {
		t.Fatalf("got %d bytes", len(m))
	}
	// 65536 bytes need the 64-bit length: connection error
	b := newWSPair(t, true, WSTimers{})
	b.raw.Write([]byte{0x82, 0xff, 0, 0, 0, 0, 0, 1, 0, 0, 1, 2, 3, 4})
	b.wantErr(t, "65536")
	c := newWSPair(t, true, WSTimers{})
	c.raw.Write(frame(2, nil, true, true, 0))
	c.wantErr(t, "empty")
	d := newWSPair(t, true, WSTimers{})
	d.raw.Write(frame(2, make([]byte, 40000), false, true, 0))
	d.raw.Write(frame(0, make([]byte, 30000), true, true, 0))
	d.wantErr(t, "split too large")
	// parts without bytes are allowed, a message of nothing else is not (IN1)
	e := newWSPair(t, true, WSTimers{})
	e.raw.Write(frame(2, nil, false, true, 0))
	e.raw.Write(bytes.Repeat(frame(0, nil, false, true, 0), 1000))
	e.raw.Write(frame(0, []byte{7, 8}, true, true, 0))
	if m := e.wantMsg(t); !bytes.Equal(m, []byte{7, 8}) {
		t.Fatalf("empty parts: got %x", m)
	}
	e.raw.Write(append(frame(2, nil, false, true, 0), frame(0, nil, true, true, 0)...))
	e.wantErr(t, "only empty parts")
}

func TestWSFrameErrors(t *testing.T) {
	cases := map[string][]byte{
		"text":                       frame(1, []byte("hi"), true, true, 0),
		"rsv":                        frame(2, []byte{1}, true, true, 0x40),
		"opcode 3":                   frame(3, []byte{1}, true, true, 0),
		"opcode 11":                  frame(11, nil, true, true, 0),
		"unmasked to the server":     frame(2, []byte{1}, true, false, 0),
		"control frame split":        frame(9, nil, false, true, 0),
		"continuation without start": frame(0, []byte{1}, true, true, 0),
		"close with 1 byte":          frame(8, []byte{1}, true, true, 0),
	}
	for name, f := range cases {
		p := newWSPair(t, true, WSTimers{})
		p.raw.Write(f)
		if err := p.wantErr(t, name); err == io.EOF {
			t.Fatalf("%s: io.EOF instead of an error", name)
		}
	}
	// a masked frame to the client
	q := newWSPair(t, false, WSTimers{})
	q.raw.Write(EncodeWSFrame(2, []byte{5}, false))
	if m := q.wantMsg(t); !bytes.Equal(m, []byte{5}) {
		t.Fatal("unmasked frame to the client")
	}
	q.raw.Write(EncodeWSFrame(2, []byte{6}, true))
	q.wantErr(t, "masked to the client")
}

func readN(t *testing.T, c net.Conn, n int) []byte {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	b := make([]byte, n)
	if _, err := io.ReadFull(c, b); err != nil {
		t.Fatal(err)
	}
	return b
}

func TestWSSplitMessageWithPing(t *testing.T) {
	p := newWSPair(t, true, WSTimers{})
	p.raw.Write(frame(2, []byte{1, 2}, false, true, 0))
	p.raw.Write(frame(9, []byte{9, 9}, true, true, 0))
	p.raw.Write(frame(0, []byte{3}, false, true, 0))
	p.raw.Write(frame(0, []byte{4}, true, true, 0))
	if m := p.wantMsg(t); !bytes.Equal(m, []byte{1, 2, 3, 4}) {
		t.Fatalf("message %v", m)
	}
	if pong := readN(t, p.raw, 4); !bytes.Equal(pong, []byte{0x8a, 2, 9, 9}) {
		t.Fatalf("pong %v", pong)
	}
	// more than 10 pings per second
	q := newWSPair(t, true, WSTimers{})
	for range 11 {
		q.raw.Write(frame(9, nil, true, true, 0))
	}
	q.wantErr(t, "ping flood")
}

func TestWSPingAndDead(t *testing.T) {
	p := newWSPair(t, true, WSTimers{Idle: 100 * time.Millisecond, Dead: 150 * time.Millisecond})
	if ping := readN(t, p.raw, 2); !bytes.Equal(ping, []byte{0x89, 0}) {
		t.Fatalf("ping %v", ping)
	}
	t0 := time.Now()
	p.wantErr(t, "dead")
	if time.Since(t0) < 100*time.Millisecond {
		t.Fatal("closed before the second period")
	}
	// an answering side stays open; it has a second to answer, for a busy computer
	q := newWSPair(t, true, WSTimers{Idle: 100 * time.Millisecond, Dead: time.Second})
	go func() {
		b := make([]byte, 2)
		for {
			if _, err := io.ReadFull(q.raw, b); err != nil {
				return
			}
			q.raw.Write(frame(10, nil, true, true, 0))
		}
	}()
	select {
	case err := <-q.errs:
		t.Fatalf("closed although answering: %v", err)
	case <-time.After(1500 * time.Millisecond):
	}
}

func TestWSGracefulClose(t *testing.T) {
	n := startWSNode(t, WSServeOptions{}, NodeConfig{})
	c, err := dialWSAddr(t, n.port, "/ws")
	if err != nil {
		t.Fatal(err)
	}
	echo(t, c, "x")
	sc := nextConn(t, n)
	CloseRPCGracefully(c, 2*time.Second)
	select {
	case <-RPCDone(sc):
	case <-time.After(3 * time.Second):
		t.Fatal("server side still open")
	}
	for _, l := range []*wsLink{sc.SC.Conn.(*messageConn).link.(*wsLink), c.SC.Conn.(*messageConn).link.(*wsLink)} {
		l.mu.Lock()
		failed, got := l.failed, l.gotClose
		l.mu.Unlock()
		if failed || !got {
			t.Fatalf("server %v: failed %v, Close received %v", l.server, failed, got)
		}
	}
	// on the frame level: CloseWrite sends Close 1000, the other side answers
	p := newWSPair(t, true, WSTimers{})
	p.link.CloseWrite()
	if f := readN(t, p.raw, 4); !bytes.Equal(f, []byte{0x88, 2, 0x03, 0xe8}) {
		t.Fatalf("close frame %v", f)
	}
	p.raw.Write(frame(8, []byte{0x03, 0xe8}, true, true, 0))
	if err := p.wantErr(t, "end"); err != io.EOF {
		t.Fatalf("end: %v", err)
	}
	p.raw.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := p.raw.Read(make([]byte, 1)); err != io.EOF {
		t.Fatalf("TCP not closed: %v", err)
	}
	// TCP closed without Close frame is a connection error
	q := newWSPair(t, true, WSTimers{})
	q.raw.Close()
	if err := q.wantErr(t, "no close frame"); err == io.EOF {
		t.Fatal("io.EOF without Close frame")
	}
}

func TestWSBackpressure(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	raw, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	s, _ := ln.Accept()
	srv := MessageConn(newWSLink(s, true, nil, nil, WSTimers{}))
	defer srv.Close()
	const count = 300
	msg := frame(2, make([]byte, 60000), true, true, 0)
	wrote := make(chan struct{})
	go func() {
		for range count {
			if _, err := raw.Write(msg); err != nil {
				break
			}
		}
		close(wrote)
	}()
	select {
	case <-wrote:
		t.Fatal("all 18 MB written although the server does not read")
	case <-time.After(300 * time.Millisecond):
	}
	got, _ := io.CopyN(io.Discard, srv, count*60002)
	if got != count*60002 {
		t.Fatalf("read %d bytes", got)
	}
	<-wrote
}

func rawRequest(t *testing.T, port int, head string) (status, text string) {
	t.Helper()
	c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.Write([]byte(head))
	c.SetReadDeadline(time.Now().Add(2 * time.Second))
	var buf []byte
	b := make([]byte, 1024)
	for !bytes.Contains(buf, []byte("\r\n\r\n")) {
		n, err := c.Read(b)
		buf = append(buf, b[:n]...)
		if err != nil {
			if len(buf) == 0 {
				return "closed", ""
			}
			break
		}
	}
	text = string(buf)
	status, _, _ = strings.Cut(text, "\r\n")
	return status, text
}

func upgradeHead(path string, extra ...string) string {
	k := make([]byte, 16)
	rand.Read(k)
	lines := []string{"GET " + path + " HTTP/1.1", "Host: 127.0.0.1", "Upgrade: websocket", "Connection: Upgrade",
		"Sec-WebSocket-Key: " + base64.StdEncoding.EncodeToString(k), "Sec-WebSocket-Version: 13"}
	return strings.Join(append(append(lines, extra...), "", ""), "\r\n")
}

func TestWSUpgradeAnswers(t *testing.T) {
	n := startWSNode(t, WSServeOptions{Path: "/a", Origins: []string{"https://app.example.org"}}, NodeConfig{})
	key := regexp.MustCompile(`Key: .*`)
	pad := make([]string, 64)
	for i := range pad {
		pad[i] = "X-" + strconv.Itoa(i) + ": 1"
	}
	cases := []struct{ name, head, want string }{
		{"ok", upgradeHead("/a"), " 101 "},
		{"query", upgradeHead("/a?x=1"), " 101 "},
		{"other path", upgradeHead("/b"), " 404 "},
		{"no upgrade", "GET /a HTTP/1.1\r\nHost: x\r\n\r\n", " 404 "},
		{"origin rejected", upgradeHead("/a", "Origin: https://evil.example"), " 403 "},
		{"origin allowed", upgradeHead("/a", "Origin: https://app.example.org"), " 101 "},
		{"two origins", upgradeHead("/a", "Origin: https://app.example.org", "Origin: https://app.example.org"), " 400 "},
		{"POST", strings.Replace(upgradeHead("/a"), "GET", "POST", 1), " 400 "},
		{"HTTP/1.0", strings.Replace(upgradeHead("/a"), "HTTP/1.1", "HTTP/1.0", 1), " 400 "},
		{"version 8", strings.Replace(upgradeHead("/a"), "Version: 13", "Version: 8", 1), " 400 "},
		{"short key", key.ReplaceAllString(upgradeHead("/a"), "Key: abc"), " 400 "},
		{"no host", strings.Replace(upgradeHead("/a"), "Host: 127.0.0.1\r\n", "", 1), " 400 "},
		{"keep-alive", strings.Replace(upgradeHead("/a"), "Connection: Upgrade", "Connection: keep-alive", 1), " 400 "},
		{"body", upgradeHead("/a", "Content-Length: 3"), " 400 "},
		{"bytes after the head", upgradeHead("/a") + "xyz", " 400 "},
		{"head over 8 KB", upgradeHead("/a", "X-Pad: "+strings.Repeat("p", 9000)), " 400 "},
		{"more than 64 lines", upgradeHead("/a", pad...), " 400 "},
	}
	for _, c := range cases {
		if status, _ := rawRequest(t, n.port, c.head); !strings.Contains(status, c.want) || !strings.HasPrefix(status, "HTTP/1.1") {
			t.Errorf("%s: %q, want %q", c.name, status, c.want)
		}
	}
	// offered extensions and subprotocols are ignored, the answer names neither
	status, text := rawRequest(t, n.port, upgradeHead("/a", "Sec-WebSocket-Extensions: permessage-deflate", "Sec-WebSocket-Protocol: chat"))
	if !strings.Contains(status, " 101 ") || regexp.MustCompile(`(?i)sec-websocket-(extensions|protocol)|alligator`).MatchString(text) {
		t.Fatalf("answer %q", text)
	}
	// without http-path every path; "*" allows every origin
	anyNode := startWSNode(t, WSServeOptions{Origins: []string{"*"}}, NodeConfig{})
	if status, _ := rawRequest(t, anyNode.port, upgradeHead("/irgendwo", "Origin: https://x.example")); !strings.Contains(status, " 101 ") {
		t.Fatalf("any path: %q", status)
	}
	if WSAcceptKey("dGhlIHNhbXBsZSBub25jZQ==") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatal("accept key")
	}
}

func TestWSUpgradeTimeout(t *testing.T) {
	_, ac := cfgs(t)
	ac.Timeout = 300 * time.Millisecond
	n := startWSNode(t, WSServeOptions{}, NodeConfig{Accept: ac})
	t0 := time.Now()
	if status, _ := rawRequest(t, n.port, "GET / HTTP/1.1\r\nHost: x\r\n"); status != "closed" {
		t.Fatalf("status %q", status)
	}
	if time.Since(t0) > 1500*time.Millisecond {
		t.Fatal("not closed within the handshake time")
	}
}

// dialWSRaw dials with own head lines (e.g. X-Forwarded-For).
func dialWSRaw(t *testing.T, port int, extra ...string) *RPCConn {
	t.Helper()
	hc, _ := cfgs(t)
	svc := testService(t, nil, nil)
	ctx := context.Background()
	sc, err := dialHelloWith(ctx, func(context.Context) (net.Conn, error) {
		c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(port))
		if err != nil {
			return nil, err
		}
		c.Write([]byte(upgradeHead("/", extra...)))
		h, err := readWSHead(c)
		if err != nil {
			return nil, err
		}
		return MessageConn(newWSLink(c, false, h.rest, nil, WSTimers{})), nil
	}, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, svc, RPCConfig{})
	t.Cleanup(func() { CloseRPC(c) })
	echo(t, c, uint64(0))
	return c
}

func TestWSTrustedProxies(t *testing.T) {
	proxies, err := ParseTrustedProxies([]string{"127.0.0.0/8", "::1"})
	if err != nil {
		t.Fatal(err)
	}
	n := startWSNode(t, WSServeOptions{TrustedProxies: proxies}, NodeConfig{})
	want := func(extra []string, addr string) {
		t.Helper()
		dialWSRaw(t, n.port, extra...)
		got := nextConn(t, n)
		a := got.SC.Conn.RemoteAddr()
		if fa, ok := a.(WSForwardedAddr); ok {
			if fa.IP.String() != addr {
				t.Fatalf("forwarded %v, want %s", fa, addr)
			}
			if _, ok := directRemote(got); ok {
				t.Fatal("port known for a forwarded address")
			}
			return
		}
		if addr != "" {
			t.Fatalf("not forwarded: %v", a)
		}
	}
	want([]string{"X-Forwarded-For: 198.51.100.1, 203.0.113.7"}, "203.0.113.7")
	want([]string{`Forwarded: for=192.0.2.1, for="[2001:db8::1]:4711"`}, "2001:db8::1")
	want([]string{"Forwarded: for=192.0.2.9:80;proto=https"}, "192.0.2.9")
	want(nil, "") // without the head the proxy's address
	// a proxy sets one head and passes on the other as the client wrote it (IN8)
	limits := DefaultLimits()
	limits.PerPeer = 100
	n = startWSNode(t, WSServeOptions{TrustedProxies: proxies}, NodeConfig{Limits: limits})
	want([]string{"Forwarded: for=192.0.2.66", "X-Forwarded-For: 203.0.113.7"}, "")
	want([]string{"Forwarded: for=unknown", "X-Forwarded-For: 203.0.113.7"}, "")
	want([]string{"Forwarded: proto=https", "X-Forwarded-For: 203.0.113.7"}, "")
	want([]string{"Forwarded: for=\u00fc\u00fc\u00fc", "X-Forwarded-For: \u00fc"}, "")
	want([]string{"Forwarded: for=203.0.113.7", "X-Forwarded-For: 1.2.3.4, 203.0.113.7"}, "203.0.113.7")
	want([]string{`Forwarded: for="[2001:DB8:0::1]"`, "X-Forwarded-For: 2001:db8::1"}, "2001:db8::1")
	want([]string{"X-Forwarded-For: ::ffff:cb00:7107"}, "203.0.113.7")
	direct := startWSNode(t, WSServeOptions{}, NodeConfig{})
	dialWSRaw(t, direct.port, "X-Forwarded-For: 203.0.113.7")
	if _, ok := nextConn(t, direct).SC.Conn.RemoteAddr().(*net.TCPAddr); !ok {
		t.Fatal("head of an untrusted sender believed")
	}
	if p, _ := ParseTrustedProxies([]string{"::ffff:10.0.0.1"}); !p[0].Contains(netip.MustParseAddr("10.0.0.1")) {
		t.Fatal("mapped address")
	}
}

func TestWSLimitsSharedWithTCP(t *testing.T) {
	gate := NewGate(Limits{Total: 100, PerPeer: 10, PerIP: 1, Handshakes: 10, HandshakeRate: 100})
	n := startWSNode(t, WSServeOptions{}, NodeConfig{Gate: gate})
	_, ac := cfgs(t)
	svc := testService(t, nil, nil)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	tcpConns := make(chan *RPCConn, 4)
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: ac, Gate: gate, OnConn: func(c *RPCConn) { tcpConns <- c }})
	c := dialNode(t, &testNode{addr: ln.Addr().String()}, svc, RPCConfig{})
	echo(t, c, "tcp")
	if _, err := dialWSAddr(t, n.port, "/ws"); err == nil {
		t.Fatal("second connection from the same IP over WebSocket")
	}
	CloseRPC(c)
	CloseRPC(<-tcpConns)
	for end := time.Now().Add(3 * time.Second); ; {
		gate.mu.Lock()
		total := gate.total
		gate.mu.Unlock()
		if total == 0 {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("not released: %d", total)
		}
		time.Sleep(10 * time.Millisecond)
	}
	d, err := dialWSAddr(t, n.port, "/ws")
	if err != nil {
		t.Fatal(err)
	}
	echo(t, d, "ws")
}

// writeTestCert writes a self-signed certificate for 127.0.0.1 and localhost; the pool
// trusts it.
func writeTestCert(t *testing.T, certFile, keyFile string, names ...string) *x509.CertPool {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, _ := rand.Int(rand.Reader, big.NewInt(1<<62))
	tpl := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "localhost"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		DNSNames: append([]string{"localhost"}, names...), IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)},
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true, IsCA: true}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	kb, _ := x509.MarshalECPrivateKey(key)
	os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600)
	os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kb}), 0o600)
	cert, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	return pool
}

func dialWSS(t *testing.T, port int, pool *x509.CertPool) error {
	t.Helper()
	hc, _ := cfgs(t)
	svc := testService(t, nil, nil)
	target, err := WebSocketTarget(wsMa(t, port, "/tls/ws"))
	if err != nil {
		t.Fatal(err)
	}
	sc, err := dialHelloWith(context.Background(), func(context.Context) (net.Conn, error) {
		return DialWS(context.Background(), target, WSDialOptions{RootCAs: pool})
	}, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		return err
	}
	c := ServeRPC(sc, svc, RPCConfig{})
	defer CloseRPC(c)
	if r := echo(t, c, "tls"); r != "tls" {
		t.Fatalf("echo %v", r)
	}
	return nil
}

func TestWSTLS(t *testing.T) {
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	pool := writeTestCert(t, certFile, keyFile)
	n := startWSNode(t, WSServeOptions{TLS: &WSTLSFiles{Cert: certFile, Key: keyFile}}, NodeConfig{})
	if err := dialWSS(t, n.port, pool); err != nil {
		t.Fatal(err)
	}
	// without the test CA the certificate is not trusted, and there is no switch to skip the check
	if _, err := dialWSAddr(t, n.port, "/tls/ws"); err == nil {
		t.Fatal("untrusted certificate accepted")
	}
	// plain /ws against a TLS listener fails too
	if _, err := dialWSAddr(t, n.port, "/ws"); err == nil {
		t.Fatal("/ws against TLS")
	}
	// new files are loaded without restart, also with the old modification time: a copy can
	// keep it and its steps are coarse (PLANUNG ZBB6)
	oldCert, _ := os.Stat(certFile)
	oldKey, _ := os.Stat(keyFile)
	pool2 := writeTestCert(t, certFile, keyFile)
	os.Chtimes(certFile, oldCert.ModTime(), oldCert.ModTime())
	os.Chtimes(keyFile, oldKey.ModTime(), oldKey.ModTime())
	if err := dialWSS(t, n.port, pool2); err != nil {
		t.Fatalf("new certificate: %v", err)
	}
	if err := dialWSS(t, n.port, pool); err == nil {
		t.Fatal("old certificate still served")
	}
	// half written (only the certificate is new): the old pair stays (PLANUNG WSB11)
	key3 := filepath.Join(dir, "key3.pem")
	pool3 := writeTestCert(t, certFile, key3)
	if err := dialWSS(t, n.port, pool2); err != nil {
		t.Fatalf("half written pair taken: %v", err)
	}
	k3, _ := os.ReadFile(key3)
	os.WriteFile(keyFile, k3, 0o600)
	if err := dialWSS(t, n.port, pool3); err != nil {
		t.Fatalf("complete pair not taken: %v", err)
	}
}

func TestRunNodeWebSocket(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat("02", 32)+"\n"), 0o600)
	os.Mkdir(filepath.Join(dir, "tls"), 0o700)
	pool := writeTestCert(t, filepath.Join(dir, "tls", "cert.pem"), filepath.Join(dir, "tls", "key.pem"))
	cfg, _ := json.Marshal(map[string]any{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
		"listen": []string{"/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0/ws/http-path/alligator", "/ip4/127.0.0.1/tcp/0/wss"},
		"ws":     map[string]any{"tls": map[string]any{"cert": "tls/cert.pem", "key": "tls/key.pem"}}, "mdns": false, "local": false})
	os.WriteFile(filepath.Join(dir, "node.json"), cfg, 0o600)
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseNode(n)
	if len(n.Addresses) != 1 || len(n.WebSockets) != 2 {
		t.Fatalf("addresses %v, websockets %v", n.Addresses, n.WebSockets)
	}
	if !regexp.MustCompile(`^ws://127\.0\.0\.1:\d+/alligator$`).MatchString(n.WebSockets[0]) ||
		!regexp.MustCompile(`^wss://127\.0\.0\.1:\d+/$`).MatchString(n.WebSockets[1]) {
		t.Fatalf("websockets %v", n.WebSockets)
	}
	port := func(u string) int {
		p, _ := strconv.Atoi(regexp.MustCompile(`:(\d+)/`).FindStringSubmatch(u)[1])
		return p
	}
	hc, _ := cfgs(t)
	sc, err := DialAddrs(context.Background(), [][]byte{wsMa(t, port(n.WebSockets[0]), "/ws/http-path/alligator")}, hc, Hello{})
	if err != nil {
		t.Fatal(err)
	}
	sc.Conn.Close()
	target, _ := WebSocketTarget(wsMa(t, port(n.WebSockets[1]), "/tls/ws"))
	sc, err = dialHelloWith(context.Background(), func(context.Context) (net.Conn, error) {
		return DialWS(context.Background(), target, WSDialOptions{RootCAs: pool})
	}, hc, Hello{})
	if err != nil {
		t.Fatal(err)
	}
	sc.Conn.Close()
	// a WebSocket listen entry comes into the own record like a TCP one (WSB4 lifted)
	if len(n.Setup.WSListen) != 2 {
		t.Fatalf("WSListen %v", n.Setup.WSListen)
	}
}
