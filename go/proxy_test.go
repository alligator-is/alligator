package alligator

// HTTP proxy for outgoing connections (SPEC 3.1, PLANUNG WS.7b): choice of the proxy,
// NO_PROXY, CONNECT for TCP, /ws and /tls/ws, refusal as a clear error.

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"
)

func TestNoProxyMatch(t *testing.T) {
	cases := []struct {
		list, host string
		port       int
		want       bool
	}{
		{"*", "example.org", 443, true},
		{"example.org", "example.org", 443, true},
		{"example.org", "a.example.org", 443, true},
		{"example.org", "badexample.org", 443, false},
		{".example.org", "example.org", 443, false},
		{".example.org", "a.example.org", 443, true},
		{"Example.ORG", "example.org.", 443, true},
		{"example.org:8443", "example.org", 443, false},
		{"example.org:443", "example.org", 443, true},
		{"10.0.0.0/8", "10.1.2.3", 443, true},
		{"10.0.0.0/8", "11.1.2.3", 443, false},
		{"192.0.2.1", "192.0.2.1", 1, true},
		{"[2001:db8::1]:443", "2001:db8::1", 443, true},
		{"a.org, b.org", "b.org", 443, true},
		{"", "example.org", 443, false},
	}
	for _, c := range cases {
		if got := NoProxyMatch(c.list, c.host, c.port); got != c.want {
			t.Errorf("NoProxyMatch(%q, %q, %d) = %v", c.list, c.host, c.port, got)
		}
	}
}

func TestProxyFor(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://proxy.example:3128")
	t.Setenv("HTTP_PROXY", "plain.example")
	t.Setenv("NO_PROXY", "internal.example")
	for _, c := range []struct {
		setting any
		host    string
		plainWS bool
		want    string
	}{
		{nil, "node.example", false, "proxy.example:3128"},
		{nil, "node.example", true, "plain.example:80"},
		{nil, "a.internal.example", false, ""},
		{nil, "127.0.0.1", false, ""},
		{nil, "localhost", false, ""},
		{nil, "::1", false, ""},
		{false, "node.example", false, ""},
		{"http://10.0.0.1:8080", "a.internal.example", false, "10.0.0.1:8080"},
		{"http://10.0.0.1:8080", "127.0.0.1", false, ""},
	} {
		if got := ProxyFor(c.setting, c.host, 443, c.plainWS); got != c.want {
			t.Errorf("ProxyFor(%v, %q, plain %v) = %q, want %q", c.setting, c.host, c.plainWS, got, c.want)
		}
	}
	// https://, user and path are not supported: no proxy instead of a wrong one
	for _, v := range []string{"https://p.example:443", "http://u:pw@p.example:3128", "http://p.example:3128/x"} {
		t.Setenv("HTTPS_PROXY", v)
		if got := ProxyFor(nil, "node.example", 443, false); got != "" {
			t.Errorf("HTTPS_PROXY=%s: %q", v, got)
		}
	}
}

// testProxy is a CONNECT proxy on 127.0.0.1 that sends every target to 127.0.0.1 with the
// same port. mode "ok" tunnels, "refuse" answers 403, "garbage" answers something else.
type testProxy struct {
	addr string
	mu   sync.Mutex
	seen []string
}

func startTestProxy(t *testing.T, mode string) *testProxy {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &testProxy{addr: ln.Addr().String()}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				req, err := http.ReadRequest(bufio.NewReader(c))
				if err != nil || req.Method != http.MethodConnect {
					return
				}
				p.mu.Lock()
				p.seen = append(p.seen, req.Host)
				p.mu.Unlock()
				switch mode {
				case "refuse":
					io.WriteString(c, "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
					return
				case "garbage":
					io.WriteString(c, "SSH-2.0-nope\r\n\r\n")
					return
				}
				_, port, _ := net.SplitHostPort(req.Host)
				up, err := net.Dial("tcp", "127.0.0.1:"+port)
				if err != nil {
					io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
					return
				}
				defer up.Close()
				io.WriteString(c, "HTTP/1.1 200 Connection established\r\n\r\n")
				go io.Copy(up, c)
				io.Copy(c, up)
			}()
		}
	}()
	return p
}

func (p *testProxy) targets() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.seen...)
}

// dialVia dials ma with a proxy setting and calls echo.
func dialVia(t *testing.T, ma string, proxy any) error {
	t.Helper()
	hc, _ := cfgs(t)
	svc := testService(t, nil, nil)
	b, err := ParseMultiaddr(ma)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sc, err := DialAddrsWith(ctx, [][]byte{b}, hc, Hello{ManifestHash: svc.ManifestHash}, DialOptions{Proxy: proxy})
	if err != nil {
		return err
	}
	c := ServeRPC(sc, svc, RPCConfig{})
	defer CloseRPC(c)
	if r := echo(t, c, "via"); r != "via" {
		t.Fatalf("echo %v", r)
	}
	return nil
}

