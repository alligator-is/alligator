package main

import (
	"context"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"math/big"
	"net"
	"time"

	alligator "alligator.is/go"
	"golang.org/x/crypto/blake2s"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	alpnOnce  = "alligator/2"       // Noise only for the handshake (QU4a)
	alpnTwice = "alligator/2+noise" // Noise inside every stream as well (QU4d)
	ekmLabel  = "EXPORTER-alligator/2"
	appKey    = "quic-spike"
)

// emptyPad is the frame PAD = [6, h”], the confirmation of the keys (QU4b).
var emptyPad = []byte{0x82, 0x06, 0x40}

// testIdentity is the identity of a role in this trial, the same in both languages.
func testIdentity(role string, p alligator.Profile) alligator.Identity {
	seed := sha256.Sum256([]byte("quic-spike " + role))
	id, err := alligator.NewIdentity(seed[:], p)
	check(err)
	return id
}

// noiseConfig is the side `own` of the handshake; both know the static ML-KEM key of the other
// (the usual case of SPEC 4.1). `binding` is bound to the prologue behind the appKey (QU4a).
func noiseConfig(own, other string, p alligator.Profile, binding []byte) alligator.HandshakeConfig {
	me, peer := testIdentity(own, p), testIdentity(other, p)
	keys := alligator.NewKeyCache(4)
	if p == alligator.ProfilePQ {
		check(alligator.StoreStaticKey(keys, peer.PeerID, peer.MLKEM.EncapsulationKey().Bytes()))
		alligator.MarkKeyKnown(keys, peer.PeerID)
	}
	return alligator.HandshakeConfig{Profile: p, AppKey: appKey + hex.EncodeToString(binding), Seed: me.Seed[:], Remote: peer.PeerID, Keys: keys}
}

var hello = alligator.Hello{TokenRefs: [][]byte{}}

func initiate(ctx context.Context, c net.Conn, p alligator.Profile, binding []byte) (*alligator.SecureConn, error) {
	return alligator.InitiateHello(ctx, c, noiseConfig("client", "server", p, binding), hello)
}

func respond(c net.Conn, p alligator.Profile, binding []byte) (*alligator.SecureConn, error) {
	cfg := alligator.AcceptConfig{Handshake: noiseConfig("server", "client", p, binding), FailureDelay: -1}
	return alligator.AcceptHello(c, cfg, hello, nil)
}

// box is one direction of Noise transport messages: ChaCha20-Poly1305 with a counter.
type box struct {
	aead cipher.AEAD
	n    uint64
}

func newBox(key [32]byte) *box {
	a, err := chacha20poly1305.New(key[:])
	check(err)
	return &box{aead: a}
}

// streamBox derives the key of one stream from the key of its direction (QU4d).
func streamBox(key [32]byte, stream uint64) *box {
	h, err := blake2s.New256(key[:])
	check(err)
	h.Write(binary.BigEndian.AppendUint64([]byte("stream"), stream))
	return newBox([32]byte(h.Sum(nil)))
}

func (b *box) nonce() []byte {
	n := make([]byte, 12)
	binary.LittleEndian.PutUint64(n[4:], b.n)
	b.n++
	return n
}

// tlsConfig of both sides: TLS 1.3, a throwaway certificate that nobody checks, no tickets.
func tlsConfig(p alligator.Profile, alpn []string, groups string) *tls.Config {
	curves := []tls.CurveID{tls.X25519}
	if p == alligator.ProfilePQ && groups != "x25519" {
		curves = []tls.CurveID{tls.X25519MLKEM768}
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS13, CurvePreferences: curves, NextProtos: alpn,
		Certificates: []tls.Certificate{throwawayCertificate()}, InsecureSkipVerify: true, SessionTicketsDisabled: true,
	}
}

func throwawayCertificate() tls.Certificate {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	check(err)
	t := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Unix(946684800, 0), NotAfter: time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)}
	der, err := x509.CreateCertificate(rand.Reader, t, t, key.Public(), key)
	check(err)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

var errConfirm = errors.New("no confirmation of the keys")
