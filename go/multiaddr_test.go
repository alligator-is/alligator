package alligator

import (
	"context"
	"encoding/hex"
	"errors"
	"net"
	"strings"
	"testing"
	"time"
)

type maVecFile struct {
	Valid []struct {
		Text string `json:"text"`
		Hex  string `json:"hex"`
		Dial string `json:"dial"`
		WS   string `json:"ws"`
		Peer bool   `json:"peer"`
	} `json:"valid"`
	Aliases []struct {
		Text      string `json:"text"`
		Canonical string `json:"canonical"`
	} `json:"aliases"`
	InvalidTexts []struct {
		Text   string `json:"text"`
		Reason string `json:"reason"`
	} `json:"invalid_texts"`
	InvalidBytes []struct {
		Hex    string `json:"hex"`
		Reason string `json:"reason"`
	} `json:"invalid_bytes"`
}

func TestMultiaddrVectors(t *testing.T) {
	var v maVecFile
	readJSON(t, "../spec/vectors/multiaddr.json", &v)
	for _, x := range v.Valid {
		b, err := ParseMultiaddr(x.Text)
		if err != nil || hex.EncodeToString(b) != x.Hex {
			t.Fatalf("%s: %x %v", x.Text, b, err)
		}
		s, err := MultiaddrText(b)
		if err != nil || s != x.Text {
			t.Fatalf("%s: %s %v", x.Text, s, err)
		}
		d := ""
		if n, a, err := DialTarget(b); err == nil {
			d = n + " " + a
		}
		if d != x.Dial {
			t.Fatalf("%s: dial %q instead of %q", x.Text, d, x.Dial)
		}
		w := ""
		if wt, err := WebSocketTarget(b); err == nil {
			w = wt.Network + " " + wt.URL
		}
		if w != x.WS {
			t.Fatalf("%s: ws %q instead of %q", x.Text, w, x.WS)
		}
		if err := CheckPeerAddr(b); (err == nil) != x.Peer {
			t.Fatalf("%s: address of a peer: %v instead of %v", x.Text, err, x.Peer)
		}
	}
	for _, x := range v.Aliases {
		b, err := ParseMultiaddr(x.Text)
		if err != nil {
			t.Fatal(x.Text, err)
		}
		if s, _ := MultiaddrText(b); s != x.Canonical {
			t.Fatalf("%s: %s", x.Text, s)
		}
	}
	for _, x := range v.InvalidTexts {
		if _, err := ParseMultiaddr(x.Text); !errors.Is(err, ErrMultiaddr) {
			t.Fatalf("%q (%s): %v", x.Text, x.Reason, err)
		}
	}
	for _, x := range v.InvalidBytes {
		b, _ := hex.DecodeString(x.Hex)
		if _, err := MultiaddrText(b); !errors.Is(err, ErrMultiaddr) {
			t.Fatalf("%s (%s): %v", x.Hex, x.Reason, err)
		}
	}
}

func mustMa(t *testing.T, s string) []byte {
	t.Helper()
	b, err := ParseMultiaddr(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// silentListener accepts connections and never answers (attempt hangs).
func silentListener(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var held []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			held = append(held, c)
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		for _, c := range held {
			c.Close()
		}
	})
	return ln.Addr().String()
}

// closingListener accepts and closes immediately (attempt fails immediately; a refused
// connect takes up to 2 s on Windows depending on the runtime).
func closingListener(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	t.Cleanup(func() { ln.Close() })
	return ln.Addr().String()
}

func tcpMa(t *testing.T, hostport string) []byte {
	t.Helper()
	h, p, _ := net.SplitHostPort(hostport)
	return mustMa(t, "/ip4/"+h+"/tcp/"+p)
}

func TestDialAddrsHappyEyeballs(t *testing.T) {
	svc := testService(t, nil, nil)
	n := startNode(t, svc, RPCConfig{}, DefaultLimits())
	hc, _ := cfgs(t)
	hello := Hello{ManifestHash: svc.ManifestHash}
	ctx := context.Background()

	// The first attempt hangs: the second starts after 250 ms and wins.
	t0 := time.Now()
	sc, err := DialAddrs(ctx, [][]byte{tcpMa(t, silentListener(t)), tcpMa(t, n.addr)}, hc, hello)
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d < HappyEyeballsDelay || d > 5*time.Second {
		t.Fatalf("duration %v", d)
	}
	if sc.RemotePeerID != hc.Remote {
		t.Fatal("wrong node")
	}
	sc.Conn.Close()

	// Not dialable and closed immediately: the next attempt starts immediately.
	_, port, _ := net.SplitHostPort(n.addr)
	quic := mustMa(t, "/ip4/127.0.0.1/udp/"+port+"/quic-v1")
	quicRelay := mustMa(t, "/ip4/127.0.0.1/udp/"+port+"/quic-v1/alg-relay/"+PeerIDText(hc.Remote))
	t0 = time.Now()
	sc, err = dialAddrs(ctx, [][]byte{mustMa(t, "/tcp/1"), quic, quicRelay, tcpMa(t, closingListener(t)), tcpMa(t, n.addr)}, hc, hello, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d >= 1500*time.Millisecond {
		t.Fatalf("duration %v, after an error the next attempt should start immediately (offset here 2 s)", d)
	}
	sc.Conn.Close()

	// Wrong node at the address: the handshake fails, there is no hit.
	other := hc
	other.Remote = PeerID(mustIdentity(t, seedOf(9)).PeerID)
	if _, err := DialAddrs(ctx, [][]byte{tcpMa(t, n.addr)}, other, hello); err == nil {
		t.Fatal("wrong node accepted")
	}
	if _, err := DialAddrs(ctx, [][]byte{mustMa(t, "/ip4/1.2.3.4")}, hc, hello); !errors.Is(err, ErrMultiaddr) {
		t.Fatal(err)
	}
	for _, a := range [][]byte{quic, quicRelay} {
		if _, err := DialAddrs(ctx, [][]byte{a}, hc, hello); !errors.Is(err, ErrMultiaddr) || !strings.Contains(err.Error(), "not dialable") {
			t.Fatal(err)
		}
	}
	if _, err := DialAddrs(ctx, nil, hc, hello); !errors.Is(err, ErrMultiaddr) {
		t.Fatal(err)
	}
}

func mustIdentity(t *testing.T, seed []byte) Identity {
	t.Helper()
	id, err := NewIdentity(seed, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	return id
}
