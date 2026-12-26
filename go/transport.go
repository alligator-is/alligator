package alligator

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"math/big"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// MaxNoiseMessage is the largest Noise message (SPEC 3).
	MaxNoiseMessage = 65535
	// MaxPlaintext is the largest plaintext of a transport message (SPEC 5).
	MaxPlaintext = MaxNoiseMessage - 16
	// HandshakeTimeout is the longest duration of a handshake (SPEC 9.2).
	HandshakeTimeout = 10 * time.Second
	// MaxFailureDelay is the longest waiting time before silently closing (SPEC 4).
	MaxFailureDelay = time.Second
)

var (
	// ErrFrameLength: a Noise message of length 0 or above MaxNoiseMessage, in the length prefix or
	// when sending (SPEC 3).
	ErrFrameLength = errors.New("alligator: invalid length in length prefix")
	// ErrMessageTooLarge: a plaintext above MaxPlaintext (65519 bytes) does not fit one message.
	ErrMessageTooLarge = errors.New("alligator: plaintext larger than 65519 bytes")
	// ErrConnection: the connection failed (MAC error, invalid length, broken transport) and is
	// closed (SPEC 5.1).
	ErrConnection = errors.New("alligator: connection error")
)

// WriteFrame writes a Noise message with 2-byte length (big endian) (SPEC 3).
func WriteFrame(w io.Writer, msg []byte) error {
	if len(msg) == 0 || len(msg) > MaxNoiseMessage {
		return ErrFrameLength
	}
	b := make([]byte, 2+len(msg))
	binary.BigEndian.PutUint16(b, uint16(len(msg)))
	copy(b[2:], msg)
	n, err := w.Write(b)
	bytesSent.Add(uint64(n))
	return err
}

