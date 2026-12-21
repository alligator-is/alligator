package wire

import (
	"context"
	"encoding/hex"
	"errors"
	"net"
	"testing"
	"time"
)

type maVecFile struct {
	Valid []struct {
		Text string `json:"text"`
		Hex  string `json:"hex"`
		Dial string `json:"dial"`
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
	readJSON(t, "../vectors/multiaddr.json", &v)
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
			t.Fatalf("%s: wählen %q statt %q", x.Text, d, x.Dial)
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

// silentListener nimmt Verbindungen an und antwortet nie (Versuch hängt).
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

// closingListener nimmt an und schließt sofort (Versuch scheitert sofort; ein abgelehnter
// Aufbau dauert unter Windows je nach Laufzeit bis zu 2 s).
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

	// Der erste Versuch hängt: der zweite beginnt nach 250 ms und gewinnt.
	t0 := time.Now()
	sc, err := DialAddrs(ctx, [][]byte{tcpMa(t, silentListener(t)), tcpMa(t, n.addr)}, hc, hello)
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d < HappyEyeballsDelay || d > 5*time.Second {
		t.Fatalf("Dauer %v", d)
	}
	if sc.RemotePeerID != hc.Remote {
		t.Fatal("falscher Knoten")
	}
	sc.Conn.Close()

	// Nicht wählbar und sofort geschlossen: der nächste Versuch beginnt sofort.
	t0 = time.Now()
	sc, err = dialAddrs(ctx, [][]byte{mustMa(t, "/tcp/1"), tcpMa(t, closingListener(t)), tcpMa(t, n.addr)}, hc, hello, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d >= 1500*time.Millisecond {
		t.Fatalf("Dauer %v, nach einem Fehler soll der nächste Versuch sofort beginnen (Versatz hier 2 s)", d)
	}
	sc.Conn.Close()

	// Falscher Knoten an der Adresse: der Handshake scheitert, es gibt keinen Treffer.
	other := hc
	other.Remote = PeerID(mustIdentity(t, seedOf(9)).PeerID)
	if _, err := DialAddrs(ctx, [][]byte{tcpMa(t, n.addr)}, other, hello); err == nil {
		t.Fatal("falscher Knoten angenommen")
	}
	if _, err := DialAddrs(ctx, [][]byte{mustMa(t, "/ip4/1.2.3.4")}, hc, hello); !errors.Is(err, ErrMultiaddr) {
		t.Fatal(err)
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
