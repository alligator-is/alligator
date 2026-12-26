package alligator

// WebSocket transport (SPEC 3.1, PLANUNG WS6–WS17): an own subset of RFC 6455 on net and
// crypto/tls. One Noise message is one binary message; MessageConn shapes it like the
// byte stream of TCP.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// WSMaxHead is the largest HTTP head of an upgrade (WS9).
	WSMaxHead = 8192
	// WSMaxHeadLines is the largest number of lines of that head.
	WSMaxHeadLines = 64
	// WSPingIdle: after this long without receiving anything a side sends a ping (WS12).
	WSPingIdle = 30 * time.Second
	// WSPingDead: after another such period without anything the side closes.
	WSPingDead = 30 * time.Second
	// WSMaxPingsPerSecond: more pings in one second are a connection error.
	WSMaxPingsPerSecond = 10
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const (
	wsOpCont   = 0x0
	wsOpBinary = 0x2
	wsOpClose  = 0x8
	wsOpPing   = 0x9
	wsOpPong   = 0xA
)

// WSTimers shorten the times of WS12 (tests); zero values are the defaults.
type WSTimers struct {
	Idle time.Duration
	Dead time.Duration
}

// WSAcceptKey is Sec-WebSocket-Accept for a Sec-WebSocket-Key (RFC 6455).
func WSAcceptKey(key string) string {
	h := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

// EncodeWSFrame is one frame with FIN set; masked with a random key if mask (client).
func EncodeWSFrame(op byte, payload []byte, mask bool) []byte {
	n := len(payload)
	out := make([]byte, 0, 14+n)
	out = append(out, 0x80|op)
	m := byte(0)
	if mask {
		m = 0x80
	}
	switch {
	case n < 126:
		out = append(out, m|byte(n))
	case n < 65536:
		out = append(out, m|126)
		out = binary.BigEndian.AppendUint16(out, uint16(n))
	default:
		out = append(out, m|127)
		out = binary.BigEndian.AppendUint64(out, uint64(n))
	}
	if !mask {
		return append(out, payload...)
	}
	var k [4]byte
	rand.Read(k[:])
	out = append(out, k[:]...)
	start := len(out)
	out = append(out, payload...)
	for i := range n {
		out[start+i] ^= k[i&3]
	}
	return out
}

// wsLink is a WebSocket connection as a MessageLink (WS6, WS7, WS12, WS13).
type wsLink struct {
	conn   net.Conn
	r      *bufio.Reader
	server bool
	remote net.Addr

	wmu       sync.Mutex
	sentClose bool

	mu       sync.Mutex
	last     time.Time // last byte received
	pinged   bool
	gotClose bool
	failed   bool
	closed   bool
	watch    *time.Timer
	idle     time.Duration
	dead     time.Duration
	pings    []time.Time // only in the reader
}

// newWSLink wraps a connection after the upgrade; rest are bytes already read after the
// head. remote, if set, replaces the address of the connection (trusted proxy, WS15).
func newWSLink(conn net.Conn, server bool, rest []byte, remote net.Addr, t WSTimers) *wsLink {
	var src io.Reader = conn
	if len(rest) > 0 {
		src = io.MultiReader(bytes.NewReader(rest), conn)
	}
	l := &wsLink{conn: conn, r: bufio.NewReaderSize(src, 4096), server: server, remote: remote,
		last: time.Now(), idle: t.Idle, dead: t.Dead}
	if l.idle <= 0 {
		l.idle = WSPingIdle
	}
	if l.dead <= 0 {
		l.dead = WSPingDead
	}
	l.watch = time.AfterFunc(l.idle, l.check)
	return l
}

// check: ping after the idle time, close after the dead time (WS12).
func (l *wsLink) check() {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	quiet := time.Since(l.last)
	if quiet >= l.idle+l.dead {
		l.mu.Unlock()
		l.fail()
		return
	}
	next := l.idle - quiet
	ping := false
	if quiet >= l.idle {
		next = l.idle + l.dead - quiet
		ping = !l.pinged
		l.pinged = true
	}
	l.watch.Reset(next)
	l.mu.Unlock()
	if ping {
		l.writeFrame(wsOpPing, nil)
	}
}

func (l *wsLink) received() {
	l.mu.Lock()
	l.last = time.Now()
	l.pinged = false
	l.mu.Unlock()
}

// fail: connection error, TCP closed without Close frame.
func (l *wsLink) fail() {
	l.mu.Lock()
	l.failed = true
	l.mu.Unlock()
	l.Close()
}

func (l *wsLink) writeFrame(op byte, payload []byte) error {
	l.wmu.Lock()
	defer l.wmu.Unlock()
	if l.sentClose {
		return net.ErrClosed
	}
	if op == wsOpClose {
		l.sentClose = true
	}
	_, err := l.conn.Write(EncodeWSFrame(op, payload, !l.server))
	return err
}

// ReadMessage reads frames until a whole binary message is there; control frames in
// between are handled. io.EOF after the Close frame of the other side.
func (l *wsLink) ReadMessage() ([]byte, error) {
	var msg []byte
	inMsg := false
	for {
		l.mu.Lock()
		done := l.gotClose
		l.mu.Unlock()
		if done {
			return nil, io.EOF
		}
		var h [2]byte
		if _, err := io.ReadFull(l.r, h[:]); err != nil {
			return nil, l.readErr(err)
		}
		l.received()
		fin, op := h[0]&0x80 != 0, h[0]&0x0f
		masked, n := h[1]&0x80 != 0, uint64(h[1]&0x7f)
		if h[0]&0x70 != 0 || masked != l.server {
			return nil, l.protoErr()
		}
		switch n {
		case 126:
			var b [2]byte
			if _, err := io.ReadFull(l.r, b[:]); err != nil {
				return nil, l.readErr(err)
			}
			if n = uint64(binary.BigEndian.Uint16(b[:])); n < 126 {
				return nil, l.protoErr()
			}
		case 127: // more than 65535 bytes never fit (WS6)
			return nil, l.protoErr()
		}
		control := op >= 0x8
		switch {
		case control && (op > wsOpPong || !fin || n > 125):
			return nil, l.protoErr()
		case !control && op != wsOpCont && op != wsOpBinary: // text and opcodes 3–7
			return nil, l.protoErr()
		case op == wsOpBinary && inMsg, op == wsOpCont && !inMsg:
			return nil, l.protoErr()
		case !control && uint64(len(msg))+n > MaxNoiseMessage:
			return nil, l.protoErr()
		}
		var key [4]byte
		if masked {
			if _, err := io.ReadFull(l.r, key[:]); err != nil {
				return nil, l.readErr(err)
			}
		}
		payload := make([]byte, n)
		if _, err := io.ReadFull(l.r, payload); err != nil {
			return nil, l.readErr(err)
		}
		if masked {
			for i := range payload {
				payload[i] ^= key[i&3]
			}
		}
		l.received()
		switch op {
		case wsOpPing:
			now := time.Now()
			l.pings = slices.DeleteFunc(l.pings, func(t time.Time) bool { return now.Sub(t) >= time.Second })
			if l.pings = append(l.pings, now); len(l.pings) > WSMaxPingsPerSecond {
				return nil, l.protoErr()
			}
			l.writeFrame(wsOpPong, payload)
		case wsOpPong:
		case wsOpClose:
			if n == 1 {
				return nil, l.protoErr()
			}
			l.mu.Lock()
			l.gotClose = true
			l.mu.Unlock()
			l.wmu.Lock()
			both := l.sentClose
			l.wmu.Unlock()
			if both {
				l.Close() // our Close was first: both directions are ended
			}
			return nil, io.EOF
		default:
			msg = append(msg, payload...)
			inMsg = true
			if fin {
				if len(msg) == 0 {
					return nil, l.protoErr()
				}
				return msg, nil
			}
		}
	}
}

// readErr: a read error; TCP ended without Close frame is a connection error.
func (l *wsLink) readErr(err error) error {
	l.mu.Lock()
	closed := l.closed && !l.failed
	l.mu.Unlock()
	if closed {
		return net.ErrClosed
	}
	l.fail()
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return err
	}
	return ErrConnection
}

