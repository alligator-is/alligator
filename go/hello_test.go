package alligator

import (
	"context"
	"encoding/hex"
	"errors"
	"net"
	"strconv"
	"testing"
	"time"
)

type helloVecFile struct {
	Valid []struct {
		Name      string `json:"name"`
		Initiator bool   `json:"initiator"`
		Hello     struct {
			Features     string   `json:"features"`
			PeerID       string   `json:"peer_id"`
			ManifestHash string   `json:"manifest_hash"`
			TokenRefs    []string `json:"token_refs"`
		} `json:"hello"`
		Hex  string `json:"hex"`
		Size int    `json:"size"`
	} `json:"valid"`
	Invalid []struct {
		Initiator bool   `json:"initiator"`
		Hex       string `json:"hex"`
		Reason    string `json:"reason"`
	} `json:"invalid"`
}

func TestHelloVectors(t *testing.T) {
	var f helloVecFile
	readJSON(t, "../spec/vectors/hello.json", &f)
	for _, v := range f.Valid {
		features, _ := strconv.ParseUint(v.Hello.Features, 10, 64)
		in := Hello{Features: features, ManifestHash: hx(t, v.Hello.ManifestHash)}
		if v.Initiator {
			p, err := ParsePeerID(hx(t, v.Hello.PeerID))
			if err != nil {
				t.Fatal(err)
			}
			in.PeerID = p
		}
		for _, r := range v.Hello.TokenRefs {
			in.TokenRefs = append(in.TokenRefs, hx(t, r))
		}
		b, err := EncodeHello(in, v.Initiator)
		if err != nil || hex.EncodeToString(b) != v.Hex || len(b) != v.Size {
			t.Errorf("%s: %x (%v)", v.Name, b, err)
		}
		back, err := DecodeHello(hx(t, v.Hex), v.Initiator, ProfileClassic)
		if err != nil || back.Features != features || back.PeerID != in.PeerID || len(back.TokenRefs) != len(in.TokenRefs) {
			t.Errorf("%s: decode: %v", v.Name, err)
		}
	}
	for _, v := range f.Invalid {
		if _, err := DecodeHello(hx(t, v.Hex), v.Initiator, ProfileClassic); err == nil {
			t.Errorf("accepted: %s", v.Reason)
		}
	}
}

// helloPair sets up a connection with HELLO exchange.
func helloPair(t *testing.T, clientCfg HandshakeConfig, client Hello, serverCfg AcceptConfig, server Hello) (*SecureConn, *SecureConn, error, error) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	type res struct {
		sc  *SecureConn
		err error
	}
	ch := make(chan res, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			ch <- res{nil, err}
			return
		}
		sc, err := AcceptHello(conn, serverCfg, server, nil)
		ch <- res{sc, err}
	}()
	c, cerr := DialHello(context.Background(), "tcp", ln.Addr().String(), clientCfg, client)
	r := <-ch
	return c, r.sc, cerr, r.err
}

func manifestHash() []byte { return make([]byte, HashSize) }

func TestHelloHandshake(t *testing.T) {
	cc, sc := cfgs(t)
	sc.FailureDelay = -1
	for _, x := range []struct{ client, server, want int }{{0, 0, 0}, {1, 0, 1}, {0, 1, 1}, {1, 1, 1}} {
		refs := [][]byte{make([]byte, HashSize)}
		c, s, cerr, serr := helloPair(t, cc, Hello{Features: uint64(x.client), ManifestHash: manifestHash(), TokenRefs: refs},
			sc, Hello{Features: uint64(x.server), ManifestHash: manifestHash()})
		if cerr != nil || serr != nil {
			t.Fatalf("%v / %v", cerr, serr)
		}
		if c.Level != x.want || s.Level != x.want {
			t.Errorf("level %d/%d, expected %d", c.Level, s.Level, x.want)
		}
		if s.RemoteHello.PeerID != mustID(t, cc.Seed).PeerID || len(s.RemoteHello.TokenRefs) != 1 {
			t.Errorf("HELLO_I wrong at the responder")
		}
		// send lock of the responder (B7)
		if !MayInitiate(c) || MayInitiate(s) {
			t.Errorf("MayInitiate before the first message: %v/%v", MayInitiate(c), MayInitiate(s))
		}
		if err := Send(c, []byte{0x80 | 0}); err != nil {
			t.Fatal(err)
		}
		if _, err := Recv(s); err != nil || !MayInitiate(s) {
			t.Errorf("responder locked after the first message (%v)", err)
		}
		c.Conn.Close()
		s.Conn.Close()
	}
}

// The levels 2 and 3 are not defined: whoever requests one makes the handshake fail (SPEC 4).
func TestHelloUnknownLevel(t *testing.T) {
	cc, sc := cfgs(t)
	sc.FailureDelay = -1
	for _, x := range []struct{ client, server int }{{2, 0}, {0, 2}, {2, 2}, {3, 0}, {0, 3}} {
		_, _, cerr, serr := helloPair(t, cc, Hello{Features: uint64(x.client), ManifestHash: manifestHash()},
			sc, Hello{Features: uint64(x.server), ManifestHash: manifestHash()})
		if cerr == nil {
			t.Errorf("level %d/%d: initiator did not fail (responder: %v)", x.client, x.server, serr)
		}
	}
}

func TestHelloPeerIDMismatch(t *testing.T) {
	// The initiator states the peer ID of another identity in the HELLO_I.
	cc, sc := cfgs(t)
	sc.FailureDelay = -1
	other := mustID(t, seedOf(9))
	helloI, err := EncodeHello(Hello{PeerID: other.PeerID, ManifestHash: manifestHash()}, true)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	ch := make(chan error, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			ch <- err
			return
		}
		_, err = AcceptHello(conn, sc, Hello{ManifestHash: manifestHash()}, nil)
		ch <- err
	}()
	_, _, err = Dial(context.Background(), "tcp", ln.Addr().String(), cc, helloI)
	if !errors.Is(err, ErrHandshake) || !errors.Is(<-ch, ErrHandshake) {
		t.Fatalf("handshake with foreign peer ID did not fail: %v", err)
	}
}

func TestHelloCheckRejects(t *testing.T) {
	cc, sc := cfgs(t)
	sc.FailureDelay = -1
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err == nil {
			AcceptHello(conn, sc, Hello{ManifestHash: manifestHash()}, func(Hello) error { return errors.New("no") })
		}
	}()
	_, err = DialHello(context.Background(), "tcp", ln.Addr().String(), cc, Hello{ManifestHash: manifestHash()})
	if !errors.Is(err, ErrHandshake) {
		t.Fatalf("expected ErrHandshake, got %v", err)
	}
}

func TestHelloResponderLevelTooLow(t *testing.T) {
	// A responder that reports a lower level than requested is a connection error.
	cc, sc := cfgs(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err == nil {
			Accept(conn, sc, func(h, rs []byte) ([]byte, error) {
				return EncodeHello(Hello{ManifestHash: manifestHash()}, false)
			})
			time.Sleep(100 * time.Millisecond)
		}
	}()
	_, err = DialHello(context.Background(), "tcp", ln.Addr().String(), cc, Hello{Features: 1, ManifestHash: manifestHash()})
	if !errors.Is(err, ErrConnection) {
		t.Fatalf("expected ErrConnection, got %v", err)
	}
}
