package alligator

// QUIC as a transport (SPEC 3.2): endpoint, handshake on the first stream, keys for every stream,
// strangers at the port. Between Go and Rust: interop/quic.ts.

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"log"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
)

var (
	quicClientSeed = [32]byte(bytes.Repeat([]byte{1}, 32))
	quicServerSeed = [32]byte(bytes.Repeat([]byte{2}, 32))
)

func quicTestConfig(p Profile, seed [32]byte, remote PeerID) HandshakeConfig {
	return HandshakeConfig{Profile: p, AppKey: "test", Seed: seed[:], Remote: remote}
}

func quicPeerID(t *testing.T, seed [32]byte, p Profile) PeerID {
	id, err := NewIdentity(seed[:], p)
	if err != nil {
		t.Fatal(err)
	}
	return id.PeerID
}

func openTestQUIC(t *testing.T, o QUICOptions) *QUICEndpoint {
	o.Addr = "127.0.0.1:0"
	e, err := OpenQUIC(o)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseQUICEndpoint(e) })
	return e
}

func quicContext(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// acceptOneQUIC takes connections until one has finished its handshake; in pq the first ones only fetch
// keys.
func acceptOneQUIC(ctx context.Context, e *QUICEndpoint, p Profile) (*QUICConn, error) {
	for {
		i, err := AcceptQUIC(ctx, e)
		if err != nil {
			return nil, err
		}
		cfg := AcceptConfig{Handshake: quicTestConfig(p, quicServerSeed, ""), Timeout: 2 * time.Second, FailureDelay: -1}
		if c, err := AcceptQUICHello(i, cfg, Hello{}, nil, nil); err == nil {
			return c, nil
		}
	}
}

func quicPair(t *testing.T, from, to *QUICEndpoint, p Profile) (client, server *QUICConn) {
	t.Helper()
	ctx := quicContext(t)
	done := make(chan error, 1)
	go func() {
		var err error
		server, err = acceptOneQUIC(ctx, to, p)
		done <- err
	}()
	client, err := DialQUIC(ctx, from, to.Addr, quicTestConfig(p, quicClientSeed, quicPeerID(t, quicServerSeed, p)), Hello{})
	if err := errors.Join(err, <-done); err != nil {
		t.Fatal(err)
	}
	return client, server
}

func echoQUIC(t *testing.T, from, to *QUICConn, msg []byte) {
	t.Helper()
	ctx := quicContext(t)
	a, err := OpenQUICStream(ctx, from)
	if err := errors.Join(err, SendQUIC(a, msg), FinishQUIC(a)); err != nil {
		t.Fatal(err)
	}
	b, err := AcceptQUICStream(ctx, to)
	if err != nil {
		t.Fatal(err)
	}
	if a.ID != b.ID {
		t.Fatalf("stream %d is %d on the other side", a.ID, b.ID)
	}
	got, err := RecvQUIC(b)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := RecvQUIC(b); err != io.EOF {
		t.Fatalf("end of the stream: %v", err)
	}
	if err := errors.Join(SendQUIC(b, got), FinishQUIC(b)); err != nil {
		t.Fatal(err)
	}
	if got, err := RecvQUIC(a); err != nil || !bytes.Equal(got, msg) {
		t.Fatalf("echo: %d bytes, %v", len(got), err)
	}
	if _, err := RecvQUIC(a); err != io.EOF {
		t.Fatalf("end of the stream: %v", err)
	}
}

func TestQUICHandshakeAndStreams(t *testing.T) {
	for _, p := range []Profile{ProfileClassic, ProfilePQ} {
		a, b := openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true})
		c, s := quicPair(t, a, b, p)
		if c.Control.RemotePeerID != quicPeerID(t, quicServerSeed, p) || s.Control.RemotePeerID != quicPeerID(t, quicClientSeed, p) {
			t.Fatal("peer IDs")
		}
		// the first stream is an ordinary connection
		for _, size := range []int{0, 1, MaxPlaintext} {
			msg := bytes.Repeat([]byte{7}, size)
			for _, way := range [][2]*SecureConn{{c.Control, s.Control}, {s.Control, c.Control}} {
				if err := Send(way[0], msg); err != nil {
					t.Fatal(err)
				}
				if got, err := Recv(way[1]); err != nil || !bytes.Equal(got, msg) {
					t.Fatalf("%d bytes: %d, %v", size, len(got), err)
				}
			}
		}
		echoQUIC(t, c, s, []byte("from the side that dialed"))
		echoQUIC(t, s, c, bytes.Repeat([]byte{9}, MaxPlaintext))
		echoQUIC(t, c, s, []byte("another"))
	}
}

