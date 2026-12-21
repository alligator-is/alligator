package wire

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"math/big"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// MaxNoiseMessage ist die größte Noise-Nachricht (SPEC 3).
	MaxNoiseMessage = 65535
	// MaxPlaintext ist der größte Klartext einer Transport-Nachricht (SPEC 5).
	MaxPlaintext = MaxNoiseMessage - 16
	// HandshakeTimeout ist die längste Dauer eines Handshakes (SPEC 9.2).
	HandshakeTimeout = 10 * time.Second
	// MaxFailureDelay ist die längste Wartezeit vor dem stillen Schließen (SPEC 4).
	MaxFailureDelay = time.Second
)

var (
	ErrFrameLength     = errors.New("wire: ungültige Länge im Längenpräfix")
	ErrMessageTooLarge = errors.New("wire: Klartext größer als 65519 Byte")
	ErrConnection      = errors.New("wire: Verbindungsfehler")
)

// WriteFrame schreibt eine Noise-Nachricht mit 2-Byte-Länge (big endian) (SPEC 3).
func WriteFrame(w io.Writer, msg []byte) error {
	if len(msg) == 0 || len(msg) > MaxNoiseMessage {
		return ErrFrameLength
	}
	b := make([]byte, 2+len(msg))
	binary.BigEndian.PutUint16(b, uint16(len(msg)))
	copy(b[2:], msg)
	_, err := w.Write(b)
	return err
}

// ReadFrame liest eine Noise-Nachricht mit 2-Byte-Länge.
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

// SecureConn ist eine Verbindung nach dem Handshake.
type SecureConn struct {
	Conn net.Conn
	T    *Transport
	// RemoteStatic ist der statische X25519-Schlüssel der Gegenseite.
	RemoteStatic []byte
	// Initiator ist wahr auf der Seite, die die Verbindung aufgebaut hat.
	Initiator bool
	// RemotePeerID der Gegenseite (nach DialHello/AcceptHello).
	RemotePeerID PeerID
	// Hello der Gegenseite und angewandte Metadaten-Stufe (nur nach DialHello/AcceptHello).
	RemoteHello Hello
	Level       int
	writeMu     sync.Mutex
	readMu      sync.Mutex
	// live: Der Responder hat eine gültige Transport-Nachricht des Initiators erhalten (B7).
	live atomic.Bool
}

// MayInitiate sagt, ob diese Seite eigene CALLs und NOTIFYs senden darf. Der Responder
// darf es erst nach der ersten gültigen Transport-Nachricht des Initiators, weil
// Nachricht 1 ein Replay sein kann (SPEC 4, B7).
func MayInitiate(c *SecureConn) bool {
	return c.Initiator || c.live.Load()
}

// AcceptConfig beschreibt die Seite des Responders.
type AcceptConfig struct {
	Handshake HandshakeConfig
	// Timeout des Handshakes; 0 = HandshakeTimeout.
	Timeout time.Duration
	// Längste Wartezeit vor dem stillen Schließen; 0 = MaxFailureDelay, < 0 = keine.
	FailureDelay time.Duration
}

// Respond prüft HELLO_I und den statischen Schlüssel des Initiators und liefert HELLO_R.
// Ein Fehler lässt den Handshake still scheitern.
type Respond func(helloI, remoteStatic []byte) ([]byte, error)

func setNoDelay(c net.Conn) {
	if t, ok := c.(*net.TCPConn); ok {
		t.SetNoDelay(true)
	}
}

// Dial baut eine Verbindung als Initiator auf und liefert HELLO_R der Gegenseite.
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

