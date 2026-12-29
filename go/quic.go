package alligator

// QUIC as a transport (SPEC 3.2, PLANUNG QU4): one UDP socket to listen and to dial, the handshake of
// SPEC 4 on the first stream, then keys for every stream (5.5). Same behaviour as rust/src/quic.rs. What
// a node does with it is in quic_node.go.

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"net"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/flynn/noise"
	"github.com/quic-go/quic-go"
)

const (
	// QUICRetryFrom: from this number of connections that are not complete yet, a new one must first
	// show that its address is its own (Retry, RFC 9000 8.1).
	QUICRetryFrom = 16
	// QUICHalfOpen is the largest number of connections that are not complete yet (SPEC 9.2).
	QUICHalfOpen = 64
	// QUICStreamWindow is what the other side may send on a stream before we have read it.
	QUICStreamWindow = 4 << 20
	// QUICWindow is the same for the connection (SPEC 9.2).
	QUICWindow = 8 << 20
	// QUICStreams the other side may have open at once: the 64 calls of SPEC 9.2 and room for those
	// that get ERROR 429.
	QUICStreams = 256
	// QUICKeepAlive is the sign of life, so that routers do not forget the connection.
	QUICKeepAlive = 20 * time.Second
	// QUICIdle: without a packet for this long the connection has ended.
	QUICIdle = 60 * time.Second
	// quicFirstWindow: before the handshake nobody gets more room than this on a stream, and twice as much
	// on the connection; both grow as we read. With the same for both, one stream that nobody reads would
	// stop all others.
	quicFirstWindow = 512 << 10
	// quicLinger is how long a connection waits at its end until the other side has the last bytes.
	quicLinger = time.Second
	// quicReader is the buffer of a stream for the lengths of its messages; quic-go has one of its own, and the
	// other side opens many streams with one packet (PLANUNG QU6a).
	quicReader = 512
)

// QUICOptions says how to open an endpoint.
type QUICOptions struct {
	// Addr is the IP address and the port, e.g. 0.0.0.0:4100.
	Addr string
	// Listen: also take connections; otherwise only dial.
	Listen bool
	// RetryFrom and HalfOpen; 0 = QUICRetryFrom and QUICHalfOpen.
	RetryFrom, HalfOpen int
	// Seed of the node, if it has one. After a restart an endpoint that listens then tells the other side of
	// a connection it no longer knows that it is over (stateless reset, RFC 9000 10.3).
	Seed []byte
}

// quicResetKey is the key for stateless resets. Only the node itself needs it: BLAKE2s-256(key = seed,
// "alligator/2 quic reset" ‖ IP address ‖ port), the address where it listens. Each port has a key of its own,
// because it tells anybody the token for any connection ID it does not know; with one key for all, the token of a
// connection of another port would be among them (RFC 9000 21.11, PLANUNG QU6b). at nil: the port only dials
// and is another one after a restart, so the key is good for this run only.
func quicResetKey(seed []byte, at *net.UDPAddr) *quic.StatelessResetKey {
	if len(seed) == 0 {
		return nil
	}
	var k quic.StatelessResetKey
	if at == nil {
		rand.Read(k[:])
		return &k
	}
	ip := at.IP.To4()
	if ip == nil {
		ip = at.IP.To16()
	}
	k = quic.StatelessResetKey(blake2sKeyed(seed, []byte("alligator/2 quic reset"), ip, binary.BigEndian.AppendUint16(nil, uint16(at.Port))))
	return &k
}

// quicServicePorts are ports of services that would answer a packet, e.g. DNS: an attempt that comes from one has
// a forged address. The same list as in s2n-quic, which Rust uses (RFC 9308 8.1).
var quicServicePorts = []int{0, 17, 19, 53, 111, 123, 137, 138, 161, 389, 500}

// fromService says whether an attempt to connect comes from such a port.
func fromService(a net.Addr) bool {
	u, ok := a.(*net.UDPAddr)
	return ok && slices.Contains(quicServicePorts, u.Port)
}

// QUICEndpoint is one UDP port to listen and to dial.
type QUICEndpoint struct {
	Addr      *net.UDPAddr
	socket    quicSocket
	transport *quic.Transport
	listener  *quic.Listener
	dialer    func(ctx context.Context, addr net.Addr) (*quic.Conn, error)
	open      atomic.Int64 // connections, also those that are not complete yet
}

type halfOpenKey struct{}

// quicCount counts a connection until its context ends.
func quicCount(ctx context.Context, e *QUICEndpoint) {
	e.open.Add(1)
	context.AfterFunc(ctx, func() { e.open.Add(-1) })
}