// ReadFrame reads a Noise message with 2-byte length.
func ReadFrame(r io.Reader) ([]byte, error) {
	var l [2]byte
	if _, err := io.ReadFull(r, l[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint16(l[:])
	if n == 0 {
		return nil, ErrFrameLength
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(r, b); err != nil {
		return nil, err
	}
	return b, nil
}

// SecureConn is a connection after the handshake.
type SecureConn struct {
	Conn net.Conn
	T    *Transport
	// RemoteStatic is the static X25519 key of the other side.
	RemoteStatic []byte
	// Initiator is true on the side that established the connection.
	Initiator bool
	// RemotePeerID of the other side (after DialHello/AcceptHello).
	RemotePeerID PeerID
	// Hello of the other side and applied metadata level (only after DialHello/AcceptHello).
	RemoteHello Hello
	Level       int
	// OldKey, of a node: did the connection come about with an appKey that had been replaced by
	// then (2.6)? Decided once, so that a switch changes nothing for connections that are open.
	OldKey bool
	// Streams, over QUIC (3.2): Conn is only the first stream, every call has one of its own.
	Streams *QUICConn
	writeMu sync.Mutex
	readMu  sync.Mutex
	// live: the responder has received a valid transport message from the initiator (B7).
	live atomic.Bool
	// first: that message, already read by awaitPeer; Recv gives it out next (under readMu).
	first *[]byte
	// named: at the accepting side the features it has named in its own HELLO.
	named uint64
}

// ComesWithOldKey: does the other side still use an appKey that has been replaced (2.6)?
func ComesWithOldKey(c *SecureConn) bool { return c.OldKey }

// isOldKey: has a newer key taken over from this one? Never without net.
func isOldKey(net *NetworkKeys, key string) bool {
	if net == nil {
		return false
	}
	k := net.Now()
	i := slices.Index(k.Accept, key)
	return i < 0 || i > slices.Index(k.Accept, k.Active)
}

// ErrExcluded: the peer is excluded from the network (2.6), nobody dials it.
var ErrExcluded = errors.New("alligator: this peer is excluded from the network")

func refuseExcluded(net *NetworkKeys, peer PeerID) error {
	if net != nil && peer != "" && net.Excluded(peer) {
		return ErrExcluded
	}
	return nil
}

// OlderKeysTried: after the active key at most this many older ones are tried when dialing (2.6).
const OlderKeysTried = 2

// MayInitiate says whether this side may send its own CALLs and NOTIFYs. The responder
// may do so only after the first valid transport message of the initiator, because
// message 1 may be a replay (SPEC 4, B7).
func MayInitiate(c *SecureConn) bool {
	return c.Initiator || c.live.Load()
}

// AcceptConfig describes the responder's side.
type AcceptConfig struct {
	Handshake HandshakeConfig
	// Timeout of the handshake; 0 = HandshakeTimeout.
	Timeout time.Duration
	// Longest waiting time before silently closing; 0 = MaxFailureDelay, < 0 = none.
	FailureDelay time.Duration
}

// Respond checks HELLO_I and the initiator's static key and returns HELLO_R.
// An error makes the handshake fail silently.
type Respond func(helloI, remoteStatic []byte) ([]byte, error)

// KeepAlive of every TCP connection (SPEC 4, PLANUNG LB1): a dead other side is noticed
// after about 60 s without a byte in the protocol.
var KeepAlive = net.KeepAliveConfig{Enable: true, Idle: 30 * time.Second, Interval: 10 * time.Second, Count: 3}

// tuneTCP: no delay (frames are bundled already, SPEC 5) and keepalive.
func tuneTCP(c net.Conn) {
	if t, ok := c.(*net.TCPConn); ok {
		t.SetNoDelay(true)
		t.SetKeepAliveConfig(KeepAlive)
	}
}

// Dial establishes a connection as initiator and returns HELLO_R of the other side.
func Dial(ctx context.Context, network, addr string, cfg HandshakeConfig, hello []byte) (*SecureConn, []byte, error) {
	var d net.Dialer
	conn, err := d.DialContext(ctx, network, addr)
	if err != nil {
		return nil, nil, err
	}
	sc, helloR, err := Initiate(ctx, conn, cfg, hello)
	if err != nil {
		conn.Close()
		return nil, nil, err
	}
	return sc, helloR, nil
}

// Initiate performs the handshake as initiator on an existing connection.
func Initiate(ctx context.Context, conn net.Conn, cfg HandshakeConfig, hello []byte) (*SecureConn, []byte, error) {
	tuneTCP(conn)
	deadline := time.Now().Add(HandshakeTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	conn.SetDeadline(deadline)
	// cancelling ctx ends the handshake at once (e.g. a place among limits.dials, VM17)
	stop := context.AfterFunc(ctx, func() { conn.SetDeadline(time.Unix(1, 0)) })
	defer stop()
	hs, err := NewInitiator(cfg)
	if err != nil {
		return nil, nil, err
	}
	m1, _, err := WriteHandshake(hs, true, hello)
	if err != nil {
		return nil, nil, err
	}
	if err := WriteFrame(conn, m1); err != nil {
		return nil, nil, ErrHandshake
	}
	m2, err := ReadFrame(conn)
	if err != nil {
		return nil, nil, ErrHandshake
	}
	helloR, t, err := ReadHandshake(hs, true, m2)
	if err != nil {
		return nil, nil, err
	}
	if !stop() {
		return nil, nil, ErrHandshake // cancelled meanwhile
	}
	conn.SetDeadline(time.Time{})
	return &SecureConn{Conn: conn, T: t, RemoteStatic: hs.PeerStatic(), Initiator: true}, helloR, nil
}

// Accept performs the handshake as responder. If it fails, the connection is closed
// without an answer after a random waiting time (SPEC 4).
func Accept(conn net.Conn, cfg AcceptConfig, respond Respond) (*SecureConn, error) {
	tuneTCP(conn)
	timeout := cfg.Timeout
	if timeout == 0 {
		timeout = HandshakeTimeout
	}
	conn.SetDeadline(time.Now().Add(timeout))
	sc, err := accept(conn, cfg.Handshake, respond)
	if err != nil {
		failSilently(conn, cfg.FailureDelay)
		return nil, ErrHandshake
	}
	conn.SetDeadline(time.Time{})
	return sc, nil
}

func accept(conn net.Conn, cfg HandshakeConfig, respond Respond) (*SecureConn, error) {
	m1, err := ReadFrame(conn)
	if err != nil {
		return nil, err
	}
	keys := []string{cfg.AppKey}
	if cfg.Net != nil {
		keys = cfg.Net.Now().Accept
	}
	hs, helloI, key, err := ReadFirstMessage(cfg, keys, m1)
	if err != nil {
		return nil, err
	}
	rs := hs.PeerStatic()
	helloR, err := respond(helloI, rs)
	if err != nil {
		return nil, err
	}
	m2, t, err := WriteHandshake(hs, false, helloR)
	if err != nil {
		return nil, err
	}
	if err := WriteFrame(conn, m2); err != nil {
		return nil, err
	}
	return &SecureConn{Conn: conn, T: t, RemoteStatic: rs, OldKey: isOldKey(cfg.Net, key)}, nil
}

func failSilently(conn net.Conn, max time.Duration) {
	if max == 0 {
		max = MaxFailureDelay
	}
	if max > 0 {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(max)))
		if err == nil {
			time.Sleep(time.Duration(n.Int64()))
		}
	}
	conn.Close()
}

// Send encrypts a plaintext (at most 65519 bytes) and sends it.
func Send(c *SecureConn, plaintext []byte) error {
	if len(plaintext) > MaxPlaintext {
		return ErrMessageTooLarge
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	ct, err := c.T.Send.Encrypt(nil, nil, plaintext)
	if err != nil {
		c.Conn.Close()
		return ErrConnection
	}
	return WriteFrame(c.Conn, ct)
}

// Recv receives and decrypts the next message. On a MAC error or an
// invalid length the connection is closed without a further message (SPEC 5.1).
func Recv(c *SecureConn) ([]byte, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	if c.first != nil {
		first := *c.first
		c.first = nil
		return first, nil
	}
	ct, err := ReadFrame(c.Conn)
	if err != nil {
		if errors.Is(err, ErrFrameLength) {
			c.Conn.Close()
			return nil, ErrConnection
		}
		return nil, err
	}
	pt, err := c.T.Recv.Decrypt(nil, nil, ct)
	if err != nil {
		c.Conn.Close()
		return nil, ErrConnection
	}
	c.live.Store(true)
	return pt, nil
}

// awaitPeer waits at the accepting side until the peer has proven with a first valid message that it is
// there, and keeps this message for Recv. Before that the handshake may be the replay of an old message 1,
// and the connection must not count for anything (SPEC 4, 5.2). Not there by deadline: the connection is
// closed.
func awaitPeer(c *SecureConn, deadline time.Time) error {
	c.Conn.SetDeadline(deadline)
	first, err := Recv(c)
	if err != nil {
		c.Conn.Close()
		return err
	}
	c.Conn.SetDeadline(time.Time{})
	c.readMu.Lock()
	defer c.readMu.Unlock()
	c.first = &first
	return nil
}

// DialHello establishes a connection as initiator and exchanges HELLOs. local.PeerID
// is set from the seed. An invalid HELLO_R is a connection error. In profile
// pq DialHello reconnects if a static key has to be exchanged first
// (SPEC 4.1), at most twice.
//
// With cfg.Net it uses the key that applies now. If the other side closes without a word, it may
// not know that key yet: then follow up to OlderKeysTried older ones that still count (2.6), all
// together within HandshakeTimeout.
func DialHello(ctx context.Context, network, addr string, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return dialHelloWith(ctx, func(ctx context.Context) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, addr)
	}, cfg, local)
}

// DialHelloLocal is DialHello over the local transport (11.1): the same handshake,
// so that the client is sure the right node holds the pipe.
func DialHelloLocal(ctx context.Context, path string, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return dialHelloWith(ctx, func(ctx context.Context) (net.Conn, error) { return DialLocal(ctx, path) }, cfg, local)
}

// dialFunc opens the connection under a handshake; ctx counts only until it is open.
type dialFunc func(ctx context.Context) (net.Conn, error)

func dialHelloWith(ctx context.Context, dial dialFunc, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	if cfg.Net == nil {
		return dialHelloKey(ctx, dial, cfg, local)
	}
	if err := refuseExcluded(cfg.Net, cfg.Remote); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, HandshakeTimeout)
	defer cancel()
	var first error
	for _, key := range keysToTry(cfg.Net.Now(), OlderKeysTried) {
		if first != nil && ctx.Err() != nil {
			break
		}
		cfg.AppKey = key
		sc, err := dialHelloKey(ctx, dial, cfg, local)
		if err == nil {
			sc.OldKey = isOldKey(cfg.Net, key)
			return sc, nil
		}
		if first == nil {
			first = err
		}
		// only what a wrong key looks like; everything else would fail again
		if !errors.Is(err, ErrHandshake) {
			break
		}
	}
	return nil, first
}