func (l *wsLink) protoErr() error {
	l.fail()
	return ErrConnection
}

// WriteMessage sends one binary message in one frame.
func (l *wsLink) WriteMessage(msg []byte) error {
	if len(msg) == 0 || len(msg) > MaxNoiseMessage {
		return ErrFrameLength
	}
	return l.writeFrame(wsOpBinary, msg)
}

// CloseWrite sends Close 1000 (WS13); if the Close of the other side came already, TCP
// is closed.
func (l *wsLink) CloseWrite() error {
	l.wmu.Lock()
	already := l.sentClose
	l.wmu.Unlock()
	if already {
		return nil
	}
	if err := l.writeFrame(wsOpClose, []byte{0x03, 0xe8}); err != nil {
		return err
	}
	l.mu.Lock()
	both := l.gotClose
	l.mu.Unlock()
	if both {
		l.Close()
	}
	return nil
}

// Close ends the connection: without Close frame (hard close, error), but after the
// Close of the other side with the answering Close (RFC 6455; the call layer of Go
// closes everything once the other side has ended its direction).
func (l *wsLink) Close() error {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil
	}
	l.closed = true
	l.watch.Stop()
	answer := l.gotClose && !l.failed
	l.mu.Unlock()
	if answer {
		l.conn.SetWriteDeadline(time.Now().Add(time.Second))
		l.writeFrame(wsOpClose, []byte{0x03, 0xe8}) // nothing if it was sent already
	}
	return l.conn.Close()
}