// limitHalfOpen counts the connections that nobody has finished yet.
func limitHalfOpen(e *QUICEndpoint, retryFrom, max int64) {
	var half atomic.Int64
	// a service gets one small packet at most and no connection: it does not come back with the proof (QU6d)
	e.transport.VerifySourceAddress = func(a net.Addr) bool { return half.Load() >= retryFrom || fromService(a) }
	e.transport.ConnContext = func(ctx context.Context, _ *quic.ClientInfo) (context.Context, error) {
		if half.Add(1) > max {
			half.Add(-1)
			return nil, errors.New("too many handshakes")
		}
		quicCount(ctx, e)
		done := sync.OnceFunc(func() { half.Add(-1) })
		context.AfterFunc(ctx, done)
		return context.WithValue(ctx, halfOpenKey{}, done), nil
	}
}

func quicConfig() *quic.Config {
	return &quic.Config{
		HandshakeIdleTimeout:           HandshakeTimeout / 2, // all together twice as long
		MaxIdleTimeout:                 QUICIdle,
		KeepAlivePeriod:                QUICKeepAlive,
		InitialStreamReceiveWindow:     quicFirstWindow,
		MaxStreamReceiveWindow:         QUICStreamWindow,
		InitialConnectionReceiveWindow: 2 * quicFirstWindow,
		MaxConnectionReceiveWindow:     QUICWindow,
		MaxIncomingStreams:             QUICStreams,
		MaxIncomingUniStreams:          -1,
		EnableDatagrams:                true, // for fast data (SPEC 5.7)
	}
}

// noBufferLine: where the system gives the port less room than quic-go asks for, as Linux usually does, it
// writes a line into the log of the program. That is not the place of a library; `alligator run` says it for
// every engine alike (PLANUNG QU4zzb). Whoever has set the variable has decided already.
var noBufferLine = sync.OnceFunc(func() {
	const name = "QUIC_GO_DISABLE_RECEIVE_BUFFER_WARNING"
	if _, set := os.LookupEnv(name); !set {
		os.Setenv(name, "true")
	}
})

// OpenQUIC opens the port. Packets that begin with two zero bits are not QUIC and belong to the own DHT
// (ReadDHTPacket).
func OpenQUIC(o QUICOptions) (*QUICEndpoint, error) {
	at, err := net.ResolveUDPAddr("udp", o.Addr)
	if err != nil {
		return nil, err
	}
	conf, err := quicTLS()
	if err != nil {
		return nil, err
	}
	network := "udp4"
	if at.IP.To4() == nil {
		network = "udp6"
	}
	udp, err := net.ListenUDP(network, at)
	if err != nil {
		return nil, err
	}
	noBufferLine()
	socket := quicSocket{udp}
	own := socket.LocalAddr().(*net.UDPAddr)
	at = own
	if !o.Listen {
		at = nil
	}
	t := &quic.Transport{Conn: socket, ConnectionIDLength: 16, StatelessResetKey: quicResetKey(o.Seed, at)}
	retryFrom, max := o.RetryFrom, o.HalfOpen
	if retryFrom == 0 {
		retryFrom = QUICRetryFrom
	}
	if max == 0 {
		max = QUICHalfOpen
	}
	e := &QUICEndpoint{Addr: own, socket: socket, transport: t}
	limitHalfOpen(e, int64(retryFrom), int64(max))
	e.dialer = func(ctx context.Context, addr net.Addr) (*quic.Conn, error) {
		c, err := t.Dial(ctx, addr, conf, quicConfig())
		if err == nil {
			quicCount(c.Context(), e)
		}
		return c, err
	}
	if o.Listen {
		if e.listener, err = t.Listen(conf, quicConfig()); err != nil {
			CloseQUICEndpoint(e)
			return nil, err
		}
	}
	return e, nil
}

// StopQUIC takes no further connections; the open ones stay, and the endpoint still dials.
func StopQUIC(e *QUICEndpoint) {
	if e.listener != nil {
		e.listener.Close()
	}
}

// waitQUIC waits until every connection has ended, at most for d. A closed one may still be waiting
// for the other side to have its last bytes.
func waitQUIC(e *QUICEndpoint, d time.Duration) {
	for until := time.Now().Add(d); e.open.Load() > 0 && time.Now().Before(until); {
		time.Sleep(5 * time.Millisecond)
	}
}

// CloseQUICEndpoint closes the port and with it all its connections.
func CloseQUICEndpoint(e *QUICEndpoint) {
	e.transport.Close()
	e.socket.Close()
}