// dialHelloKey is DialHello with cfg.AppKey alone.
func dialHelloKey(ctx context.Context, dial dialFunc, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	sendOwn := false
	for attempt := 0; ; attempt++ {
		conn, err := dial(ctx)
		if err != nil {
			return nil, err
		}
		sc, err := initiateHello(ctx, conn, cfg, local, sendOwn)
		if err == nil {
			return sc, nil
		}
		conn.Close()
		if attempt >= 2 || (err != ErrStaticKeyFetched && err != ErrStaticKeyWanted) {
			return nil, err
		}
		sendOwn = err == ErrStaticKeyWanted
	}
}

// InitiateHello is DialHello on an existing connection, without reconnecting. In
// profile pq it may return ErrStaticKeyFetched or ErrStaticKeyWanted; then the
// connection is closed, and a new connect succeeds. With cfg.Net only the key that applies now.
func InitiateHello(ctx context.Context, conn net.Conn, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	if err := refuseExcluded(cfg.Net, cfg.Remote); err != nil {
		return nil, err
	}
	if cfg.Net != nil {
		cfg.AppKey = cfg.Net.Now().Active
	}
	sc, err := initiateHello(ctx, conn, cfg, local, false)
	if err != nil {
		return nil, err
	}
	sc.OldKey = isOldKey(cfg.Net, cfg.AppKey)
	return sc, nil
}

