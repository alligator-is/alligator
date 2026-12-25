package alligator

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"testing"
	"time"
)

// chanLink is one end of an in-memory message transport; sent logs the message sizes.
type chanLink struct {
	in, out   chan []byte
	outOnce   *sync.Once
	done      chan struct{}
	doneOnce  *sync.Once
	mu        sync.Mutex
	deadline  time.Time
	sent      []int
	addr      net.Addr
	closedOut bool
}

func chanLinks() (*chanLink, *chanLink) {
	ab, ba := make(chan []byte, 64), make(chan []byte, 64)
	done := make(chan struct{})
	once := &sync.Once{}
	a := &chanLink{in: ba, out: ab, outOnce: &sync.Once{}, done: done, doneOnce: once, addr: &net.TCPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 443}}
	b := &chanLink{in: ab, out: ba, outOnce: &sync.Once{}, done: done, doneOnce: once, addr: &net.TCPAddr{IP: net.IPv4(192, 0, 2, 2), Port: 50000}}
	return a, b
}

func (l *chanLink) ReadMessage() ([]byte, error) {
	l.mu.Lock()
	d := l.deadline
	l.mu.Unlock()
	var timeout <-chan time.Time
	if !d.IsZero() {
		t := time.NewTimer(time.Until(d))
		defer t.Stop()
		timeout = t.C
	}
	select {
	case m, ok := <-l.in:
		if !ok {
			return nil, io.EOF
		}
		return m, nil
	case <-l.done:
		return nil, net.ErrClosed
	case <-timeout:
		return nil, os.ErrDeadlineExceeded
	}
}

func (l *chanLink) WriteMessage(msg []byte) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closedOut {
		return net.ErrClosed
	}
	l.sent = append(l.sent, len(msg))
	select {
	case l.out <- bytes.Clone(msg):
		return nil
	case <-l.done:
		return net.ErrClosed
	}
}

func (l *chanLink) CloseWrite() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closedOut = true
	l.outOnce.Do(func() { close(l.out) })
	return nil
}

func (l *chanLink) Close() error {
	l.doneOnce.Do(func() { close(l.done) })
	return nil
}

func (l *chanLink) LocalAddr() net.Addr  { return l.addr }
func (l *chanLink) RemoteAddr() net.Addr { return l.addr }
func (l *chanLink) SetReadDeadline(t time.Time) error {
	l.mu.Lock()
	l.deadline = t
	l.mu.Unlock()
	return nil
}
func (l *chanLink) SetWriteDeadline(time.Time) error { return nil }

func (l *chanLink) sizes() []int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]int(nil), l.sent...)
}

// messagePair connects over in-memory message transports with HELLOs in profile pq
// (the first connection fetches the static key, 4.1).
func messagePair(t *testing.T) (c, s *SecureConn, a, b *chanLink) {
	t.Helper()
	server, err := NewIdentity(seedOf(2), ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	cc := HandshakeConfig{Profile: ProfilePQ, AppKey: "test", Seed: seedOf(1), Remote: server.PeerID, Keys: NewKeyCache(16)}
	scfg := AcceptConfig{Handshake: HandshakeConfig{Profile: ProfilePQ, AppKey: "test", Seed: seedOf(2), Keys: NewKeyCache(16)}, FailureDelay: -1}
	accepted := make(chan *SecureConn, 4)
	c, err = dialHelloWith(context.Background(), func(context.Context) (net.Conn, error) {
		a, b = chanLinks()
		go func(b *chanLink) {
			sc, err := AcceptHello(MessageConn(b), scfg, Hello{ManifestHash: manifestHash()}, nil)
			if err == nil {
				accepted <- sc
			}
		}(b)
		return MessageConn(a), nil
	}, cc, Hello{ManifestHash: manifestHash()})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case s = <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("not accepted")
	}
	t.Cleanup(func() { c.Conn.Close(); s.Conn.Close() })
	return c, s, a, b
}

func TestMessageConnHandshakeAndMessages(t *testing.T) {
	c, s, a, b := messagePair(t)
	if c.Conn.RemoteAddr().String() != "192.0.2.1:443" {
		t.Fatal("address:", c.Conn.RemoteAddr())
	}
	if err := Send(c, []byte{1, 2, 3}); err != nil {
		t.Fatal(err)
	}
	if m, err := Recv(s); err != nil || !bytes.Equal(m, []byte{1, 2, 3}) {
		t.Fatal(m, err)
	}
	if err := Send(s, bytes.Repeat([]byte{9}, MaxPlaintext)); err != nil {
		t.Fatal(err)
	}
	if m, err := Recv(c); err != nil || len(m) != MaxPlaintext {
		t.Fatal(len(m), err)
	}
	// no length prefix on the wire: one message per Noise message
	if sa, sb := a.sizes(), b.sizes(); sa[len(sa)-1] != 3+16 || sb[len(sb)-1] != MaxNoiseMessage {
		t.Fatal("sizes:", sa, sb)
	}
}

func TestMessageConnHalfClose(t *testing.T) {
	c, s, _, _ := messagePair(t)
	if err := c.Conn.(interface{ CloseWrite() error }).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if _, err := Recv(s); !errors.Is(err, io.EOF) {
		t.Fatal("end expected:", err)
	}
	if err := Send(s, []byte{7}); err != nil {
		t.Fatal(err)
	}
	if m, err := Recv(c); err != nil || !bytes.Equal(m, []byte{7}) {
		t.Fatal(m, err)
	}
}

func TestMessageConnBadMessageAndDeadline(t *testing.T) {
	for _, bad := range [][]byte{{}, make([]byte, MaxNoiseMessage+1)} {
		_, s, a, _ := messagePair(t)
		a.out <- bad
		if _, err := Recv(s); err != ErrConnection {
			t.Fatalf("%d bytes: %v", len(bad), err)
		}
		select {
		case <-a.done:
		default:
			t.Fatal("transport not closed")
		}
	}
	_, s, _, _ := messagePair(t)
	s.Conn.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, err := Recv(s); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatal("deadline:", err)
	}
}

func TestMessageConnSplitWrites(t *testing.T) {
	a, b := chanLinks()
	defer b.Close()
	ca := MessageConn(a)
	for _, w := range [][]byte{{0, 3, 1}, {2, 3, 0, 1, 4, 0}, {2, 5, 6}} {
		if n, err := ca.Write(w); err != nil || n != len(w) {
			t.Fatal(n, err)
		}
	}
	if got := a.sizes(); len(got) != 3 || got[0] != 3 || got[1] != 1 || got[2] != 2 {
		t.Fatal(got)
	}
	cb := MessageConn(b)
	var all []byte
	buf := make([]byte, 3)
	for len(all) < 5+3+4 {
		n, err := cb.Read(buf)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, buf[:n]...)
	}
	if !bytes.Equal(all, []byte{0, 3, 1, 2, 3, 0, 1, 4, 0, 2, 5, 6}) {
		t.Fatal(all)
	}
	if _, err := ca.Write([]byte{0, 0}); err != ErrFrameLength {
		t.Fatal("length 0:", err)
	}
}