// Initiate führt den Handshake als Initiator auf einer bestehenden Verbindung aus.
func Initiate(ctx context.Context, conn net.Conn, cfg HandshakeConfig, hello []byte) (*SecureConn, []byte, error) {
	setNoDelay(conn)
	deadline := time.Now().Add(HandshakeTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	conn.SetDeadline(deadline)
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
	conn.SetDeadline(time.Time{})
	return &SecureConn{Conn: conn, T: t, RemoteStatic: hs.PeerStatic(), Initiator: true}, helloR, nil
}

// Accept führt den Handshake als Responder aus. Scheitert er, wird die Verbindung nach
// einer zufälligen Wartezeit ohne Antwort geschlossen (SPEC 4).
func Accept(conn net.Conn, cfg AcceptConfig, respond Respond) (*SecureConn, error) {
	setNoDelay(conn)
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
	hs, err := NewResponder(cfg)
	if err != nil {
		return nil, err
	}
	m1, err := ReadFrame(conn)
	if err != nil {
		return nil, err
	}
	helloI, _, err := ReadHandshake(hs, false, m1)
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
	return &SecureConn{Conn: conn, T: t, RemoteStatic: rs}, nil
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

// Send verschlüsselt einen Klartext (höchstens 65519 Byte) und sendet ihn.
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

// Recv empfängt und entschlüsselt die nächste Nachricht. Bei einem MAC-Fehler oder einer
// ungültigen Länge wird die Verbindung ohne weitere Nachricht geschlossen (SPEC 5.1).
func Recv(c *SecureConn) ([]byte, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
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

// DialHello baut eine Verbindung als Initiator auf und tauscht HELLOs aus. local.PeerID
// wird aus dem Seed gesetzt. Ein ungültiges HELLO_R ist ein Verbindungsfehler. Im Profil
// pq baut DialHello neu auf, wenn erst ein statischer Schlüssel ausgetauscht werden muss
// (SPEC 4.1), höchstens zweimal.
func DialHello(ctx context.Context, network, addr string, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return dialHelloWith(ctx, func() (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, addr)
	}, cfg, local)
}

// DialHelloLocal ist DialHello über den lokalen Transport (11.1): derselbe Handshake,
// damit der Client sicher ist, dass der richtige Knoten die Pipe hält.
func DialHelloLocal(ctx context.Context, path string, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return dialHelloWith(ctx, func() (net.Conn, error) { return DialLocal(ctx, path) }, cfg, local)
}

func dialHelloWith(ctx context.Context, dial func() (net.Conn, error), cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	sendOwn := false
	for attempt := 0; ; attempt++ {
		conn, err := dial()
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

// InitiateHello ist DialHello auf einer bestehenden Verbindung, ohne neuen Aufbau. Im
// Profil pq kann es ErrStaticKeyFetched oder ErrStaticKeyWanted liefern; dann ist die
// Verbindung geschlossen, und ein neuer Aufbau gelingt.
func InitiateHello(ctx context.Context, conn net.Conn, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return initiateHello(ctx, conn, cfg, local, false)
}

func initiateHello(ctx context.Context, conn net.Conn, cfg HandshakeConfig, local Hello, sendOwn bool) (*SecureConn, error) {
	id, err := NewIdentity(cfg.Seed, cfg.Profile)
	if err != nil {
		return nil, err
	}
	local.PeerID = id.PeerID
	if l, _ := MetadataLevel(local.Features); l > SupportedMetadataLevel {
		conn.Close()
		return nil, ErrHello // nicht unterstützte Stufe nicht anbieten
	}
	var pq *pqInitiator
	if cfg.Profile == ProfilePQ {
		if pq, err = pqHelloI(cfg, id, &local, sendOwn); err != nil {
			conn.Close()
			return nil, err
		}
		// Abruf (kem-ct-r = null, 4.1): Die Verbindung trägt keine Frames, token-refs
		// wären umsonst.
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
		// Der Responder meldet die angewandte Stufe; sie darf nicht unter der eigenen liegen.
		if l, _ := MetadataLevel(remote.Features); l < own || l > SupportedMetadataLevel {
			err = ErrHello
		}
	}
	if err == nil && pq != nil {
		if err = pqFinishInitiator(cfg, id, pq, remote, sc.T); err == ErrStaticKeyFetched || err == ErrStaticKeyWanted {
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

// AcceptHello führt den Handshake als Responder aus: HELLO_I prüfen (Format, Peer-ID passt
// zu rs, Profil) und HELLO_R senden. Die Metadaten-Bits in HELLO_R sind die angewandte
// Stufe, also das Maximum aus eigener und gewünschter Stufe. Jeder Fehler lässt den
// Handshake still scheitern. check (optional) kann HELLO_I zusätzlich ablehnen.
func AcceptHello(conn net.Conn, cfg AcceptConfig, local Hello, check func(Hello) error) (*SecureConn, error) {
	var remote Hello
	var pq *pqResponse
	level := 0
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
		if check != nil {
			if err := check(h); err != nil {
				return nil, err
			}
		}
		remote = h
		level = AppliedLevel(local.Features, h.Features)
		if level > SupportedMetadataLevel {
			return nil, ErrHello // Stufe nicht umgesetzt: Handshake scheitert (SPEC 4)
		}
		r := local
		r.PeerID = ""
		r.Features = WithMetadataLevel(local.Features, level)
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
			// Nur Austausch eines statischen Schlüssels: keine Frames, sofort schließen (4.1).
			sc.Conn.Close()
			return nil, ErrHandshake
		}
		rekey(sc.T, false, pq.ssE, pq.ssR, pq.ssI)
	}
	sc.RemoteHello = remote
	sc.RemotePeerID = remote.PeerID
	sc.Level = level
	return sc, nil
}