func initiateHello(ctx context.Context, conn net.Conn, cfg HandshakeConfig, local Hello, sendOwn bool) (*SecureConn, error) {
	id, err := NewIdentity(cfg.Seed, cfg.Profile)
	if err != nil {
		return nil, err
	}
	local.PeerID = id.PeerID
	if l, _ := MetadataLevel(local.Features); l > SupportedMetadataLevel {
		conn.Close()
		return nil, ErrHello // do not offer an unsupported level
	}
	var pq *pqInitiator
	if cfg.Profile == ProfilePQ {
		if pq, err = pqHelloI(cfg, id, &local, sendOwn); err != nil {
			conn.Close()
			return nil, err
		}
		// Fetch (kem-ct-r = null, 4.1): the connection carries no frames, token-refs
		// would be wasted.
		if local.KEMStatic == nil {
			local.TokenRefs = nil
		}
	}
	helloI, err := EncodeHello(local, true)
	if err != nil {
		return nil, err
	}
	sc, helloR, err := Initiate(ctx, conn, cfg, helloI)
	if err != nil {
		return nil, err
	}
	remote, err := DecodeHello(helloR, false, cfg.Profile)
	own, _ := MetadataLevel(local.Features)
	if err == nil {
		// The responder reports the applied level; it must not be below the own one.
		if l, _ := MetadataLevel(remote.Features); l < own || l > SupportedMetadataLevel {
			err = ErrHello
		}
	}
	if err == nil && pq != nil {
		if err = pqFinishInitiator(cfg, id, pq, remote, sc.T); err == ErrStaticKeyFetched || err == ErrStaticKeyWanted || err == ErrStaticKeyHash {
			conn.Close()
			return nil, err
		}
	}
	if err != nil {
		conn.Close()
		return nil, ErrConnection
	}
	sc.RemoteHello = remote
	sc.RemotePeerID = cfg.Remote
	sc.Level = AppliedLevel(local.Features, remote.Features)
	return sc, nil
}

