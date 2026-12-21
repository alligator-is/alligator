package wire

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"os"
	"sync"
	"testing"
)

type paddingVectors struct {
	Padme []struct {
		N, Padme, Target int
	} `json:"padme"`
	Padded []struct {
		Name      string `json:"name"`
		DoneBytes int    `json:"done_bytes"`
		Level     int    `json:"level"`
		Length    int    `json:"length"`
		Size      int    `json:"size"`
		Padding   string `json:"padding"`
	} `json:"padded"`
}

func TestPaddingVectors(t *testing.T) {
	raw, err := os.ReadFile("../vectors/padding.json")
	if err != nil {
		t.Fatal(err)
	}
	var v paddingVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	for _, p := range v.Padme {
		if Padme(p.N) != p.Padme || PadTarget(p.N) != p.Target {
			t.Errorf("Padmé(%d) = %d, Ziel %d", p.N, Padme(p.N), PadTarget(p.N))
		}
	}
	for _, p := range v.Padded {
		msg, err := EncodeFrames(Frame{Type: FrameDone, ID: 1, Value: make([]byte, p.DoneBytes), HasValue: true})
		if err != nil || len(msg) != p.Length {
			t.Fatalf("%s: Länge %d", p.Name, len(msg))
		}
		out := PadMessage(append([]byte(nil), msg...), p.Level)
		if len(out) != p.Size || hex.EncodeToString(out[len(msg):]) != p.Padding {
			t.Errorf("%s: %d Byte", p.Name, len(out))
		}
		fs, err := DecodeFrames(out)
		if err != nil || fs[0].Type != FrameDone {
			t.Errorf("%s: aufgefüllte Nachricht nicht lesbar: %v", p.Name, err)
		}
		for _, f := range fs[1:] {
			if f.Type != FramePad || !bytes.Equal(f.Pad, make([]byte, len(f.Pad))) {
				t.Errorf("%s: kein leerer PAD", p.Name)
			}
		}
	}
}

func TestPaddingAllLengths(t *testing.T) {
	for d := 3; d <= MaxPlaintext; d++ {
		if got := len(PadFrames(d)); got != d {
			t.Fatalf("PadFrames(%d) = %d Byte", d, got)
		}
	}
	// Echo im Profil classic: CALL mit 8 Byte wird auf 64 aufgefüllt (82 Byte auf der Leitung).
	call, _ := EncodeFrames(Frame{Type: FrameCall, ID: 1, Method: 8, Args: []any{"hi"}})
	if n := len(PadMessage(call, 1)); n != 64 {
		t.Fatalf("echo: %d", n)
	}
}

func TestBundle(t *testing.T) {
	a := bytes.Repeat([]byte{1}, 40000)
	b := bytes.Repeat([]byte{2}, 25519)
	c := []byte{3}
	got := Bundle([][]byte{a, b, c, c})
	if len(got) != 2 || len(got[0]) != MaxPlaintext || len(got[1]) != 2 {
		t.Fatalf("Bündel: %d", len(got))
	}
	if Bundle(nil) != nil {
		t.Fatal("leer")
	}
}

// 100 gleichzeitige Aufrufe ergeben deutlich weniger als 100 Noise-Nachrichten (je Richtung).
func TestBundling100Calls(t *testing.T) {
	svc := testService(t, nil, nil)
	// Der Aufrufer hält höchstens 64 Aufrufe offen (SPEC 6.5), deshalb reicht die übliche
	// Grenze des Servers auch für 100 gleichzeitige Aufrufe.
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	if _, err := Invoke(context.Background(), c, 8, []any{"vorher"}); err != nil {
		t.Fatal(err)
	}
	s := <-n.conns
	m0, f0 := SentStats(c)
	sm0, sf0 := SentStats(s)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range 100 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if v, err := Invoke(context.Background(), c, 8, []any{int64(i)}); err != nil || v != uint64(i) {
				t.Errorf("Aufruf %d: %v %v", i, v, err)
			}
		}()
	}
	close(start)
	wg.Wait()
	m1, f1 := SentStats(c)
	sm1, sf1 := SentStats(s)
	if f1-f0 != 100 {
		t.Fatalf("Frames: %d", f1-f0)
	}
	t.Logf("Client: 100 CALL in %d Nachrichten; Server: %d DONE in %d Nachrichten", m1-m0, sf1-sf0, sm1-sm0)
	if m1-m0 > 50 || sm1-sm0 > 50 {
		t.Fatalf("zu wenig gebündelt: %d und %d Nachrichten", m1-m0, sm1-sm0)
	}
}

// Auf der Leitung haben die Nachrichten in Stufe 1 die Größen nach Padmé.
func TestPaddingOnTheWire(t *testing.T) {
	svc := testService(t, nil, nil)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	hc, _ := cfgs(t)
	sc, err := DialHello(context.Background(), "tcp", n.addr, hc, Hello{Features: WithMetadataLevel(0, 1), ManifestHash: make([]byte, HashSize)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sc.Conn.Close() })
	for _, k := range []int{0, 100, 5000, 63480} {
		sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: 8, Args: []any{make([]byte, k)}})
		m, err := Recv(sc)
		if err != nil {
			t.Fatal(err)
		}
		fs, _ := DecodeFrames(m)
		done, _ := EncodeFrames(fs[0])
		if len(m) != PadTarget(len(done)) && PadTarget(len(done))-len(done) >= 3 {
			t.Errorf("%d Byte: Nachricht %d statt %d", k, len(m), PadTarget(len(done)))
		}
	}
}