func TestDialOverProxy(t *testing.T) {
	// a TCP node and a WebSocket node; "node.test" exists only for the proxy
	svc := testService(t, nil, nil)
	_, ac := cfgs(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: ac, Limits: wsTestLimits})
	tcpPort := strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)
	ws := startWSNode(t, WSServeOptions{}, NodeConfig{})
	wsPort := strconv.Itoa(ws.port)

	p := startTestProxy(t, "ok")
	via := "http://" + p.addr
	if err := dialVia(t, "/dns4/node.test/tcp/"+tcpPort, via); err != nil {
		t.Fatalf("TCP over the proxy: %v", err)
	}
	if err := dialVia(t, "/dns4/node.test/tcp/"+wsPort+"/ws", via); err != nil {
		t.Fatalf("/ws over the proxy: %v", err)
	}
	if got := p.targets(); len(got) != 2 || got[0] != "node.test:"+tcpPort || got[1] != "node.test:"+wsPort {
		t.Fatalf("CONNECT targets %v", got)
	}
	// loopback never goes through the proxy
	if err := dialVia(t, "/ip4/127.0.0.1/tcp/"+tcpPort, via); err != nil || len(p.targets()) != 2 {
		t.Fatalf("loopback: %v, %v", err, p.targets())
	}
	// from the environment, with NO_PROXY
	t.Setenv("HTTPS_PROXY", via)
	t.Setenv("HTTP_PROXY", via)
	t.Setenv("NO_PROXY", "")
	if err := dialVia(t, "/dns4/node.test/tcp/"+tcpPort, nil); err != nil {
		t.Fatalf("TCP over HTTPS_PROXY: %v", err)
	}
	t.Setenv("NO_PROXY", "node.test")
	if err := dialVia(t, "/dns4/node.test/tcp/"+tcpPort, nil); err == nil || IsProxyError(err) {
		t.Fatalf("NO_PROXY: dialed over the proxy (%v)", err)
	}
	if n := len(p.targets()); n != 3 {
		t.Fatalf("NO_PROXY ignored: %v", p.targets())
	}
	if err := dialVia(t, "/dns4/node.test/tcp/"+tcpPort, false); err == nil {
		t.Fatal("proxy false: node.test resolved?")
	}

	// TLS through the tunnel: name and certificate of node.test
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	pool := writeTestCert(t, certFile, keyFile, "node.test")
	wss := startWSNode(t, WSServeOptions{TLS: &WSTLSFiles{Cert: certFile, Key: keyFile}}, NodeConfig{})
	target, err := WebSocketTarget(mustMa(t, "/dns4/node.test/tcp/"+strconv.Itoa(wss.port)+"/tls/ws"))
	if err != nil {
		t.Fatal(err)
	}
	hc, _ := cfgs(t)
	sc, err := dialHelloWith(context.Background(), func(context.Context) (net.Conn, error) {
		return DialWS(context.Background(), target, WSDialOptions{RootCAs: pool, Proxy: via})
	}, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatalf("/tls/ws over the proxy: %v", err)
	}
	sc.Conn.Close()
}

func TestProxyRefusalIsAClearError(t *testing.T) {
	for _, c := range []struct {
		mode   string
		status int
	}{{"refuse", 403}, {"garbage", 0}} {
		p := startTestProxy(t, c.mode)
		start := time.Now()
		err := dialVia(t, "/dns4/node.test/tcp/1/ws", "http://"+p.addr)
		if err == nil || !IsProxyError(err) {
			t.Fatalf("%s: %v", c.mode, err)
		}
		if took := time.Since(start); took > 2*time.Second {
			t.Fatalf("%s: took %v", c.mode, took)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, err = DialProxy(ctx, p.addr, "node.test", 443)
		cancel()
		if pe, ok := err.(*ProxyError); !ok || pe.Status != c.status {
			t.Fatalf("%s: %v", c.mode, err)
		}
	}
	// a proxy that does not answer: the context ends the wait
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		if c, err := ln.Accept(); err == nil {
			defer c.Close()
			time.Sleep(5 * time.Second)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := DialProxy(ctx, ln.Addr().String(), "node.test", 443); err == nil || time.Since(start) > 2*time.Second {
		t.Fatalf("silent proxy: %v after %v", err, time.Since(start))
	}
}
