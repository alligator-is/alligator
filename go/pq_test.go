package alligator

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"net"
	"sync/atomic"
	"testing"
)

// countConn counts the bytes of a connection at the server.
type countConn struct {
	net.Conn
	in, out *atomic.Int64
}

func (c countConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.in.Add(int64(n))
	return n, err
}

func (c countConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	c.out.Add(int64(n))
	return n, err
}

type pqServer struct {
	addr     string
	conns    atomic.Int64
	in, out  atomic.Int64
	accepted chan *SecureConn
}

// startPQServer accepts connections until the test ends; successful ones go into accepted.
func startPQServer(t *testing.T, cfg AcceptConfig, local Hello) *pqServer {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	s := &pqServer{addr: ln.Addr().String(), accepted: make(chan *SecureConn, 8)}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			s.conns.Add(1)
			go func() {
				sc, err := AcceptHello(countConn{conn, &s.in, &s.out}, cfg, local, nil)
				if err == nil {
					s.accepted <- sc
				}
			}()
		}
	}()
	return s
}

func resetCounts(s *pqServer) {
	s.conns.Store(0)
	s.in.Store(0)
	s.out.Store(0)
}

func pqCfgs(t *testing.T, clientKeys, serverKeys *KeyCache) (HandshakeConfig, AcceptConfig) {
	server, err := NewIdentity(seedOf(2), ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	return HandshakeConfig{Profile: ProfilePQ, AppKey: "test", Seed: seedOf(1), Remote: server.PeerID, Keys: clientKeys},
		AcceptConfig{Handshake: HandshakeConfig{Profile: ProfilePQ, AppKey: "test", Seed: seedOf(2), Keys: serverKeys}, FailureDelay: -1}
}

func pqID(t *testing.T, seed []byte) Identity {
	id, err := NewIdentity(seed, ProfilePQ)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// roundTrip checks the new transport keys in both directions.
func roundTrip(t *testing.T, c, s *SecureConn) {
	t.Helper()
	if err := Send(c, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	if b, err := Recv(s); err != nil || string(b) != "ping" {
		t.Fatalf("Responder: %q %v", b, err)
	}
	if err := Send(s, []byte("pong")); err != nil {
		t.Fatal(err)
	}
	if b, err := Recv(c); err != nil || string(b) != "pong" {
		t.Fatalf("Initiator: %q %v", b, err)
	}
}

func dialPQ(t *testing.T, s *pqServer, cfg HandshakeConfig, features uint64) (*SecureConn, *SecureConn) {
	t.Helper()
	c, err := DialHello(context.Background(), "tcp", s.addr, cfg, Hello{Features: features, ManifestHash: manifestHash()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Conn.Close() })
	sc := <-s.accepted
	t.Cleanup(func() { sc.Conn.Close() })
	return c, sc
}

// First contact without keys: fetch, then connect with static-ek-i, after that the
// normal case. Sizes per SPEC 4.1 (without tokens).
func TestPQFirstContactAndSizes(t *testing.T) {
	for _, level := range []int64{0, 1} {
		cc, ac := pqCfgs(t, NewKeyCache(0), NewKeyCache(0))
		s := startPQServer(t, ac, Hello{ManifestHash: manifestHash()})
		c, sc := dialPQ(t, s, cc, uint64(level))
		pad := 137 * level
		if s.conns.Load() != 2 || s.in.Load()+s.out.Load() != 9632+4*pad {
			t.Errorf("level %d, first contact: %d connections, %d+%d bytes", level, s.conns.Load(), s.in.Load(), s.out.Load())
		}
		if sc.RemoteHello.StaticEK == nil || c.Level != int(level) {
			t.Errorf("static-ek-i missing on the first complete connect")
		}
		roundTrip(t, c, sc)

		resetCounts(s)
		c, sc = dialPQ(t, s, cc, uint64(level))
		if s.conns.Load() != 1 || s.in.Load() != 2467+pad || s.out.Load() != 2253+pad {
			t.Errorf("level %d, warm: %d connections, %d/%d bytes", level, s.conns.Load(), s.in.Load(), s.out.Load())
		}
		if sc.RemoteHello.StaticEK != nil {
			t.Errorf("static-ek-i sent in the normal case")
		}
		roundTrip(t, c, sc)
	}
}

// The initiator knows ek-r and sends static-ek-i on first contact: 5906 bytes.
func TestPQKnownResponderKey(t *testing.T) {
	keys := NewKeyCache(0)
	cc, ac := pqCfgs(t, keys, NewKeyCache(0))
	if err := StoreStaticKey(keys, cc.Remote, pqID(t, seedOf(2)).MLKEM.EncapsulationKey().Bytes()); err != nil {
		t.Fatal(err)
	}
	s := startPQServer(t, ac, Hello{ManifestHash: manifestHash()})
	c, sc := dialPQ(t, s, cc, 0)
	if s.conns.Load() != 1 || s.in.Load()+s.out.Load() != 5906 {
		t.Errorf("%d connections, %d+%d bytes", s.conns.Load(), s.in.Load(), s.out.Load())
	}
	roundTrip(t, c, sc)
}

// The responder has forgotten the initiator's key: kem-ct-i = null, reconnect with
// static-ek-i.
func TestPQResponderForgot(t *testing.T) {
	keys := NewKeyCache(0)
	cc, ac := pqCfgs(t, keys, NewKeyCache(0))
	StoreStaticKey(keys, cc.Remote, pqID(t, seedOf(2)).MLKEM.EncapsulationKey().Bytes())
	MarkKeyKnown(keys, cc.Remote)
	s := startPQServer(t, ac, Hello{ManifestHash: manifestHash()})
	c, sc := dialPQ(t, s, cc, 0)
	if s.conns.Load() != 2 || sc.RemoteHello.StaticEK == nil {
		t.Errorf("%d connections, static-ek-i %v", s.conns.Load(), sc.RemoteHello.StaticEK != nil)
	}
	roundTrip(t, c, sc)
}

// No success without matching keys: pq against classic, static key of a
// different identity in the cache.
func TestPQFailures(t *testing.T) {
	cc, ac := pqCfgs(t, NewKeyCache(0), NewKeyCache(0))
	classic := ac
	classic.Handshake.Profile = ProfileClassic
	s := startPQServer(t, classic, Hello{ManifestHash: manifestHash()})
	if _, err := DialHello(context.Background(), "tcp", s.addr, cc, Hello{ManifestHash: manifestHash()}); err == nil {
		t.Error("pq against classic accepted")
	}
	if StoreStaticKey(NewKeyCache(0), cc.Remote, pqID(t, seedOf(3)).MLKEM.EncapsulationKey().Bytes()) == nil {
		t.Error("foreign static key accepted")
	}
}

// A peer ID mistyped in its hash part is named as such, also when a second address is dead.
func TestPQMistypedPeerID(t *testing.T) {
	keys := NewKeyCache(0)
	cc, ac := pqCfgs(t, keys, NewKeyCache(0))
	s := startPQServer(t, ac, Hello{ManifestHash: manifestHash()})
	typo := []byte(cc.Remote)
	typo[40] ^= 1
	cc.Remote = PeerID(typo)
	if _, err := DialHello(context.Background(), "tcp", s.addr, cc, Hello{ManifestHash: manifestHash()}); !errors.Is(err, ErrStaticKeyHash) {
		t.Errorf("mistyped peer ID: %v", err)
	}
	if n := s.conns.Load(); n != 1 {
		t.Errorf("%d connections, want 1", n)
	}
	if CachedStaticKey(keys, cc.Remote) != nil {
		t.Error("foreign static key in the cache")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dead := ln.Addr().String()
	ln.Close()
	var addrs [][]byte
	for _, a := range []string{s.addr, dead} {
		_, port, _ := net.SplitHostPort(a)
		ma, err := ParseMultiaddr("/ip4/127.0.0.1/tcp/" + port)
		if err != nil {
			t.Fatal(err)
		}
		addrs = append(addrs, ma)
	}
	if _, err := DialAddrs(context.Background(), addrs, cc, Hello{ManifestHash: manifestHash()}); !errors.Is(err, ErrStaticKeyHash) {
		t.Errorf("mistyped peer ID with a dead address: %v", err)
	}
}

// A modified kem-ct-r or kem-ct leads to different keys: the first transport
// message fails (SPEC 4.1). An invalid kem-ek makes the handshake
// fail.
func TestPQTampered(t *testing.T) {
	id := pqID(t, seedOf(1))
	server := pqID(t, seedOf(2))
	for _, which := range []string{"kem-ct-r", "kem-ct", "kem-ek"} {
		keys := NewKeyCache(0)
		cc, ac := pqCfgs(t, keys, NewKeyCache(0))
		StoreStaticKey(keys, cc.Remote, server.MLKEM.EncapsulationKey().Bytes())
		StoreStaticKey(ac.Handshake.Keys, id.PeerID, id.MLKEM.EncapsulationKey().Bytes())
		MarkKeyKnown(keys, cc.Remote)
		a, b := net.Pipe()
		type res struct {
			sc  *SecureConn
			err error
		}
		ch := make(chan res, 1)
		go func() {
			var pr *pqResponse
			sc, err := Accept(b, ac, func(helloI, rs []byte) ([]byte, error) {
				h, err := DecodeHello(helloI, true, ProfilePQ)
				if err != nil {
					return nil, err
				}
				r := Hello{ManifestHash: manifestHash()}
				if pr, err = pqHelloR(ac.Handshake, server, h, &r); err != nil {
					return nil, err
				}
				if which == "kem-ct" {
					r.KEM[0] ^= 1
				}
				return EncodeHello(r, false)
			})
			if err == nil {
				rekey(sc.T, false, pr.ssE, pr.ssR, pr.ssI)
			}
			ch <- res{sc, err}
		}()
		h := Hello{PeerID: id.PeerID, ManifestHash: manifestHash()}
		st, err := pqHelloI(cc, id, &h, false)
		if err != nil {
			t.Fatal(err)
		}
		switch which {
		case "kem-ct-r":
			h.KEMStatic[0] ^= 1
		case "kem-ek":
			h.KEM = bytes.Repeat([]byte{0xff}, KEMKeySize) // coefficients ≥ q
		}
		helloI, _ := EncodeHello(h, true)
		go func() {
			c, helloR, err := Initiate(context.Background(), a, cc, helloI)
			if err != nil {
				return
			}
			r, _ := DecodeHello(helloR, false, ProfilePQ)
			if pqFinishInitiator(cc, id, st, r, c.T) == nil {
				Send(c, []byte("ping"))
			}
		}()
		r := <-ch
		if which == "kem-ek" {
			if r.err == nil {
				t.Error("invalid kem-ek accepted")
			}
			continue
		}
		if r.err != nil {
			t.Fatalf("%s: %v", which, r.err)
		}
		if _, err := Recv(r.sc); err == nil {
			t.Errorf("%s modified: message decrypted anyway", which)
		}
		a.Close()
		b.Close()
	}
}

type pqVector struct {
	Name           string   `json:"name"`
	AppKey         string   `json:"app_key"`
	Features       string   `json:"features"`
	Outcome        string   `json:"outcome"`
	InitSeed       string   `json:"init_seed"`
	InitEphemeral  string   `json:"init_ephemeral"`
	InitKEMRandom  string   `json:"init_kem_random"`
	InitHasRespKey bool     `json:"init_has_resp_key"`
	InitRespKnows  bool     `json:"init_resp_knows_key"`
	RespSeed       string   `json:"resp_seed"`
	RespEphemeral  string   `json:"resp_ephemeral"`
	RespKEMRandom  string   `json:"resp_kem_random"`
	RespHasInitKey bool     `json:"resp_has_init_key"`
	ManifestHash   string   `json:"manifest_hash"`
	Messages       []string `json:"messages"`
	K1PQ           string   `json:"k1_pq"`
	K2PQ           string   `json:"k2_pq"`
}

// Both sides against vectors/noise-ik-pq.json: the own side runs over TCP against a
// counterpart that only replays the messages from the vector.
func TestPQVectors(t *testing.T) {
	var f struct {
		Cases []pqVector `json:"cases"`
	}
	readJSON(t, "../spec/vectors/noise-ik-pq.json", &f)
	for _, v := range f.Cases {
		ini, res := pqID(t, hx(t, v.InitSeed)), pqID(t, hx(t, v.RespSeed))
		features := uint64(0)
		if v.Features == "1" {
			features = 1
		}
		local := Hello{Features: features, ManifestHash: hx(t, v.ManifestHash)}
		m1, m2 := hx(t, v.Messages[0]), hx(t, v.Messages[1])

		// initiator against replayed responder
		keys := NewKeyCache(0)
		if v.InitHasRespKey {
			StoreStaticKey(keys, res.PeerID, res.MLKEM.EncapsulationKey().Bytes())
			if v.InitRespKnows {
				MarkKeyKnown(keys, res.PeerID)
			}
		}
		a, b := net.Pipe()
		got := make(chan []byte, 1)
		go func() {
			m, _ := ReadFrame(b)
			got <- m
			WriteFrame(b, m2)
		}()
		cfg := HandshakeConfig{Profile: ProfilePQ, AppKey: v.AppKey, Seed: ini.Seed[:], Remote: res.PeerID, Keys: keys,
			Random: bytes.NewReader(hx(t, v.InitEphemeral)), KEMRandom: bytes.NewReader(hx(t, v.InitKEMRandom))}
		sc, err := InitiateHello(context.Background(), a, cfg, local)
		if !bytes.Equal(<-got, m1) {
			t.Errorf("%s: message 1 differs", v.Name)
		}
		checkOutcome(t, v, "Initiator", sc, err, true)
		if v.Outcome == "static_key_fetched" && CachedStaticKey(keys, res.PeerID) == nil {
			t.Errorf("%s: ek-r not stored", v.Name)
		}
		a.Close()
		b.Close()

		// responder against replayed initiator
		rkeys := NewKeyCache(0)
		if v.RespHasInitKey {
			StoreStaticKey(rkeys, ini.PeerID, ini.MLKEM.EncapsulationKey().Bytes())
		}
		a, b = net.Pipe()
		go func() {
			WriteFrame(a, m1)
			m, _ := ReadFrame(a)
			got <- m
		}()
		acfg := AcceptConfig{FailureDelay: -1, Handshake: HandshakeConfig{Profile: ProfilePQ, AppKey: v.AppKey, Seed: res.Seed[:], Keys: rkeys,
			Random: bytes.NewReader(hx(t, v.RespEphemeral)), KEMRandom: bytes.NewReader(hx(t, v.RespKEMRandom))}}
		sc, err = AcceptHello(b, acfg, Hello{Features: 0, ManifestHash: hx(t, v.ManifestHash)}, nil)
		if !bytes.Equal(<-got, m2) {
			t.Errorf("%s: message 2 differs", v.Name)
		}
		checkOutcome(t, v, "Responder", sc, err, false)
		a.Close()
		b.Close()
	}
}

func checkOutcome(t *testing.T, v pqVector, side string, sc *SecureConn, err error, initiator bool) {
	t.Helper()
	switch v.Outcome {
	case "ok":
		if err != nil {
			t.Fatalf("%s (%s): %v", v.Name, side, err)
		}
		k1, k2 := sc.T.Send.UnsafeKey(), sc.T.Recv.UnsafeKey()
		if !initiator {
			k1, k2 = k2, k1
		}
		if hex.EncodeToString(k1[:]) != v.K1PQ || hex.EncodeToString(k2[:]) != v.K2PQ {
			t.Errorf("%s (%s): k1'/k2' differ", v.Name, side)
		}
	case "static_key_fetched":
		if (initiator && err != ErrStaticKeyFetched) || (!initiator && err == nil) {
			t.Errorf("%s (%s): %v", v.Name, side, err)
		}
	case "static_key_wanted":
		if (initiator && err != ErrStaticKeyWanted) || (!initiator && err == nil) {
			t.Errorf("%s (%s): %v", v.Name, side, err)
		}
	}
}
