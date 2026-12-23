package main

import (
	"math"
	"sort"
	"strconv"

	alligator "alligator.is/go"
)

// typed is the language-neutral form of a value in the vectors:
// {"t":"null"} · {"t":"bool","v":true} · {"t":"int","v":"-5"} · {"t":"float","v":"1.5"}
// (also "NaN", "Infinity", "-Infinity", "-0") · {"t":"bytes","v":"hex"} · {"t":"text","v":"…"}
// · {"t":"array","v":[…]} · {"t":"map","v":[[k, v], …]} in canonical order.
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
			kb, _ := alligator.EncodeValue(k)
			pairs = append(pairs, kv{kb, []typed{toTyped(k), toTyped(e)}})
		}
		sort.Slice(pairs, func(i, j int) bool { return string(pairs[i].k) < string(pairs[j].k) })
		out := [][]typed{}
		for _, p := range pairs {
			out = append(out, p.pair)
		}
		return typed{"t": "map", "v": out}
	}
	panic("toTyped: unknown type")
}

// negZero is the float -0.0 (f9 80 00): in canonical CBOR the only whole float below 2^64, and
// never an integer (SPEC 5.4). JS has one type for both and must tell them apart itself.
var negZero = math.Copysign(0, -1)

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

func frameTyped(f alligator.Frame) typed {
	return toTyped(alligator.FrameValue(f))
}

