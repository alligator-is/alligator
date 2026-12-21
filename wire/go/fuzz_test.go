package wire

// Fuzz-Ziele (Phase 2, Schritt 2.7): Decoder und Zustandsautomat. Startkorpus sind die
// Testvektoren in ../vectors; gefundene Eingaben legt `go test -fuzz` unter
// testdata/fuzz/<Ziel>/ ab, normale Läufe von `go test` prüfen sie mit.
//
//	go test -run '^$' -fuzz '^FuzzValue$' -fuzztime 60s .
//
// Geprüft wird: kein Absturz, kein Hänger, und was ein Decoder annimmt, codiert der
// Encoder wieder zu genau denselben Bytes (kanonisch, SPEC 5.4).

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// vectorHex liefert alle hex-Felder field der Listen lists aus einer Vektor-Datei.
func vectorHex(t testing.TB, file, field string, lists ...string) [][]byte {
	raw, err := os.ReadFile(filepath.Join("..", "vectors", file))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	var out [][]byte
	for _, l := range lists {
		var items []map[string]any
		if err := json.Unmarshal(doc[l], &items); err != nil {
			t.Fatal(err)
		}
		for _, it := range items {
			if s, ok := it[field].(string); ok {
				b, err := hex.DecodeString(s)
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, b)
			}
		}
	}
	return out
}

func FuzzValue(f *testing.F) {
	for _, b := range vectorHex(f, "frames.json", "hex", "values", "invalid_values", "frames", "invalid_frames") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		v, err := DecodeValue(b)
		if err != nil {
			return
		}
		re, err := EncodeValue(v)
		if err != nil {
			t.Fatalf("angenommen, aber nicht codierbar: %v", err)
		}
		if !bytes.Equal(re, b) {
			t.Fatalf("nicht kanonisch angenommen: %x → %x", b, re)
		}
	})
}

func FuzzFrames(f *testing.F) {
	for _, b := range vectorHex(f, "frames.json", "hex", "frames", "invalid_frames") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		fs, err := DecodeFrames(b)
		if err != nil {
			return
		}
		re, err := EncodeFrames(fs...)
		if err != nil {
			t.Fatalf("angenommen, aber nicht codierbar: %v", err)
		}
		if !bytes.Equal(re, b) {
			t.Fatalf("anders codiert: %x → %x", b, re)
		}
	})
}

func FuzzHello(f *testing.F) {
	for _, b := range vectorHex(f, "hello.json", "hex", "valid", "invalid") {
		for mode := range byte(4) {
			f.Add(b, mode)
		}
	}
	f.Fuzz(func(t *testing.T, b []byte, mode byte) {
		initiator, profile := mode&1 != 0, ProfileClassic
		if mode&2 != 0 {
			profile = ProfilePQ
		}
		// Inhalt und Länge von pad ignoriert der Empfänger (SPEC 4): angenommene Bytes
		// sind nicht eindeutig. Geprüft wird, dass das Ergebnis stabil codiert.
		h, err := DecodeHello(b, initiator, profile)
		if err != nil {
			return
		}
		once, err := EncodeHello(h, initiator)
		if err != nil {
			t.Fatalf("angenommen, aber nicht codierbar: %v", err)
		}
		h2, err := DecodeHello(once, initiator, profile)
		if err != nil {
			t.Fatalf("eigene Codierung abgelehnt: %x: %v", once, err)
		}
		twice, err := EncodeHello(h2, initiator)
		if err != nil || !bytes.Equal(twice, once) {
			t.Fatalf("nicht stabil codiert: %x → %x", once, twice)
		}
	})
}

func FuzzManifest(f *testing.F) {
	for _, b := range vectorHex(f, "manifest.json", "hex", "valid", "invalid", "wrong_hash") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		ms, err := DecodeManifest(b)
		if err != nil {
			return
		}
		re, err := EncodeManifest(ms)
		if err != nil {
			t.Fatalf("angenommen, aber nicht codierbar: %v", err)
		}
		if !bytes.Equal(re, b) {
			t.Fatalf("anders codiert: %x → %x", b, re)
		}
	})
}

func FuzzPeerID(f *testing.F) {
	for _, b := range vectorHex(f, "identity.json", "peer_id", "text_valid", "invalid_peer_ids") {
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		p, err := ParsePeerID(b)
		if err != nil {
			return
		}
		q, err := ParsePeerIDText(PeerIDText(p))
		if err != nil || q != p {
			t.Fatalf("Textform kommt nicht zurück: %x %v", b, err)
		}
	})
}

