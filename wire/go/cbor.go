package wire

import (
	"bytes"
	"encoding/binary"
	"errors"
	"math"
	"sort"
	"unicode/utf8"
)

// Kanonisches CBOR für Wire v2 (Vorschlag in PLANUNG.md, Abschnitt 13):
//
//   - Werte: null, false, true, Ganzzahl (−2^63 … 2^64−1), Gleitkommazahl, Bytes, Text
//     (UTF-8), Array, Map (Schlüssel Text oder Ganzzahl, eindeutig).
//   - Ganzzahlige Gleitkommawerte im Ganzzahlbereich werden als Ganzzahl codiert (−0
//     bleibt Gleitkomma). Gleitkomma in der kürzesten Form (16, 32 oder 64 Bit), die den
//     Wert erhält; NaN = f9 7e00.
//   - Kürzeste Längen und Ganzzahlen, feste Längen, Map-Schlüssel bytewise sortiert
//     (RFC 8949 §4.2.1).
//   - Decoder lehnen alles andere ab, auch nicht kanonische Codierungen.
//
// In Go: nil, bool, uint64 (≥ 0), int64 (< 0), float64, []byte, string, []any und
// map[any]any mit Schlüsseln string, uint64 oder int64.

// MaxDepth ist die größte Schachtelungstiefe eines Frames (das Frame-Array zählt als 1).
const MaxDepth = 40

// ErrCBOR steht für ungültiges oder nicht kanonisches CBOR (Verbindungsfehler, SPEC 5.1).
var ErrCBOR = errors.New("wire: ungültiges oder nicht kanonisches CBOR")

// ErrValue steht für einen Wert, der sich nicht als CBOR für Wire v2 codieren lässt.
var ErrValue = errors.New("wire: Wert nicht codierbar")

// EncodeValue codiert einen Wert kanonisch.
func EncodeValue(v any) ([]byte, error) {
	return appendValue(nil, v, 1)
}

func appendHead(b []byte, major byte, n uint64) []byte {
	m := major << 5
	switch {
	case n < 24:
		return append(b, m|byte(n))
	case n <= math.MaxUint8:
		return append(b, m|24, byte(n))
	case n <= math.MaxUint16:
		return binary.BigEndian.AppendUint16(append(b, m|25), uint16(n))
	case n <= math.MaxUint32:
		return binary.BigEndian.AppendUint32(append(b, m|26), uint32(n))
	default:
		return binary.BigEndian.AppendUint64(append(b, m|27), n)
	}
}

func appendInt(b []byte, i int64) []byte {
	if i >= 0 {
		return appendHead(b, 0, uint64(i))
	}
	return appendHead(b, 1, uint64(-1-i))
}

func appendValue(b []byte, v any, depth int) ([]byte, error) {
	if depth > MaxDepth {
		return nil, ErrValue
	}
	switch x := v.(type) {
	case nil:
		return append(b, 0xf6), nil
	case bool:
		if x {
			return append(b, 0xf5), nil
		}
		return append(b, 0xf4), nil
	case uint64:
		return appendHead(b, 0, x), nil
	case uint:
		return appendHead(b, 0, uint64(x)), nil
	case uint32:
		return appendHead(b, 0, uint64(x)), nil
	case uint16:
		return appendHead(b, 0, uint64(x)), nil
	case uint8:
		return appendHead(b, 0, uint64(x)), nil
	case int64:
		return appendInt(b, x), nil
	case int:
		return appendInt(b, int64(x)), nil
	case int32:
		return appendInt(b, int64(x)), nil
	case int16:
		return appendInt(b, int64(x)), nil
	case int8:
		return appendInt(b, int64(x)), nil
	case float64:
		return appendFloat(b, x), nil
	case float32:
		return appendFloat(b, float64(x)), nil
	case string:
		if !utf8.ValidString(x) {
			return nil, ErrValue
		}
		return append(appendHead(b, 3, uint64(len(x))), x...), nil
	case []byte:
		return append(appendHead(b, 2, uint64(len(x))), x...), nil
	case []any:
		b = appendHead(b, 4, uint64(len(x)))
		for _, e := range x {
			var err error
			if b, err = appendValue(b, e, depth+1); err != nil {
				return nil, err
			}
		}
		return b, nil
	case map[string]any:
		m := make(map[any]any, len(x))
		for k, e := range x {
			m[k] = e
		}
		return appendMap(b, m, depth)
	case map[any]any:
		return appendMap(b, x, depth)
	}
	return nil, ErrValue
}