// A stream that nobody reads takes at most half of the room of the connection, so another one still gets
// through, also at the beginning (PLANUNG QU4zzf).
func TestQUICUnreadStreamLeavesRoom(t *testing.T) {
	c, s := quicPair(t, openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true}), ProfileClassic)
	ctx := quicContext(t)
	unread, err := c.conn.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := unread.Write(make([]byte, quicFirstWindow)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.conn.AcceptStream(ctx); err != nil {
		t.Fatal(err)
	}
	defer context.AfterFunc(ctx, func() { CloseQUIC(c) })() // a blocked write has no time limit
	echoQUIC(t, c, s, bytes.Repeat([]byte{9}, MaxPlaintext))
}

// quic-go writes nothing into the log of the program about a small buffer (PLANUNG QU4zzb). It would do so
// once for each process, so under Linux this shows it only when it runs alone.
func TestQUICWritesNothingIntoTheLog(t *testing.T) {
	var b bytes.Buffer
	log.SetOutput(&b)
	defer log.SetOutput(os.Stderr)
	CloseQUICEndpoint(openTestQUIC(t, QUICOptions{Listen: true}))
	if b.Len() > 0 {
		t.Fatal(b.String())
	}
}

func TestQUICWrongAppKeyAndWrongPeer(t *testing.T) {
	a, b := openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true})
	ctx := quicContext(t)
	done := make(chan error, 1)
	go func() {
		_, err := acceptOneQUIC(ctx, b, ProfileClassic)
		done <- err
	}()
	right := quicTestConfig(ProfileClassic, quicClientSeed, quicPeerID(t, quicServerSeed, ProfileClassic))
	wrongKey, wrongPeer := right, right
	wrongKey.AppKey = "other"
	wrongPeer.Remote = quicPeerID(t, [32]byte{3}, ProfileClassic)
	for _, cfg := range []HandshakeConfig{wrongKey, wrongPeer} {
		start := time.Now()
		if _, err := DialQUIC(ctx, a, b.Addr, cfg, Hello{}); err != ErrHandshake {
			t.Fatalf("%v", err)
		}
		if time.Since(start) > 2*time.Second {
			t.Fatal("it says no at once")
		}
	}
	_, err := DialQUIC(ctx, a, b.Addr, right, Hello{})
	if err := errors.Join(err, <-done); err != nil {
		t.Fatal(err)
	}
}

func TestQUICBothDialFromTheirPort(t *testing.T) {
	a, b := openTestQUIC(t, QUICOptions{Listen: true}), openTestQUIC(t, QUICOptions{Listen: true})
	var wg sync.WaitGroup
	for _, way := range [][2]*QUICEndpoint{{a, b}, {b, a}} {
		wg.Go(func() {
			c, s := quicPair(t, way[0], way[1], ProfileClassic)
			if from := s.Control.Conn.RemoteAddr().String(); from != way[0].Addr.String() {
				t.Errorf("seen from %s, listening at %s", from, way[0].Addr)
			}
			echoQUIC(t, c, s, bytes.Repeat([]byte{1}, 50_000))
		})
	}
	wg.Wait()
}

