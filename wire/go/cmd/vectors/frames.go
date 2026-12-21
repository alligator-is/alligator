package main

import (
	"math"
	"sort"
	"strconv"

	wire "alligator-wire"
)

// typed ist die sprachneutrale Form eines Werts in den Vektoren:
// {"t":"null"} · {"t":"bool","v":true} · {"t":"int","v":"-5"} · {"t":"float","v":"1.5"}
// (auch "NaN", "Infinity", "-Infinity", "-0") · {"t":"bytes","v":"hex"} · {"t":"text","v":"…"}
// · {"t":"array","v":[…]} · {"t":"map","v":[[k, v], …]} in kanonischer Reihenfolge.
type typed map[string]any

func toTyped(v any) typed {
	switch x := v.(type) {
	case nil:
		return typed{"t": "null"}
	case bool:
		return typed{"t": "bool", "v": x}
	case uint64:
		return typed{"t": "int", "v": strconv.FormatUint(x, 10)}
	case int64:
		return typed{"t": "int", "v": strconv.FormatInt(x, 10)}
	case float64:
		s := strconv.FormatFloat(x, 'g', -1, 64)
		switch {
		case math.IsNaN(x):
			s = "NaN"
		case math.IsInf(x, 1):
			s = "Infinity"
		case math.IsInf(x, -1):
			s = "-Infinity"
		case x == 0 && math.Signbit(x):
			s = "-0"
		}
		return typed{"t": "float", "v": s}
	case []byte:
		return typed{"t": "bytes", "v": h(x)}
	case string:
		return typed{"t": "text", "v": x}
	case []any:
		out := []typed{}
		for _, e := range x {
			out = append(out, toTyped(e))
		}
		return typed{"t": "array", "v": out}
	case map[any]any:
		type kv struct {
			k    []byte
			pair []typed
		}
		var pairs []kv
		for k, e := range x {
			kb, _ := wire.EncodeValue(k)
			pairs = append(pairs, kv{kb, []typed{toTyped(k), toTyped(e)}})
		}
		sort.Slice(pairs, func(i, j int) bool { return string(pairs[i].k) < string(pairs[j].k) })
		out := [][]typed{}
		for _, p := range pairs {
			out = append(out, p.pair)
		}
		return typed{"t": "map", "v": out}
	}
	panic("toTyped: unbekannter Typ")
}

type hexVec struct {
	Hex    string `json:"hex"`
	Reason string `json:"reason"`
}

type valueVec struct {
	Name  string `json:"name"`
	Value typed  `json:"value"`
	Hex   string `json:"hex"`
}

type frameVec struct {
	Name   string  `json:"name"`
	Frames []typed `json:"frames"`
	Hex    string  `json:"hex"`
}

type framesFile struct {
	Comment       []string   `json:"comment"`
	MaxDepth      int        `json:"max_depth"`
	Values        []valueVec `json:"values"`
	InvalidValues []hexVec   `json:"invalid_values"`
	Frames        []frameVec `json:"frames"`
	InvalidFrames []hexVec   `json:"invalid_frames"`
}

func nested(levels int) any {
	var v any = uint64(0)
	for i := 0; i < levels; i++ {
		v = []any{v}
	}
	return v
}

func frameTyped(f wire.Frame) typed {
	return toTyped(wire.FrameValue(f))
}