func (l *wsLink) LocalAddr() net.Addr { return l.conn.LocalAddr() }
func (l *wsLink) RemoteAddr() net.Addr {
	if l.remote != nil {
		return l.remote
	}
	return l.conn.RemoteAddr()
}
func (l *wsLink) SetReadDeadline(t time.Time) error  { return l.conn.SetReadDeadline(t) }
func (l *wsLink) SetWriteDeadline(t time.Time) error { return l.conn.SetWriteDeadline(t) }

// WSForwardedAddr is the address of a client behind a trusted proxy (WS15): IP only,
// the port is unknown (node.nat.observed answers null).
type WSForwardedAddr struct{ IP netip.Addr }

// Network returns "tcp", like the address of a direct TCP connection.
func (a WSForwardedAddr) Network() string { return "tcp" }

// String returns the IP alone, without a port.
func (a WSForwardedAddr) String() string { return a.IP.String() }

// wsHead is a parsed HTTP head.
type wsHead struct {
	line    string
	headers map[string][]string
	rest    []byte
}

var errWSHeadBad = errors.New("alligator: bad HTTP head")

// readWSHead reads up to the empty line: errWSHeadBad for a head that breaks the limits
// or the form, another error if the connection ends.
func readWSHead(conn net.Conn) (*wsHead, error) {
	buf := make([]byte, 0, 1024)
	chunk := make([]byte, 4096)
	end := -1
	for end < 0 {
		n, err := conn.Read(chunk)
		buf = append(buf, chunk[:n]...)
		if end = bytes.Index(buf, []byte("\r\n\r\n")); end >= 0 {
			break
		}
		if len(buf) > WSMaxHead {
			return nil, errWSHeadBad
		}
		if err != nil {
			return nil, err
		}
	}
	if end+4 > WSMaxHead {
		return nil, errWSHeadBad
	}
	lines := strings.Split(string(buf[:end]), "\r\n")
	if len(lines) > WSMaxHeadLines {
		return nil, errWSHeadBad
	}
	h := &wsHead{line: lines[0], headers: map[string][]string{}, rest: buf[end+4:]}
	for _, l := range lines[1:] {
		i := strings.IndexByte(l, ':')
		if i <= 0 || strings.ContainsAny(l[:i], " \t") { // also folded lines
			return nil, errWSHeadBad
		}
		k := strings.ToLower(l[:i])
		h.headers[k] = append(h.headers[k], strings.TrimSpace(l[i+1:]))
	}
	return h, nil
}

// one is the only value of a header; ok false if it appears more than once.
func (h *wsHead) one(name string) (v string, present, ok bool) {
	vs := h.headers[name]
	switch len(vs) {
	case 0:
		return "", false, true
	case 1:
		return vs[0], true, true
	}
	return "", true, false
}

// tokens are the comma-separated values of a header, lower case.
func (h *wsHead) tokens(name string) []string {
	var out []string
	for _, v := range h.headers[name] {
		for _, t := range strings.Split(v, ",") {
			out = append(out, strings.ToLower(strings.TrimSpace(t)))
		}
	}
	return out
}

