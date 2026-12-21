package wire

import (
	"bytes"
	"context"
	"encoding/hex"
	"net"
	"sync/atomic"
	"testing"
)

// countConn zählt die Bytes einer Verbindung beim Server.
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

// startPQServer nimmt Verbindungen an, bis der Test endet; erfolgreiche kommen in accepted.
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

// roundTrip prüft die neuen Transport-Schlüssel in beide Richtungen.
func roundTrip(t *testing.T, c, s *SecureConn) {
	t.Helper()
	if err := Send(c, []byte("hin")); err != nil {
		t.Fatal(err)
	}
	if b, err := Recv(s); err != nil || string(b) != "hin" {
		t.Fatalf("Responder: %q %v", b, err)
	}
	if err := Send(s, []byte("zurück")); err != nil {
		t.Fatal(err)
	}
	if b, err := Recv(c); err != nil || string(b) != "zurück" {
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

// Erster Kontakt ohne Schlüssel: Abruf, dann Aufbau mit static-ek-i, danach der
// Normalfall. Größen nach SPEC 4.1 (ohne Tokens).
func TestPQFirstContactAndSizes(t *testing.T) {
	for _, level := range []int64{0, 1} {
		cc, ac := pqCfgs(t, NewKeyCache(0), NewKeyCache(0))
		s := startPQServer(t, ac, Hello{ManifestHash: manifestHash()})
		c, sc := dialPQ(t, s, cc, uint64(level))
		pad := 137 * level
		if s.conns.Load() != 2 || s.in.Load()+s.out.Load() != 9632+4*pad {
			t.Errorf("Stufe %d, erster Kontakt: %d Verbindungen, %d+%d Byte", level, s.conns.Load(), s.in.Load(), s.out.Load())
		}
		if sc.RemoteHello.StaticEK == nil || c.Level != int(level) {
			t.Errorf("static-ek-i fehlt beim ersten vollständigen Aufbau")
		}
		roundTrip(t, c, sc)

		resetCounts(s)
		c, sc = dialPQ(t, s, cc, uint64(level))
		if s.conns.Load() != 1 || s.in.Load() != 2467+pad || s.out.Load() != 2253+pad {
			t.Errorf("Stufe %d, warm: %d Verbindungen, %d/%d Byte", level, s.conns.Load(), s.in.Load(), s.out.Load())
		}
		if sc.RemoteHello.StaticEK != nil {
			t.Errorf("static-ek-i im Normalfall gesendet")
		}
		roundTrip(t, c, sc)
	}
}

// Der Initiator kennt ek-r und sendet static-ek-i beim ersten Kontakt: 5906 Byte.
func TestPQKnownResponderKey(t *testing.T) {
	keys := NewKeyCache(0)
	cc, ac := pqCfgs(t, keys, NewKeyCache(0))
	if err := StoreStaticKey(keys, cc.Remote, pqID(t, seedOf(2)).MLKEM.EncapsulationKey().Bytes()); err != nil {
		t.Fatal(err)
	}
	s := startPQServer(t, ac, Hello{ManifestHash: manifestHash()})
	c, sc := dialPQ(t, s, cc, 0)
	if s.conns.Load() != 1 || s.in.Load()+s.out.Load() != 5906 {
		t.Errorf("%d Verbindungen, %d+%d Byte", s.conns.Load(), s.in.Load(), s.out.Load())
	}
	roundTrip(t, c, sc)
}

// Der Responder hat den Schlüssel des Initiators vergessen: kem-ct-i = null, Neuaufbau mit
// static-ek-i.
func TestPQResponderForgot(t *testing.T) {
	keys := NewKeyCache(0)
	cc, ac := pqCfgs(t, keys, NewKeyCache(0))
	StoreStaticKey(keys, cc.Remote, pqID(t, seedOf(2)).MLKEM.EncapsulationKey().Bytes())
	MarkKeyKnown(keys, cc.Remote)
	s := startPQServer(t, ac, Hello{ManifestHash: manifestHash()})
	c, sc := dialPQ(t, s, cc, 0)
	if s.conns.Load() != 2 || sc.RemoteHello.StaticEK == nil {
		t.Errorf("%d Verbindungen, static-ek-i %v", s.conns.Load(), sc.RemoteHello.StaticEK != nil)
	}
	roundTrip(t, c, sc)
}

// Ohne passende Schlüssel kein Erfolg: pq gegen classic, statischer Schlüssel einer
// anderen Identität im Cache.
func TestPQFailures(t *testing.T) {
	cc, ac := pqCfgs(t, NewKeyCache(0), NewKeyCache(0))
	classic := ac
	classic.Handshake.Profile = ProfileClassic
	s := startPQServer(t, classic, Hello{ManifestHash: manifestHash()})
	if _, err := DialHello(context.Background(), "tcp", s.addr, cc, Hello{ManifestHash: manifestHash()}); err == nil {
		t.Error("pq gegen classic angenommen")
	}
	if StoreStaticKey(NewKeyCache(0), cc.Remote, pqID(t, seedOf(3)).MLKEM.EncapsulationKey().Bytes()) == nil {
		t.Error("fremder statischer Schlüssel angenommen")
	}
}

// Ein veränderter kem-ct-r oder kem-ct führt zu anderen Schlüsseln: Die erste
// Transport-Nachricht scheitert (SPEC 4.1). Ein ungültiges kem-ek lässt den Handshake
// scheitern.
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
			h.KEM = bytes.Repeat([]byte{0xff}, KEMKeySize) // Koeffizienten ≥ q
		}
		helloI, _ := EncodeHello(h, true)
		go func() {
			c, helloR, err := Initiate(context.Background(), a, cc, helloI)
			if err != nil {
				return
			}
			r, _ := DecodeHello(helloR, false, ProfilePQ)
			if pqFinishInitiator(cc, id, st, r, c.T) == nil {
				Send(c, []byte("hin"))
			}
		}()
		r := <-ch
		if which == "kem-ek" {
			if r.err == nil {
				t.Error("ungültiges kem-ek angenommen")
			}
			continue
		}
		if r.err != nil {
			t.Fatalf("%s: %v", which, r.err)
		}
		if _, err := Recv(r.sc); err == nil {
			t.Errorf("%s verändert: Nachricht trotzdem entschlüsselt", which)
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

// Beide Seiten gegen vectors/noise-ik-pq.json: Die eigene Seite läuft über TCP gegen eine
// Gegenseite, die nur die Nachrichten aus dem Vektor abspielt.
func TestPQVectors(t *testing.T) {
	var f struct {
		Cases []pqVector `json:"cases"`
	}
	readJSON(t, "../vectors/noise-ik-pq.json", &f)
	for _, v := range f.Cases {
		ini, res := pqID(t, hx(t, v.InitSeed)), pqID(t, hx(t, v.RespSeed))
		features := uint64(0)
		if v.Features == "1" {
			features = 1
		}
		local := Hello{Features: features, ManifestHash: hx(t, v.ManifestHash)}
		m1, m2 := hx(t, v.Messages[0]), hx(t, v.Messages[1])

		// Initiator gegen abgespielten Responder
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
			t.Errorf("%s: Nachricht 1 weicht ab", v.Name)
		}
		checkOutcome(t, v, "Initiator", sc, err, true)
		if v.Outcome == "static_key_fetched" && CachedStaticKey(keys, res.PeerID) == nil {
			t.Errorf("%s: ek-r nicht gespeichert", v.Name)
		}
		a.Close()
		b.Close()

		// Responder gegen abgespielten Initiator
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
			t.Errorf("%s: Nachricht 2 weicht ab", v.Name)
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
			t.Errorf("%s (%s): k1'/k2' weichen ab", v.Name, side)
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