// ReadDHTPacket waits for the next packet that is not QUIC. Not for several goroutines at once.
func ReadDHTPacket(ctx context.Context, e *QUICEndpoint, b []byte) (int, net.Addr, error) {
	return e.transport.ReadNonQUICPacket(ctx, b)
}

// WriteDHTPacket sends a packet that is not QUIC from the same port.
func WriteDHTPacket(e *QUICEndpoint, b []byte, addr net.Addr) (int, error) {
	return e.transport.WriteTo(b, addr)
}

// firstStream is the first stream as the net.Conn of a SecureConn.
type firstStream struct {
	*quic.Stream
	conn *quic.Conn
}

func (s firstStream) LocalAddr() net.Addr  { return s.conn.LocalAddr() }
func (s firstStream) RemoteAddr() net.Addr { return s.conn.RemoteAddr() }

// CloseWrite says that nothing more follows.
func (s firstStream) CloseWrite() error { return s.Stream.Close() }

// Close ends the connection. It gives the other side a moment to fetch the last bytes, because the
// end of the connection discards what is still on the way.
func (s firstStream) Close() error {
	s.Stream.CancelRead(0)
	err := s.Stream.Close()
	go func() {
		select {
		case <-s.conn.Context().Done():
		case <-time.After(quicLinger):
			s.conn.CloseWithError(0, "")
		}
	}()
	return err
}

// QUICConn is a connection over QUIC after the handshake.
type QUICConn struct {
	// Control is the first stream. It stays open and has its own keys like every stream (5.5).
	Control *SecureConn
	conn    *quic.Conn
	// keys of the two directions after the handshake; they themselves encrypt nothing (5.5)
	mu         sync.Mutex
	send, recv [32]byte
	over       bool // the connection has ended, and with it the keys
}

// quicFirstStream is the number of the first stream: the first one the dialing side opens (RFC 9000
// 2.1).
const quicFirstStream = 0

// newQUICConn gives the first stream its own keys and keeps those of the connection.
func newQUICConn(control *SecureConn, conn *quic.Conn) *QUICConn {
	t := control.T
	c := &QUICConn{Control: control, conn: conn, send: t.Send.UnsafeKey(), recv: t.Recv.UnsafeKey()}
	t.Send = noise.UnsafeNewCipherState(noiseSuite, TransportStreamKey(c.send, quicFirstStream), 0)
	t.Recv = noise.UnsafeNewCipherState(noiseSuite, TransportStreamKey(c.recv, quicFirstStream), 0)
	control.Streams = c
	context.AfterFunc(conn.Context(), func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.over = true
		clear(c.send[:])
		clear(c.recv[:])
	})
	return c
}

// quicKeys gives the keys of the two directions; net.ErrClosed once the connection has ended.
func quicKeys(c *QUICConn) (send, recv [32]byte, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.over {
		return send, recv, net.ErrClosed
	}
	return c.send, c.recv, nil
}

// DialQUIC dials and exchanges HELLOs, as DialHello does over TCP: with the same attempts for a static
// key (4.1) and for older keys of the network (2.6), each on a connection of its own.
func DialQUIC(ctx context.Context, e *QUICEndpoint, addr *net.UDPAddr, cfg HandshakeConfig, local Hello) (*QUICConn, error) {
	var conn *quic.Conn
	control, err := dialHelloWith(ctx, func(ctx context.Context) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(ctx, HandshakeTimeout)
		defer cancel()
		c, err := e.dialer(ctx, addr)
		if err != nil {
			return nil, err
		}
		s, err := c.OpenStreamSync(ctx)
		if err != nil {
			c.CloseWithError(0, "")
			return nil, err
		}
		conn = c
		return firstStream{s, c}, nil
	}, cfg, local)
	if err != nil {
		return nil, err
	}
	return newQUICConn(control, conn), nil
}

// QUICIncoming is a new connection before the handshake of SPEC 4.
type QUICIncoming struct{ conn *quic.Conn }

// Close refuses the connection.
func (i *QUICIncoming) Close() error { return i.conn.CloseWithError(0, "") }

// AcceptQUIC waits for the next connection. The handshake is left to AcceptQUICHello, so that a slow one
// does not hold up the others.
func AcceptQUIC(ctx context.Context, e *QUICEndpoint) (*QUICIncoming, error) {
	if e.listener == nil {
		return nil, net.ErrClosed
	}
	c, err := e.listener.Accept(ctx)
	if err != nil {
		return nil, err
	}
	if done, ok := c.Context().Value(halfOpenKey{}).(func()); ok {
		done()
	}
	return &QUICIncoming{c}, nil
}