func appendMap(b []byte, m map[any]any, depth int) ([]byte, error) {
	type entry struct{ k, v []byte }
	entries := make([]entry, 0, len(m))
	for k, v := range m {
		switch k.(type) {
		case string, uint64, int64, int, uint, int32, uint32:
		default:
			return nil, ErrValue
		}
		kb, err := appendValue(nil, k, depth+1)
		if err != nil {
			return nil, err
		}
		vb, err := appendValue(nil, v, depth+1)
		if err != nil {
			return nil, err
		}
		entries = append(entries, entry{kb, vb})
	}
	sort.Slice(entries, func(i, j int) bool { return bytes.Compare(entries[i].k, entries[j].k) < 0 })
	for i := 1; i < len(entries); i++ {
		if bytes.Equal(entries[i].k, entries[i-1].k) {
			return nil, ErrValue // z. B. int 1 und uint 1
		}
	}
	b = appendHead(b, 5, uint64(len(entries)))
	for _, e := range entries {
		b = append(append(b, e.k...), e.v...)
	}
	return b, nil
}

func appendFloat(b []byte, f float64) []byte {
	if f == math.Trunc(f) && !math.IsInf(f, 0) && !(f == 0 && math.Signbit(f)) {
		if f >= 0 && f < 18446744073709551616.0 {
			return appendHead(b, 0, uint64(f))
		}
		if f < 0 && f >= -9223372036854775808.0 {
			return appendInt(b, int64(f))
		}
	}
	if math.IsNaN(f) {
		return append(b, 0xf9, 0x7e, 0x00)
	}
	if f32 := float32(f); float64(f32) == f {
		if h, ok := halfFromFloat32(f32); ok {
			return binary.BigEndian.AppendUint16(append(b, 0xf9), h)
		}
		return binary.BigEndian.AppendUint32(append(b, 0xfa), math.Float32bits(f32))
	}
	return binary.BigEndian.AppendUint64(append(b, 0xfb), math.Float64bits(f))
}

// halfFromFloat32 liefert die 16-Bit-Form, wenn sie den Wert exakt erhält.
func halfFromFloat32(f float32) (uint16, bool) {
	bits := math.Float32bits(f)
	sign := uint16(bits>>16) & 0x8000
	exp := int((bits >> 23) & 0xff)
	mant := bits & 0x7fffff
	switch {
	case exp == 0xff: // Unendlich (NaN wird vorher behandelt)
		return sign | 0x7c00, mant == 0
	case exp == 0:
		return sign, mant == 0
	}
	e := exp - 127
	if e > 15 {
		return 0, false
	}
	if e >= -14 {
		if mant&0x1fff != 0 {
			return 0, false
		}
		return sign | uint16(e+15)<<10 | uint16(mant>>13), true
	}
	full := mant | 1<<23
	shift := uint(-(e + 1))
	if shift >= 32 || full&(1<<shift-1) != 0 {
		return 0, false
	}
	m := full >> shift
	if m >= 1024 {
		return 0, false
	}
	return sign | uint16(m), true
}

func float16ToFloat64(h uint16) float64 {
	sign := 1.0
	if h&0x8000 != 0 {
		sign = -1
	}
	exp := int(h>>10) & 0x1f
	mant := float64(h & 0x3ff)
	switch exp {
	case 0:
		return sign * mant * math.Pow(2, -24)
	case 31:
		if mant == 0 {
			return sign * math.Inf(1)
		}
		return math.NaN()
	}
	return sign * (1 + mant/1024) * math.Pow(2, float64(exp-15))
}

// DecodeValue liest genau einen kanonischen Wert; weitere Bytes sind ein Fehler.
func DecodeValue(b []byte) (any, error) {
	v, n, err := decodeCanonical(b, 1)
	if err != nil {
		return nil, err
	}
	if n != len(b) {
		return nil, ErrCBOR
	}
	return v, nil
}