var (
	wsRequestLine = regexp.MustCompile(`^([A-Z]+) (\S+) (HTTP/\d\.\d)$`)
	wsKeyForm     = regexp.MustCompile(`^[A-Za-z0-9+/]{22}==$`)
)

// checkWSUpgrade checks the upgrade request (WS9, WS11): status 0 and the key, or the
// status of the refusal. path "" takes every path.
func checkWSUpgrade(h *wsHead, path string, origins []string) (int, string) {
	m := wsRequestLine.FindStringSubmatch(h.line)
	if m == nil || m[1] != "GET" || m[3] != "HTTP/1.1" || !strings.HasPrefix(m[2], "/") {
		return 400, ""
	}
	p, _, _ := strings.Cut(m[2], "?")
	if path != "" && p != path {
		return 404, ""
	}
	if up, _, ok := h.one("upgrade"); !ok || strings.ToLower(up) != "websocket" {
		return 404, ""
	}
	host, _, okHost := h.one("host")
	version, _, okVersion := h.one("sec-websocket-version")
	if host == "" || !okHost || !slices.Contains(h.tokens("connection"), "upgrade") || !okVersion || version != "13" {
		return 400, ""
	}
	key, _, okKey := h.one("sec-websocket-key")
	if raw, err := base64.StdEncoding.DecodeString(key); !okKey || !wsKeyForm.MatchString(key) || err != nil || len(raw) != 16 {
		return 400, ""
	}
	length, hasLength, okLength := h.one("content-length")
	if _, te := h.headers["transfer-encoding"]; te || !okLength || hasLength && length != "0" || len(h.rest) > 0 {
		return 400, ""
	}
	origin, hasOrigin, okOrigin := h.one("origin")
	if !okOrigin {
		return 400, ""
	}
	if hasOrigin && !slices.Contains(origins, "*") && !slices.Contains(origins, origin) {
		return 403, ""
	}
	return 0, key
}

// wsForwardedFor is the client behind a trusted proxy (WS15): the last entry of Forwarded for= or
// X-Forwarded-For. A proxy sets one of them and may pass on the other as the client sent it: if both are
// there, they have to name the same address. Otherwise, or if one holds no IP, false: the address of the
// proxy counts.
func wsForwardedFor(h *wsHead) (netip.Addr, bool) {
	strip := func(v string) (netip.Addr, bool) {
		x := strings.Trim(strings.TrimSpace(v), `"`)
		if strings.HasPrefix(x, "[") {
			if i := strings.IndexByte(x, ']'); i > 0 {
				x = x[1:i]
			}
		} else if host, _, err := net.SplitHostPort(x); err == nil {
			if a, err := netip.ParseAddr(host); err == nil && a.Is4() {
				x = host
			}
		}
		a, err := netip.ParseAddr(x)
		return a.Unmap(), err == nil && a.Zone() == ""
	}
	last := func(name string) (string, bool) {
		vs := h.headers[name]
		if len(vs) == 0 {
			return "", false
		}
		v := vs[len(vs)-1]
		return v[strings.LastIndexByte(v, ',')+1:], true
	}
	xff, hasXFF := last("x-forwarded-for")
	fwd, hasFwd := last("forwarded")
	if !hasFwd {
		return strip(xff)
	}
	for _, part := range strings.Split(fwd, ";") {
		part = strings.TrimSpace(part)
		if len(part) < 4 || !strings.EqualFold(part[:4], "for=") {
			continue
		}
		a, ok := strip(part[4:])
		if ok && hasXFF {
			b, ok := strip(xff)
			return a, ok && a == b
		}
		return a, ok
	}
	return netip.Addr{}, false
}

// ParseTrustedProxies turns ws.trustedProxies (IPs and prefixes) into prefixes.
func ParseTrustedProxies(list []string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, e := range list {
		if p, err := netip.ParsePrefix(e); err == nil {
			out = append(out, p.Masked())
			continue
		}
		a, err := netip.ParseAddr(e)
		if err != nil {
			return nil, err
		}
		out = append(out, netip.PrefixFrom(a.Unmap(), a.Unmap().BitLen()))
	}
	return out, nil
}

var wsStatusText = map[int]string{400: "Bad Request", 403: "Forbidden", 404: "Not Found"}