// AcceptHello performs the handshake as responder: check HELLO_I (format, peer ID matches
// rs, profile) and send HELLO_R. The metadata bits in HELLO_R are the applied
// level, i.e. the maximum of own and requested level. Every error makes the
// handshake fail silently. check (optional) can additionally reject HELLO_I.
func AcceptHello(conn net.Conn, cfg AcceptConfig, local Hello, check func(Hello) error) (*SecureConn, error) {
	return AcceptHelloFor(conn, cfg, local, check, nil)
}

// AcceptHelloFor is AcceptHello with the own token-refs for the peer: refsFor (optional)
// gives the token-refs of HELLO_R once HELLO_I names the peer and replaces
// local.TokenRefs (SPEC 8.7, PLANUNG EL26).
func AcceptHelloFor(conn net.Conn, cfg AcceptConfig, local Hello, check func(Hello) error, refsFor func(PeerID) [][]byte) (*SecureConn, error) {
	var remote Hello
	var pq *pqResponse
	level := 0
	named := uint64(0)
	hc := cfg.Handshake
	sc, err := Accept(conn, cfg, func(helloI, rs []byte) ([]byte, error) {
		h, err := DecodeHello(helloI, true, hc.Profile)
		if err != nil {
			return nil, err
		}
		if PeerIDProfile(h.PeerID) != cfg.Handshake.Profile {
			return nil, ErrHello
		}
		if err := CheckHelloI(h, rs); err != nil {
			return nil, err
		}
		if err := refuseExcluded(hc.Net, h.PeerID); err != nil {
			return nil, err
		}
		if check != nil {
			if err := check(h); err != nil {
				return nil, err
			}
		}
		remote = h
		level = AppliedLevel(local.Features, h.Features)
		if level > SupportedMetadataLevel {
			return nil, ErrHello // level not implemented: handshake fails (SPEC 4)
		}
		r := local
		r.PeerID = ""
		r.Features = WithMetadataLevel(local.Features, level)
		named = r.Features
		if refsFor != nil {
			// the own token-refs for this peer, known only after HELLO_I (PLANUNG EL26)
			r.TokenRefs = refsFor(h.PeerID)
		}
		if hc.Profile == ProfilePQ {
			id, err := NewIdentity(hc.Seed, hc.Profile)
			if err != nil {
				return nil, err
			}
			if pq, err = pqHelloR(hc, id, h, &r); err != nil {
				return nil, err
			}
		}
		return EncodeHello(r, false)
	})
	if err != nil {
		return nil, err
	}
	if hc.Profile == ProfilePQ {
		if pq == nil {
			// Only exchange of a static key: no frames, close immediately (4.1).
			if rc, ok := sc.Conn.(*relayConn); ok {
				rc.closeAfterSending(HandshakeTimeout / 2)
			}
			sc.Conn.Close()
			return nil, ErrHandshake
		}
		rekey(sc.T, false, pq.ssE, pq.ssR, pq.ssI)
	}
	sc.RemoteHello = remote
	sc.RemotePeerID = remote.PeerID
	sc.Level = level
	sc.named = named
	return sc, nil
}