// DecodeSequencePrefix liest eine CBOR-Folge bis zum ersten Wert, der sich nicht lesen
// lässt (z. B. abgebrochen geschrieben); der Rest wird verworfen.
func DecodeSequencePrefix(b []byte) []any {
	var out []any
	for off := 0; off < len(b); {
		v, n, err := decodeCanonical(b[off:], 1)
		if err != nil {
			break
		}
		out = append(out, v)
		off += n
	}
	return out
}

// DecodeSequence liest eine CBOR-Folge kanonischer Werte (z. B. eine Tagesdatei des
// Audit-Logs).
func DecodeSequence(b []byte) ([]any, error) {
	var out []any
	for off := 0; off < len(b); {
		v, n, err := decodeCanonical(b[off:], 1)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
		off += n
	}
	return out, nil
}

// decodeCanonical liest einen Wert und prüft, dass er kanonisch codiert war.
func decodeCanonical(b []byte, depth int) (any, int, error) {
	v, n, err := decode(b, depth)
	if err != nil {
		return nil, 0, err
	}
	re, err := appendValue(nil, v, depth)
	if err != nil || !bytes.Equal(re, b[:n]) {
		return nil, 0, ErrCBOR
	}
	return v, n, nil
}

func readHead(b []byte) (major byte, ai byte, n uint64, size int, err error) {
	if len(b) < 1 {
		return 0, 0, 0, 0, ErrCBOR
	}
	major, ai = b[0]>>5, b[0]&31
	switch {
	case ai < 24:
		return major, ai, uint64(ai), 1, nil
	case ai == 24 && len(b) >= 2:
		return major, ai, uint64(b[1]), 2, nil
	case ai == 25 && len(b) >= 3:
		return major, ai, uint64(binary.BigEndian.Uint16(b[1:])), 3, nil
	case ai == 26 && len(b) >= 5:
		return major, ai, uint64(binary.BigEndian.Uint32(b[1:])), 5, nil
	case ai == 27 && len(b) >= 9:
		return major, ai, binary.BigEndian.Uint64(b[1:]), 9, nil
	}
	return 0, 0, 0, 0, ErrCBOR // abgeschnitten, reserviert (28–30) oder unbestimmte Länge (31)
}

func decode(b []byte, depth int) (any, int, error) {
	if depth > MaxDepth {
		return nil, 0, ErrCBOR
	}
	major, ai, n, p, err := readHead(b)
	if err != nil {
		return nil, 0, err
	}
	rest := uint64(len(b) - p)
	switch major {
	case 0:
		return n, p, nil
	case 1:
		if n > math.MaxInt64 {
			return nil, 0, ErrCBOR
		}
		return -1 - int64(n), p, nil
	case 2, 3:
		if n > rest {
			return nil, 0, ErrCBOR
		}
		s := b[p : p+int(n)]
		if major == 3 {
			if !utf8.Valid(s) {
				return nil, 0, ErrCBOR
			}
			return string(s), p + int(n), nil
		}
		return append([]byte{}, s...), p + int(n), nil
	case 4:
		if n > rest {
			return nil, 0, ErrCBOR
		}
		arr := make([]any, 0, n)
		for i := uint64(0); i < n; i++ {
			v, m, err := decode(b[p:], depth+1)
			if err != nil {
				return nil, 0, err
			}
			arr = append(arr, v)
			p += m
		}
		return arr, p, nil
	case 5:
		if n > rest/2 {
			return nil, 0, ErrCBOR
		}
		m := make(map[any]any, n)
		for i := uint64(0); i < n; i++ {
			k, kn, err := decode(b[p:], depth+1)
			if err != nil {
				return nil, 0, err
			}
			switch k.(type) {
			case string, uint64, int64:
			default:
				return nil, 0, ErrCBOR
			}
			if _, dup := m[k]; dup {
				return nil, 0, ErrCBOR
			}
			p += kn
			v, vn, err := decode(b[p:], depth+1)
			if err != nil {
				return nil, 0, err
			}
			m[k] = v
			p += vn
		}
		return m, p, nil
	case 7:
		switch ai {
		case 20:
			return false, p, nil
		case 21:
			return true, p, nil
		case 22:
			return nil, p, nil
		case 25:
			return float16ToFloat64(uint16(n)), p, nil
		case 26:
			return float64(math.Float32frombits(uint32(n))), p, nil
		case 27:
			return math.Float64frombits(n), p, nil
		}
	}
	return nil, 0, ErrCBOR // Tags, undefined, andere einfache Werte
}