// refuseWS: short answer without a hint at Alligator, then close (WS9). It keeps reading
// for up to 1 s: unread bytes would turn the close into a reset and lose the answer.
func refuseWS(conn net.Conn, status int) {
	conn.SetWriteDeadline(time.Now().Add(time.Second))
	conn.Write([]byte("HTTP/1.1 " + strconv.Itoa(status) + " " + wsStatusText[status] + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"))
	if c, ok := conn.(interface{ CloseWrite() error }); ok {
		c.CloseWrite()
	}
	conn.SetReadDeadline(time.Now().Add(time.Second))
	io.CopyN(io.Discard, conn, 1<<20)
	conn.Close()
}

// WSTLSFiles are certificate and key (PEM) for TLS when listening (WS17).
type WSTLSFiles struct {
	Cert, Key string
}

// WSServeOptions are the settings of a WebSocket listener.
type WSServeOptions struct {
	// Path from http-path ("/x"); "" takes every path.
	Path string
	// Origins from ws.origins.
	Origins []string
	// TrustedProxies from ws.trustedProxies.
	TrustedProxies []netip.Prefix
	// TLS when listening (/tls/ws), nil = plain /ws.
	TLS *WSTLSFiles
	// Timers shorten ping and dead time (tests).
	Timers WSTimers
}

// certReloader serves the certificate and loads it again when one of the files changed
// (checked at every TLS handshake, WS17); a pair that does not load (yet) keeps the old one
// (PLANUNG WSB11). A change is a change of the content, not of the modification time: a copy
// keeps the time of its source (Windows, `cp -p`) and the time has coarse steps, so a new
// pair could look unchanged (PLANUNG ZBB6).
type certReloader struct {
	files WSTLSFiles
	mu    sync.Mutex
	cert  *tls.Certificate
	seen  [2][]byte // certificate and key file as last read
}

func (r *certReloader) get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	c, err := os.ReadFile(r.files.Cert)
	var k []byte
	if err == nil {
		k, err = os.ReadFile(r.files.Key)
	}
	// a file missing for a moment (replaced by renaming) keeps the old pair too
	if err == nil && (r.cert == nil || !bytes.Equal(c, r.seen[0]) || !bytes.Equal(k, r.seen[1])) {
		var cert tls.Certificate
		if cert, err = tls.X509KeyPair(c, k); err == nil {
			r.cert = &cert
		}
		// a half written pair is tried again only when the files change again
		r.seen = [2][]byte{c, k}
	}
	if r.cert == nil {
		return nil, err
	}
	return r.cert, nil
}

// ServeWS accepts WebSocket connections on ln (SPEC 3.1): upgrade, Origin, trusted
// proxies, optional TLS, then like ServeListener (limits 9.2, HELLO, call layer). Ends
// when ctx ends or the listener closes.
func ServeWS(ctx context.Context, ln net.Listener, svc *Service, cfg NodeConfig, o WSServeOptions) error {
	s := newTCPServer(svc, cfg)
	var tlsCfg *tls.Config
	if o.TLS != nil {
		r := &certReloader{files: *o.TLS}
		if _, err := r.get(nil); err != nil {
			ln.Close()
			return err
		}
		tlsCfg = &tls.Config{GetCertificate: r.get, NextProtos: []string{"http/1.1"}, MinVersion: tls.VersionTLS12}
	}
	go func() {
		<-ctx.Done()
		ln.Close()
	}()
	defer sweepListener(ctx, s.g)()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		serveWSConn(s, conn, tlsCfg, o)
	}
}

