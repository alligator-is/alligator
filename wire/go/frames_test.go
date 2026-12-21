package wire

import (
	"encoding/hex"
	"math"
	"strconv"
	"testing"

	"github.com/fxamacker/cbor/v2"
)

type typedValue struct {
	T string `json:"t"`
	V any    `json:"v"`
}

// fromTyped baut einen Go-Wert aus der typisierten Form der Vektoren.
func fromTyped(t *testing.T, x any) any {
	t.Helper()
	m := x.(map[string]any)
	switch m["t"] {
	case "null":
		return nil
	case "bool":
		return m["v"].(bool)
	case "int":
		s := m["v"].(string)
		if s[0] == '-' {
			i, err := strconv.ParseInt(s, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			return i
		}
		u, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		return u
	case "float":
		switch s := m["v"].(string); s {
		case "NaN":
			return math.NaN()
		case "Infinity":
			return math.Inf(1)
		case "-Infinity":
			return math.Inf(-1)
		case "-0":
			return math.Copysign(0, -1)
		default:
			f, err := strconv.ParseFloat(s, 64)
			if err != nil {
				t.Fatal(err)
			}
			return f
		}
	case "bytes":
		return hx(t, m["v"].(string))
	case "text":
		return m["v"].(string)
	case "array":
		out := []any{}
		for _, e := range m["v"].([]any) {
			out = append(out, fromTyped(t, e))
		}
		return out
	case "map":
		out := map[any]any{}
		for _, p := range m["v"].([]any) {
			kv := p.([]any)
			out[fromTyped(t, kv[0])] = fromTyped(t, kv[1])
		}
		return out
	}
	t.Fatalf("unbekannter Typ %v", m["t"])
	return nil
}

type framesVecFile struct {
	MaxDepth int `json:"max_depth"`
	Values   []struct {
		Name  string `json:"name"`
		Value any    `json:"value"`
		Hex   string `json:"hex"`
	} `json:"values"`
	InvalidValues []struct {
		Hex    string `json:"hex"`
		Reason string `json:"reason"`
	} `json:"invalid_values"`
	Frames []struct {
		Name   string `json:"name"`
		Frames []any  `json:"frames"`
		Hex    string `json:"hex"`
	} `json:"frames"`
	InvalidFrames []struct {
		Hex    string `json:"hex"`
		Reason string `json:"reason"`
	} `json:"invalid_frames"`
}

func TestCBORVectors(t *testing.T) {
	var f framesVecFile
	readJSON(t, "../vectors/frames.json", &f)
	if f.MaxDepth != MaxDepth {
		t.Fatalf("max_depth %d", f.MaxDepth)
	}
	// Unabhängige Gegenprobe: fxamacker/cbor im Modus „Core Deterministic“.
	det, err := cbor.CoreDetEncOptions().EncMode()
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range f.Values {
		b, err := EncodeValue(fromTyped(t, v.Value))
		if err != nil || hex.EncodeToString(b) != v.Hex {
			t.Errorf("%s: %x, erwartet %s (%v)", v.Name, b, v.Hex, err)
		}
		back, err := DecodeValue(hx(t, v.Hex))
		if err != nil {
			t.Errorf("%s: decodieren: %v", v.Name, err)
			continue
		}
		if re, _ := EncodeValue(back); hex.EncodeToString(re) != v.Hex {
			t.Errorf("%s: nicht stabil", v.Name)
		}
		var ref any
		if err := cbor.Unmarshal(hx(t, v.Hex), &ref); err != nil {
			t.Errorf("%s: fxamacker: %v", v.Name, err)
			continue
		}
		rb, err := det.Marshal(ref)
		if err != nil || hex.EncodeToString(rb) != v.Hex {
			t.Errorf("%s: fxamacker codiert %x", v.Name, rb)
		}
	}
	for _, v := range f.InvalidValues {
		if _, err := DecodeValue(hx(t, v.Hex)); err == nil {
			t.Errorf("ungültiger Wert angenommen: %s", v.Reason)
		}
	}
}

func TestFrameVectors(t *testing.T) {
	var f framesVecFile
	readJSON(t, "../vectors/frames.json", &f)
	for _, v := range f.Frames {
		frames, err := DecodeFrames(hx(t, v.Hex))
		if err != nil {
			t.Errorf("%s: %v", v.Name, err)
			continue
		}
		if len(frames) != len(v.Frames) {
			t.Errorf("%s: %d Frames", v.Name, len(frames))
			continue
		}
		var all []byte
		for i, fr := range frames {
			want, _ := EncodeValue(fromTyped(t, v.Frames[i]))
			got, _ := EncodeValue(FrameValue(fr))
			if hex.EncodeToString(got) != hex.EncodeToString(want) {
				t.Errorf("%s: Frame %d", v.Name, i)
			}
			all = append(all, got...)
		}
		re, _ := EncodeFrames(frames...)
		if hex.EncodeToString(re) != v.Hex || hex.EncodeToString(all) != v.Hex {
			t.Errorf("%s: neu codiert %x", v.Name, re)
		}
	}
	for _, v := range f.InvalidFrames {
		if _, err := DecodeFrames(hx(t, v.Hex)); err == nil {
			t.Errorf("ungültiger Frame angenommen: %s", v.Reason)
		}
	}
}

func TestEchoSizes(t *testing.T) {
	// SPEC 6.2: CALL [1,5,8,["hi"]] = 8 Byte, DONE [3,5,"hi"] = 6 Byte.
	c, _ := EncodeFrames(Frame{Type: FrameCall, ID: 5, Method: 8, Args: []any{"hi"}})
	d, _ := EncodeFrames(Frame{Type: FrameDone, ID: 5, Value: "hi", HasValue: true})
	if len(c) != 8 || len(d) != 6 {
		t.Fatalf("CALL %d Byte, DONE %d Byte", len(c), len(d))
	}
}