// AcceptQUICHello is the handshake as responder, as AcceptHelloFor does it over TCP. The time counts
// from here until the end, with the wait for the first stream. Who opens a second one before
// HELLO_R does not follow the protocol and is thrown out: nothing but HELLO_I is wanted from
// somebody unknown.
func AcceptQUICHello(i *QUICIncoming, cfg AcceptConfig, local Hello, check func(Hello) error, refsFor func(PeerID) [][]byte) (*QUICConn, error) {
	if cfg.Timeout == 0 {
		cfg.Timeout = HandshakeTimeout
	}
	end := time.Now().Add(cfg.Timeout)
	ctx, cancel := context.WithDeadline(context.Background(), end)
	defer cancel()
	s, err := i.conn.AcceptStream(ctx)
	if err != nil {
		i.conn.CloseWithError(0, "")
		return nil, ErrHandshake
	}
	second := make(chan bool, 1)
	go func() {
		_, err := i.conn.AcceptStream(ctx)
		if err == nil {
			i.conn.CloseWithError(0, "")
		}
		second <- err == nil
	}()
	cfg.Timeout = max(time.Until(end), time.Millisecond)
	control, err := AcceptHelloFor(firstStream{s, i.conn}, cfg, local, func(h Hello) error {
		cancel() // from HELLO_R on, further streams are right
		if <-second {
			return ErrHandshake
		}
		if check != nil {
			return check(h)
		}
		return nil
	}, refsFor)
	if err != nil {
		return nil, err
	}
	return newQUICConn(control, i.conn), nil
}

// CloseQUIC ends the connection at once; what is still on the way is lost.
func CloseQUIC(c *QUICConn) { c.conn.CloseWithError(0, "") }

// QUICClosed says whether the connection has ended, on either side.
func QUICClosed(c *QUICConn) bool { return c.conn.Context().Err() != nil }

// QUICStream is one stream after the handshake, with keys and counters of its own (5.5). One goroutine
// may send while another receives.
type QUICStream struct {
	// ID is the number both sides give it; it goes into the keys.
	ID         uint64
	stream     *quic.Stream
	reader     *bufio.Reader
	conn       *quic.Conn
	send, recv *TransportStreamCipher
}

func newQUICStream(c *QUICConn, s *quic.Stream) (*QUICStream, error) {
	send, recv, err := quicKeys(c)
	if err != nil {
		return nil, err
	}
	id := uint64(s.StreamID())
	return &QUICStream{
		ID: id, stream: s, reader: bufio.NewReaderSize(s, quicReader), conn: c.conn,
		send: NewTransportStreamCipher(send, id), recv: NewTransportStreamCipher(recv, id),
	}, nil
}

// OpenQUICStream opens a stream; it waits while the other side allows no further one. The other side
// learns of it with its first message.
func OpenQUICStream(ctx context.Context, c *QUICConn) (*QUICStream, error) {
	s, err := c.conn.OpenStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	return newQUICStream(c, s)
}

// AcceptQUICStream waits for the next stream of the other side.
func AcceptQUICStream(ctx context.Context, c *QUICConn) (*QUICStream, error) {
	s, err := c.conn.AcceptStream(ctx)
	if err != nil {
		return nil, err
	}
	return newQUICStream(c, s)
}

// SendQUIC sends a message of at most MaxPlaintext bytes.
func SendQUIC(s *QUICStream, plaintext []byte) error {
	msg, err := SealStreamMessage(s.send, plaintext)
	if err != nil {
		return err
	}
	n, err := s.stream.Write(msg)
	bytesSent.Add(uint64(n))
	return err
}

// RecvQUIC gives the next message; io.EOF at the end of the stream, which anybody in the middle can
// bring about (5.5). An error of the encryption ends the whole connection.
func RecvQUIC(s *QUICStream) ([]byte, error) {
	msg, err := ReadStreamMessage(s.reader, s.recv)
	if errors.Is(err, ErrConnection) {
		s.conn.CloseWithError(0, "")
	}
	return msg, err
}

// FinishQUIC says that no more messages follow; the other direction stays open.
func FinishQUIC(s *QUICStream) error { return s.stream.Close() }

// BreakQUIC drops a stream in both directions; the other side sees that it was not finished.
func BreakQUIC(s *QUICStream) {
	s.stream.CancelWrite(0)
	s.stream.CancelRead(0)
}