func TestQUICPacketsOfTheDHTShareThePort(t *testing.T) {
	a, b := openTestQUIC(t, QUICOptions{Listen: true}), openTestQUIC(t, QUICOptions{Listen: true})
	ctx := quicContext(t)
	// quic-go keeps such packets only once somebody has asked for them
	early, cancel := context.WithCancel(ctx)
	cancel()
	buf := make([]byte, 100)
	ReadDHTPacket(early, a, buf)
	ReadDHTPacket(early, b, buf)
	c, s := quicPair(t, a, b, ProfileClassic)
	for i := range 200 {
		msg := []byte{byte(i & 0x3f), byte(i), 3, 4}
		for _, way := range [][2]*QUICEndpoint{{a, b}, {b, a}} {
			if _, err := WriteDHTPacket(way[0], msg, way[1].Addr); err != nil {
				t.Fatal(err)
			}
			if way[0] == a {
				echoQUIC(t, c, s, bytes.Repeat([]byte{byte(i)}, 1000))
			}
			n, from, err := ReadDHTPacket(ctx, way[1], buf)
			if err != nil || !bytes.Equal(buf[:n], msg) || from.String() != way[0].Addr.String() {
				t.Fatalf("%x from %v, %v", buf[:n], from, err)
			}
		}
	}
}

func TestQUICGarbageAtThePort(t *testing.T) {
	a, b := openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true})
	c, s := quicPair(t, a, b, ProfileClassic)
	stranger, err := net.DialUDP("udp4", nil, b.Addr)
	if err != nil {
		t.Fatal(err)
	}
	defer stranger.Close()
	for i := range 2000 {
		p := make([]byte, 1+i%1400)
		rand.Read(p)
		switch i % 4 {
		case 0:
			p[0] |= 0x40 // short
		case 1:
			copy(p, []byte{0xc3, 0, 0, 0, 1}) // Initial
		case 2:
			p[0] |= 0x80 // any version
		}
		if _, err := stranger.Write(p); err != nil {
			t.Fatal(err)
		}
		if i%100 == 0 {
			echoQUIC(t, c, s, []byte("still here"))
		}
	}
	echoQUIC(t, s, c, []byte("still here"))
	// an answer is never longer than what a forged address could be made to pay for
	buf := make([]byte, 65535)
	for {
		stranger.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		n, err := stranger.Read(buf)
		if err != nil {
			break
		}
		if n > 3*1400 {
			t.Fatalf("an answer of %d bytes", n)
		}
	}
}

func TestQUICDialWhereNobodyListens(t *testing.T) {
	a, b := openTestQUIC(t, QUICOptions{Listen: true}), openTestQUIC(t, QUICOptions{Listen: true})
	free, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	nobody := free.LocalAddr().(*net.UDPAddr)
	free.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	cfg := quicTestConfig(ProfileClassic, quicClientSeed, quicPeerID(t, quicServerSeed, ProfileClassic))
	if _, err := DialQUIC(ctx, a, nobody, cfg, Hello{}); err == nil {
		t.Fatal("connected to nobody")
	}
	c, s := quicPair(t, a, b, ProfileClassic)
	echoQUIC(t, c, s, []byte("it still works"))
}

// quicRelay passes packets on between dialing endpoints and to, counts Retry packets, and sends nothing
// back if silent.
func quicRelay(t *testing.T, to *net.UDPAddr, silent bool, retries *atomic.Int64) *net.UDPAddr {
	front, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { front.Close() })
	go func() {
		ways := map[string]*net.UDPConn{}
		buf := make([]byte, 65535)
		for {
			n, from, err := front.ReadFromUDP(buf)
			if errors.Is(err, net.ErrClosed) {
				return
			} else if err != nil {
				continue
			}
			back := ways[from.String()]
			if back == nil {
				if back, err = net.DialUDP("udp4", nil, to); err != nil {
					return
				}
				defer back.Close()
				ways[from.String()] = back
				go func() {
					buf := make([]byte, 65535)
					for {
						n, err := back.Read(buf)
						if errors.Is(err, net.ErrClosed) {
							return
						} else if err != nil {
							continue
						}
						if buf[0]>>4 == 0xf {
							retries.Add(1)
						}
						if !silent {
							front.WriteToUDP(buf[:n], from)
						}
					}
				}()
			}
			back.Write(buf[:n])
		}
	}()
	return front.LocalAddr().(*net.UDPAddr)
}