// FuzzCallState spielt Ereignisfolgen auf dem Automaten (Anhang E) ab. Ereignisse der
// Gegenseite sind beliebig, die der Anwendung so, wie eine Bibliothek sie erzeugt.
// Invarianten: Es kommen nie mehr ITEMs bei der Anwendung an, als Credits vergeben
// wurden; es gehen nie mehr ITEMs hinaus, als Credits da waren; ZU bleibt ZU und sendet
// nichts mehr; alle Frames tragen die ID des Aufrufs; das Empfangsfenster bleibt ≤ 16.
func FuzzCallState(f *testing.F) {
	f.Add([]byte{0x03, 0, 1, 2, 1, 7, 1, 2, 0, 9, 0})
	f.Add([]byte{0x13, 0, 0, 0, 0, 3, 3, 4, 0, 10, 0})
	f.Add([]byte{0x02, 2, 0, 2, 0, 7, 0, 7, 0, 4, 0})
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) == 0 {
			return
		}
		callee, kind := data[0]&0x10 != 0, data[0]&3
		s := NewCallState(callee, kind, 42)
		granted, sendable := s.In, s.Out // Credits für Empfang bzw. Senden
		var delivered, consumed, sent uint64
		for i := 1; i+1 < len(data); i += 2 {
			ev := CallEvent{Type: CallEventType(data[i] % 11), N: uint64(data[i+1])}
			switch ev.Type {
			case EvSendItem, EvRecvItem, EvRecvDone, EvFinish:
				ev.Value = uint64(i)
			case EvConsumed:
				if consumed >= delivered {
					continue // die Anwendung meldet nur, was sie bekommen hat
				}
			case EvRecvCredit:
				if data[i+1] == 255 {
					ev.N = MaxFrameUint // sehr große Credits
				}
			}
			before := s
			var r CallStep
			s, r = StepCall(s, ev)
			if before.Phase == PhaseClosed && (s.Phase != PhaseClosed || len(r.Send) > 0) {
				t.Fatalf("ZU verlassen oder gesendet: %v → %+v %+v", ev, s, r)
			}
			if ev.Type == EvRecvCredit && s.Out > before.Out {
				sendable = addCredit(sendable, s.Out-before.Out)
			}
			for _, fr := range r.Send {
				if fr.ID != s.ID {
					t.Fatalf("falsche ID: %+v", fr)
				}
				switch fr.Type {
				case FrameItem:
					sent++
				case FrameCredit:
					granted += fr.N
				}
			}
			switch r.App.Type {
			case AppItem:
				delivered++
			}
			if ev.Type == EvConsumed {
				consumed++
			}
			if delivered > granted {
				t.Fatalf("mehr ITEMs angenommen (%d) als Credits vergeben (%d)", delivered, granted)
			}
			if sent > sendable {
				t.Fatalf("mehr ITEMs gesendet (%d) als Credits da waren (%d)", sent, sendable)
			}
			if s.In > StreamWindow {
				t.Fatalf("Empfangsfenster %d > %d", s.In, StreamWindow)
			}
		}
	})
}

// hugeLengths behaupten riesige Längen oder unbestimmte Länge; sie müssen sofort und
// ohne großen Speicher abgelehnt werden („Speicher begrenzt“, 2.7).
var hugeLengths = []string{"9b000000ffffffffff00", "5b000000ffffffffff00", "bb000000ffffffffff00", "7b000000ffffffffff00", "9a7fffffff00", "84019a7fffffff", "9f00ff", "5f00ff"}

func TestHugeLengths(t *testing.T) {
	for _, h := range hugeLengths {
		b, _ := hex.DecodeString(h)
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		_, errV := DecodeValue(b)
		_, errF := DecodeFrames(b)
		runtime.ReadMemStats(&after)
		if errV == nil || errF == nil {
			t.Fatalf("%s angenommen", h)
		}
		if d := time.Since(start); d > 100*time.Millisecond {
			t.Fatalf("%s: %v", h, d)
		}
		if n := after.TotalAlloc - before.TotalAlloc; n > 1<<20 {
			t.Fatalf("%s: %d Byte belegt", h, n)
		}
	}
}