// trusted says whether an address belongs to a trusted proxy.
func trusted(list []netip.Prefix, a net.Addr) bool {
	t, ok := a.(*net.TCPAddr)
	if !ok {
		return false
	}
	ip := t.AddrPort().Addr().Unmap()
	for _, p := range list {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

func serveWSConn(s *tcpServer, raw net.Conn, tlsCfg *tls.Config, o WSServeOptions) {
	tuneTCP(raw)
	timeout := s.cfg.Accept.Timeout
	if timeout == 0 {
		timeout = HandshakeTimeout
	}
	deadline := time.Now().Add(timeout) // the upgrade counts into the handshake (WS10)
	proxied := trusted(o.TrustedProxies, raw.RemoteAddr())
	var a *Admission
	if !proxied { // behind a proxy the client is known only from the head (WSB7)
		var ok bool
		if a, ok = s.admit(raw, raw.RemoteAddr()); !ok {
			return
		}
	}
	go func() {
		release := func() {
			if a != nil {
				ReleaseConn(s.g, a)
			}
		}
		raw.SetDeadline(deadline)
		conn := raw
		if tlsCfg != nil {
			tc := tls.Server(raw, tlsCfg)
			if err := tc.Handshake(); err != nil {
				raw.Close()
				release()
				return
			}
			conn = tc
		}
		h, err := readWSHead(conn)
		if err != nil {
			if errors.Is(err, errWSHeadBad) {
				refuseWS(conn, 400)
			} else {
				conn.Close()
			}
			release()
			return
		}
		status, key := checkWSUpgrade(h, o.Path, o.Origins)
		if status != 0 {
			refuseWS(conn, status)
			release()
			return
		}
		var remote net.Addr
		if proxied {
			admitAs := raw.RemoteAddr()
			if ip, ok := wsForwardedFor(h); ok {
				remote = WSForwardedAddr{IP: ip}
				admitAs = remote
			}
			var ok bool
			if a, ok = s.admit(conn, admitAs); !ok {
				return
			}
		}
		resp := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + WSAcceptKey(key) + "\r\n\r\n"
		if _, err := conn.Write([]byte(resp)); err != nil {
			conn.Close()
			release()
			return
		}
		mc := MessageConn(newWSLink(conn, true, nil, remote, o.Timers))
		accept := s.cfg.Accept
		if accept.Timeout = time.Until(deadline); accept.Timeout <= 0 {
			mc.Close()
			release()
			return
		}
		s.serveAdmitted(mc.RemoteAddr(), overConn(mc), a, accept)
	}()
}

// WSDialOptions are settings for dialing WebSocket.
type WSDialOptions struct {
	// RootCAs for /tls/ws; nil = the certificate store of the system (WS16).
	RootCAs *x509.CertPool
	// Proxy as `proxy` in node.json (3.1): nil = from the environment, false = none.
	Proxy any
	// Timers shorten ping and dead time (tests).
	Timers WSTimers
}

// DialWS opens a WebSocket connection to t (SPEC 3.1): TCP, TLS for /tls/ws (checked
// against the system store, ALPN http/1.1), the upgrade, then a byte stream like TCP for
// the handshake. The upgrade has to finish within HandshakeTimeout.
func DialWS(ctx context.Context, t WSTarget, o WSDialOptions) (net.Conn, error) {
	raw, err := dialTCPVia(ctx, o.Proxy, t.Network, t.Address, !t.TLS)
	if err != nil {
		return nil, err
	}
	tuneTCP(raw)
	deadline := time.Now().Add(HandshakeTimeout)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	raw.SetDeadline(deadline)
	conn := raw
	if t.TLS {
		tc := tls.Client(raw, &tls.Config{ServerName: t.Host, NextProtos: []string{"http/1.1"}, RootCAs: o.RootCAs, MinVersion: tls.VersionTLS12})
		if err := tc.HandshakeContext(ctx); err != nil {
			raw.Close()
			return nil, err
		}
		conn = tc
	}
	var k [16]byte
	rand.Read(k[:])
	key := base64.StdEncoding.EncodeToString(k[:])
	req := "GET " + t.Path + " HTTP/1.1\r\nHost: " + t.Address +
		"\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(req)); err != nil {
		conn.Close()
		return nil, err
	}
	h, err := readWSHead(conn)
	if err != nil {
		conn.Close()
		return nil, ErrConnection
	}
	up, _, _ := h.one("upgrade")
	accept, _, _ := h.one("sec-websocket-accept")
	_, ext := h.headers["sec-websocket-extensions"]
	_, proto := h.headers["sec-websocket-protocol"]
	if !strings.HasPrefix(h.line, "HTTP/1.1 101 ") || strings.ToLower(up) != "websocket" ||
		!slices.Contains(h.tokens("connection"), "upgrade") || accept != WSAcceptKey(key) || ext || proto {
		conn.Close()
		return nil, ErrConnection
	}
	conn.SetDeadline(time.Time{})
	return MessageConn(newWSLink(conn, false, h.rest, nil, o.Timers)), nil
}