func framesVectors() framesFile {
	f := framesFile{
		Comment: []string{
			"Alligator Wire v2, kanonisches CBOR und Frames (SPEC 5, 6.1, Anhang C; Wertemodell: PLANUNG.md Abschnitt 13). Erzeugt mit go/cmd/vectors.",
			"values: Wert → kanonische Bytes. Jede Sprache baut den Wert aus der typisierten Form, codiert ihn (= hex) und decodiert hex wieder (= Wert).",
			"frames: CBOR-Sequenz von Frames (Klartext einer Transport-Nachricht); frames enthält die Frames als typisierte Arrays.",
			"invalid_values / invalid_frames MÜSSEN als Verbindungsfehler abgelehnt werden (ungültig, nicht kanonisch oder nicht nach Anhang C).",
			"max_depth: größte Schachtelungstiefe eines Frames; das Frame-Array zählt als Ebene 1.",
		},
		MaxDepth: wire.MaxDepth,
	}
	vals := []struct {
		name string
		v    any
	}{
		{"null", nil}, {"false", false}, {"true", true},
		{"0", uint64(0)}, {"23", uint64(23)}, {"24", uint64(24)}, {"255", uint64(255)}, {"256", uint64(256)},
		{"65535", uint64(65535)}, {"65536", uint64(65536)}, {"2^32", uint64(1) << 32},
		{"2^53+1", uint64(1)<<53 + 1}, {"2^64-1", uint64(math.MaxUint64)},
		{"-1", int64(-1)}, {"-24", int64(-24)}, {"-25", int64(-25)}, {"-2^63", int64(math.MinInt64)},
		{"1.5", 1.5}, {"-0", math.Copysign(0, -1)}, {"0.1", 0.1}, {"100000.5", 100000.5},
		{"1e300", 1e300}, {"2^64", 18446744073709551616.0}, {"kleinste f16 subnormal", math.Ldexp(1, -24)},
		{"größte f16", 65504.5 - 0.5 + 0.25}, {"Infinity", math.Inf(1)}, {"-Infinity", math.Inf(-1)}, {"NaN", math.NaN()},
		{"leere Bytes", []byte{}}, {"Bytes", []byte{1, 2, 3}}, {"leerer Text", ""}, {"Text", "hi"}, {"Unicode", "Grüße 🐊"},
		{"leeres Array", []any{}}, {"Array", []any{uint64(1), "zwei", []any{nil}}},
		{"leere Map", map[any]any{}},
		{"Map, sortiert", map[any]any{"b": uint64(1), "a": uint64(2), uint64(10): true, int64(-1): false, "aa": nil}},
		{"32 Ebenen", nested(31)},
	}
	for _, x := range vals {
		b, err := wire.EncodeValue(x.v)
		must(err)
		back, err := wire.DecodeValue(b)
		must(err)
		if h(mustEnc(back)) != h(b) {
			panic("Wert nicht stabil: " + x.name)
		}
		f.Values = append(f.Values, valueVec{x.name, toTyped(back), h(b)})
	}
	f.InvalidValues = []hexVec{
		{"", "leer"},
		{"1817", "Ganzzahl nicht kürzest (23 in 2 Byte statt 1)"},
		{"190001", "Ganzzahl nicht kürzest"},
		{"3bffffffffffffffff", "negative Ganzzahl unter −2^63"},
		{"5803010203", "Länge nicht kürzest"},
		{"9f01ff", "Array mit unbestimmter Länge"},
		{"5f4101ff", "Bytes mit unbestimmter Länge"},
		{"c11a5f5e1000", "Tag"},
		{"f7", "undefined"},
		{"f0", "einfacher Wert 16"},
		{"f818", "einfacher Wert in 2 Byte"},
		{"1c", "reservierte Zusatzinfo 28"},
		{"ff", "break ohne unbestimmte Länge"},
		{"f93c00", "1.0 als Gleitkomma (muss Ganzzahl sein)"},
		{"fa3fc00000", "1.5 in 32 Bit statt 16"},
		{"fb3ff8000000000000", "1.5 in 64 Bit statt 16"},
		{"fb7ff8000000000000", "NaN nicht kanonisch"},
		{"f97e01", "NaN mit Nutzlast"},
		{"62c328", "ungültiges UTF-8"},
		{"a2616101616101", "doppelter Schlüssel"},
		{"a2616201616101", "Schlüssel nicht sortiert"},
		{"a1410101", "Bytes als Schlüssel"},
		{"a1f601", "null als Schlüssel"},
		{"a18101", "Array als Schlüssel"},
		{"8301", "abgeschnittenes Array"},
		{"6568", "abgeschnittener Text"},
		{"9b00000000ffffffff", "Array-Länge größer als die Daten"},
		{"0101", "zusätzliche Bytes nach dem Wert"},
		{h(mustEnc(nested(40))), "41 Ebenen"},
	}
	for _, v := range f.InvalidValues {
		if _, err := wire.DecodeValue(unhex(v.Hex)); err == nil {
			panic("ungültiger Wert angenommen: " + v.Reason)
		}
	}

	// Frames
	fr := func(name string, frames ...wire.Frame) {
		b, err := wire.EncodeFrames(frames...)
		must(err)
		back, err := wire.DecodeFrames(b)
		must(err)
		if len(back) != len(frames) {
			panic("Frames: " + name)
		}
		var ts []typed
		for _, x := range back {
			ts = append(ts, frameTyped(x))
		}
		if ts == nil {
			ts = []typed{}
		}
		f.Frames = append(f.Frames, frameVec{name, ts, h(b)})
	}
	fr("echo(\"hi\"): CALL", wire.Frame{Type: wire.FrameCall, ID: 5, Method: 8, Args: []any{"hi"}})
	fr("echo(\"hi\"): DONE", wire.Frame{Type: wire.FrameDone, ID: 5, Value: "hi", HasValue: true})
	fr("NOTIFY", wire.Frame{Type: wire.FrameNotify, Method: 3, Args: []any{uint64(1), map[any]any{"x": 1.5}}})
	fr("CALL ohne Argumente, große ID", wire.Frame{Type: wire.FrameCall, ID: 1000001, Method: 300, Args: []any{}})
	fr("CALL mit ID 2^53 − 1", wire.Frame{Type: wire.FrameCall, ID: wire.MaxFrameUint, Method: 1, Args: []any{uint64(1) << 60}})
	fr("ITEM mit null", wire.Frame{Type: wire.FrameItem, ID: 2, Value: nil, HasValue: true})
	fr("DONE ohne Ergebnis", wire.Frame{Type: wire.FrameDone, ID: 7})
	fr("DONE mit null", wire.Frame{Type: wire.FrameDone, ID: 7, Value: nil, HasValue: true})
	fr("ERROR", wire.Frame{Type: wire.FrameError, ID: 9, Code: 499})
	fr("ERROR mit Text", wire.Frame{Type: wire.FrameError, ID: 9, Code: 1001, Message: "kein Platz", HasMessage: true})
	fr("CREDIT", wire.Frame{Type: wire.FrameCredit, ID: 3, N: 8})
	fr("PAD", wire.Frame{Type: wire.FramePad, Pad: make([]byte, 30)})
	fr("leere Sequenz")
	fr("Bündel aus drei Frames",
		wire.Frame{Type: wire.FrameCall, ID: 1, Method: 8, Args: []any{"a"}},
		wire.Frame{Type: wire.FrameCall, ID: 3, Method: 8, Args: []any{"b"}},
		wire.Frame{Type: wire.FrameCredit, ID: 2, N: 8})
	fr("Argument mit 32 Ebenen", wire.Frame{Type: wire.FrameCall, ID: 1, Method: 1, Args: []any{nested(31)}})

	callHex := func(args string) string { return "84010508" + args }
	f.InvalidFrames = []hexVec{
		{"01", "kein Array"},
		{"80", "leeres Array"},
		{"8107", "nur Typ"},
		{"83070000", "unbekannter Typ 7"},
		{"8318ff0000", "unbekannter Typ 255"},
		{"8361310000", "Typ als Text"},
		{"83010508", "CALL mit 3 Elementen"},
		{"850105088000", "CALL mit 5 Elementen"},
		{callHex("a0"), "args als Map"},
		{callHex("f6"), "args null"},
		{"8401622d310880", "ID als Text"},
		{"840120" + "0880", "negative ID"},
		{"8401f93e000880", "ID als Gleitkomma"},
		{"83008005", "NOTIFY mit vertauschter Methode und args"},
		{"820205", "ITEM ohne Wert"},
		{"8403050101", "DONE mit 4 Elementen"},
		{"8104", "ERROR ohne ID"},
		{"830405" + "63343939", "ERROR-Code als Text"},
		{"84040519" + "01f3" + "01", "ERROR-Meldung keine Zeichenkette"},
		{"8205" + "03", "CREDIT ohne n"},
		{"830503" + "20", "CREDIT negativ"},
		{"8206" + "60", "PAD mit Text"},
		{"8306" + "40" + "00", "PAD mit 3 Elementen"},
		{callHex("8161"), "abgeschnittener Frame"},
		{"8405030801", "CREDIT mit 4 Elementen"},
		{"83050308" + "18", "gültiger Frame, danach abgeschnittener Rest"},
		{"8405" + "18" + "05" + "08" + "80", "ID nicht kürzest"},
		{"84011b0020000000000000" + "0880", "ID 2^53 (größer als 2^53 − 1)"},
		{"8300" + "1b0020000000000000" + "80", "NOTIFY: Methode 2^53"},
		{h(mustEnc([]any{uint64(1), uint64(1), uint64(1), []any{nested(38)}})), "41 Ebenen"},
	}
	for _, v := range f.InvalidFrames {
		if _, err := wire.DecodeFrames(unhex(v.Hex)); err == nil {
			panic("ungültiger Frame angenommen: " + v.Reason)
		}
	}
	return f
}

func mustEnc(v any) []byte {
	b, err := wire.EncodeValue(v)
	if err != nil {
		// Für bewusst zu tiefe Vektoren: ohne Tiefengrenze codieren.
		return encodeNoLimit(v)
	}
	return b
}

func encodeNoLimit(v any) []byte {
	if a, ok := v.([]any); ok {
		out := []byte{0x80 | byte(len(a))}
		for _, e := range a {
			out = append(out, encodeNoLimit(e)...)
		}
		return out
	}
	b, err := wire.EncodeValue(v)
	must(err)
	return b
}