func TestQUICManyHalfOpenCostNewcomersARetry(t *testing.T) {
	b := openTestQUIC(t, QUICOptions{Listen: true, RetryFrom: 4, HalfOpen: 8})
	cfg := quicTestConfig(ProfileClassic, quicClientSeed, quicPeerID(t, quicServerSeed, ProfileClassic))
	var early, late atomic.Int64
	quiet := quicRelay(t, b.Addr, true, &early)
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	defer func() { cancel(); wg.Wait() }()
	for range 4 {
		e := openTestQUIC(t, QUICOptions{}) // each from an address of its own
		wg.Go(func() { DialQUIC(ctx, e, quiet, cfg, Hello{}) })
	}
	time.Sleep(300 * time.Millisecond)
	if n := early.Load(); n != 0 {
		t.Fatalf("%d Retry packets for the first ones", n)
	}

	through := &QUICEndpoint{Addr: quicRelay(t, b.Addr, false, &late), listener: b.listener}
	c, s := quicPair(t, openTestQUIC(t, QUICOptions{}), through, ProfileClassic)
	if n := late.Load(); n != 1 {
		t.Fatalf("%d Retry packets, it had to show its address first", n)
	}
	echoQUIC(t, c, s, []byte("through a Retry"))
}

func TestQUICConnectionWithoutAHandshakeEnds(t *testing.T) {
	a, b := openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true})
	ctx := quicContext(t)
	for streams := range 3 {
		// a stranger that speaks QUIC and our name, but no Noise
		c, err := a.dialer(ctx, b.Addr)
		if err != nil {
			t.Fatal(err)
		}
		for range streams {
			s, err := c.OpenStreamSync(ctx)
			if err != nil {
				t.Fatal(err)
			}
			s.Write([]byte{0, 200, 1}) // not all of a message
		}
		i, err := AcceptQUIC(ctx, b)
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		cfg := AcceptConfig{Handshake: quicTestConfig(ProfileClassic, quicServerSeed, ""), Timeout: 2 * time.Second, FailureDelay: -1}
		if _, err := AcceptQUICHello(i, cfg, Hello{}, nil, nil); err != ErrHandshake {
			t.Fatalf("%v", err)
		}
		took := time.Since(start)
		if streams == 2 && took > time.Second {
			t.Fatalf("a second stream is refused only after %v", took)
		}
		if streams < 2 && (took < 1900*time.Millisecond || took > 3*time.Second) {
			t.Fatalf("%d streams: %v", streams, took)
		}
		select {
		case <-c.Context().Done():
		case <-ctx.Done():
			t.Fatal("the connection is still open")
		}
	}
}

func TestQUICAlteredMessageEndsTheConnection(t *testing.T) {
	a, b := openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true})
	ctx := quicContext(t)
	c, s := quicPair(t, a, b, ProfileClassic)
	out, err := OpenQUICStream(ctx, c)
	if err != nil {
		t.Fatal(err)
	}
	SendQUIC(out, []byte("right"))
	msg, _ := SealStreamMessage(out.send, []byte("altered on the way"))
	msg[5] ^= 1
	out.stream.Write(msg)
	in, err := AcceptQUICStream(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := RecvQUIC(in); err != nil || string(got) != "right" {
		t.Fatalf("%q, %v", got, err)
	}
	if _, err := RecvQUIC(in); err != ErrConnection {
		t.Fatalf("%v", err)
	}
	var closed *quic.ApplicationError
	if _, err := AcceptQUICStream(ctx, c); !errors.As(err, &closed) || closed.ErrorCode != 0 {
		t.Fatalf("the other side sees %v", err)
	}
}

func TestQUICPortIsFreeAgainAtTheEnd(t *testing.T) {
	a, b := openTestQUIC(t, QUICOptions{}), openTestQUIC(t, QUICOptions{Listen: true})
	quicPair(t, a, b, ProfileClassic)
	for _, e := range []*QUICEndpoint{a, b} {
		CloseQUICEndpoint(e)
		s, err := net.ListenUDP("udp4", e.Addr)
		if err != nil {
			t.Fatal(err)
		}
		s.Close()
	}
}