func framesVectors() framesFile {
	f := framesFile{
		Comment: []string{
			"Alligator v2, canonical CBOR and frames (SPEC 5, 6.1, Appendix C; value model: PLANUNG.md section 13). Generated with go/cmd/vectors.",
			"values: value → canonical bytes. Each language builds the value from the typed form, encodes it (= hex) and decodes hex again (= value).",
			"frames: CBOR sequence of frames (plaintext of a transport message); frames contains the frames as typed arrays.",
			"invalid_values / invalid_frames MUST be rejected as connection errors (invalid, non-canonical or not per Appendix C).",
			"max_depth: largest nesting depth of a frame; the frame array counts as level 1.",
		},
		MaxDepth: alligator.MaxDepth,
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
		{"1e300", 1e300}, {"2^64", 18446744073709551616.0}, {"smallest f16 subnormal", math.Ldexp(1, -24)},
		{"largest f16", 65504.5 - 0.5 + 0.25}, {"Infinity", math.Inf(1)}, {"-Infinity", math.Inf(-1)}, {"NaN", math.NaN()},
		{"empty bytes", []byte{}}, {"Bytes", []byte{1, 2, 3}}, {"empty text", ""}, {"Text", "hi"}, {"Unicode", "Grüße 🐊"},
		{"empty array", []any{}}, {"Array", []any{uint64(1), "zwei", []any{nil}}},
		{"empty map", map[any]any{}},
		{"map, sorted", map[any]any{"b": uint64(1), "a": uint64(2), uint64(10): true, int64(-1): false, "aa": nil}},
		{"32 levels", nested(31)},
	}
	for _, x := range vals {
		b, err := alligator.EncodeValue(x.v)
		must(err)
		back, err := alligator.DecodeValue(b)
		must(err)
		if h(mustEnc(back)) != h(b) {
			panic("value not stable: " + x.name)
		}
		f.Values = append(f.Values, valueVec{x.name, toTyped(back), h(b)})
	}
	f.InvalidValues = []hexVec{
		{"", "empty"},
		{"1817", "integer not shortest (23 in 2 bytes instead of 1)"},
		{"190001", "integer not shortest"},
		{"3bffffffffffffffff", "negative integer below −2^63"},
		{"5803010203", "length not shortest"},
		{"9f01ff", "array with indefinite length"},
		{"5f4101ff", "bytes with indefinite length"},
		{"c11a5f5e1000", "tag"},
		{"f7", "undefined"},
		{"f0", "simple value 16"},
		{"f818", "simple value in 2 bytes"},
		{"1c", "reserved additional info 28"},
		{"ff", "break without indefinite length"},
		{"f93c00", "1.0 as float (must be integer)"},
		{"fa3fc00000", "1.5 in 32 bits instead of 16"},
		{"fb3ff8000000000000", "1.5 in 64 bits instead of 16"},
		{"fb7ff8000000000000", "NaN non-canonical"},
		{"f97e01", "NaN with payload"},
		{"62c328", "invalid UTF-8"},
		{"a2616101616101", "duplicate key"},
		{"a2616201616101", "keys not sorted"},
		{"a1410101", "bytes as key"},
		{"a1f601", "null as key"},
		{"a18101", "array as key"},
		{"a1f9800001", "float -0.0 as key"},
		{"a1fa5f80000001", "float 2^64 as key"},
		{"8301", "truncated array"},
		{"6568", "truncated text"},
		{"9b00000000ffffffff", "array length larger than the data"},
		{"0101", "extra bytes after the value"},
		{h(mustEnc(nested(40))), "41 levels"},
	}
	for _, v := range f.InvalidValues {
		if _, err := alligator.DecodeValue(unhex(v.Hex)); err == nil {
			panic("invalid value accepted: " + v.Reason)
		}
	}

	// Frames
	fr := func(name string, frames ...alligator.Frame) {
		b, err := alligator.EncodeFrames(frames...)
		must(err)
		back, err := alligator.DecodeFrames(b)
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
	fr("echo(\"hi\"): CALL", alligator.Frame{Type: alligator.FrameCall, ID: 5, Method: 8, Args: []any{"hi"}})
	fr("echo(\"hi\"): DONE", alligator.Frame{Type: alligator.FrameDone, ID: 5, Value: "hi", HasValue: true})
	fr("NOTIFY", alligator.Frame{Type: alligator.FrameNotify, Method: 3, Args: []any{uint64(1), map[any]any{"x": 1.5}}})
	fr("CALL without arguments, large ID", alligator.Frame{Type: alligator.FrameCall, ID: 1000001, Method: 300, Args: []any{}})
	fr("CALL with ID 2^53 − 1", alligator.Frame{Type: alligator.FrameCall, ID: alligator.MaxFrameUint, Method: 1, Args: []any{uint64(1) << 60}})
	fr("ITEM with null", alligator.Frame{Type: alligator.FrameItem, ID: 2, Value: nil, HasValue: true})
	fr("DONE without result", alligator.Frame{Type: alligator.FrameDone, ID: 7})
	fr("DONE with null", alligator.Frame{Type: alligator.FrameDone, ID: 7, Value: nil, HasValue: true})
	fr("ERROR", alligator.Frame{Type: alligator.FrameError, ID: 9, Code: 499})
	fr("ERROR with text", alligator.Frame{Type: alligator.FrameError, ID: 9, Code: 1001, Message: "kein Platz", HasMessage: true})
	fr("CREDIT", alligator.Frame{Type: alligator.FrameCredit, ID: 3, N: 8})
	fr("PAD", alligator.Frame{Type: alligator.FramePad, Pad: make([]byte, 30)})
	fr("empty sequence")
	fr("bundle of three frames",
		alligator.Frame{Type: alligator.FrameCall, ID: 1, Method: 8, Args: []any{"a"}},
		alligator.Frame{Type: alligator.FrameCall, ID: 3, Method: 8, Args: []any{"b"}},
		alligator.Frame{Type: alligator.FrameCredit, ID: 2, N: 8})
	fr("argument with 32 levels", alligator.Frame{Type: alligator.FrameCall, ID: 1, Method: 1, Args: []any{nested(31)}})

	callHex := func(args string) string { return "84010508" + args }
	f.InvalidFrames = []hexVec{
		{"01", "not an array"},
		{"80", "empty array"},
		{"8107", "type only"},
		{"83070000", "unknown type 7"},
		{"8318ff0000", "unknown type 255"},
		{"8361310000", "type as text"},
		{"83010508", "CALL with 3 elements"},
		{"850105088000", "CALL with 5 elements"},
		{callHex("a0"), "args as map"},
		{callHex("f6"), "args null"},
		{"8401622d310880", "ID as text"},
		{"840120" + "0880", "negative ID"},
		{"8401f93e000880", "ID as float"},
		{"83f980000580", "type as float -0.0 (not NOTIFY)"},
		{"8300f9800080", "NOTIFY: method as float -0.0"},
		{"8401f980000880", "CALL: ID as float -0.0"},
		{"840105f9800080", "CALL: method as float -0.0"},
		{"8302f9800001", "ITEM: ID as float -0.0"},
		{"8203f98000", "DONE: ID as float -0.0"},
		{"8304f980001901f3", "ERROR: ID as float -0.0"},
		{"830405f98000", "ERROR: code as float -0.0"},
		{"8305f9800008", "CREDIT: ID as float -0.0"},
		{"830503f98000", "CREDIT: n as float -0.0"},
		{"83008005", "NOTIFY with swapped method and args"},
		{"820205", "ITEM without value"},
		{"8403050101", "DONE with 4 elements"},
		{"8104", "ERROR without ID"},
		{"830405" + "63343939", "ERROR code as text"},
		{"84040519" + "01f3" + "01", "ERROR message not a string"},
		{"8205" + "03", "CREDIT without n"},
		{"830503" + "20", "CREDIT negative"},
		{"8206" + "60", "PAD with text"},
		{"8306" + "40" + "00", "PAD with 3 elements"},
		{callHex("8161"), "truncated frame"},
		{"8405030801", "CREDIT with 4 elements"},
		{"83050308" + "18", "valid frame, followed by truncated rest"},
		{"8405" + "18" + "05" + "08" + "80", "ID not shortest"},
		{"84011b0020000000000000" + "0880", "ID 2^53 (larger than 2^53 − 1)"},
		{"8300" + "1b0020000000000000" + "80", "NOTIFY: method 2^53"},
		{h(mustEnc([]any{uint64(1), uint64(1), uint64(1), []any{nested(38)}})), "41 levels"},
	}
	for _, v := range f.InvalidFrames {
		if _, err := alligator.DecodeFrames(unhex(v.Hex)); err == nil {
			panic("invalid frame accepted: " + v.Reason)
		}
	}
	return f
}

func mustEnc(v any) []byte {
	b, err := alligator.EncodeValue(v)
	if err != nil {
		// For deliberately too-deep vectors: encode without depth limit.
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
	b, err := alligator.EncodeValue(v)
	must(err)
	return b
}
