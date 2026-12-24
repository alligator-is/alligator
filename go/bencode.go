package alligator

// Bencoding (BEP 3) for the packets of the Mainline DHT (SPEC 2.5): integers, byte strings, lists
// and dictionaries. Whoever sends such a packet is a stranger, so reading has limits: at most
// BencodeMax bytes, BencodeDepth levels, integers up to ±(2^53 − 1) and every number in its only
// form. Same as js/src/bencode.ts and rust/src/bencode.rs, checked with vectors/mainline.json.

import (
	"errors"
	"maps"
	"slices"
	"strconv"
)

const (
	// BencodeMax is the longest input when reading: the size of the largest packet that counts.
	BencodeMax = 1500
	// BencodeDepth: so many lists and dictionaries inside each other at most.
	BencodeDepth = 8
)

// ErrBencode: not exactly one value in valid bencoding.
var ErrBencode = errors.New("alligator: invalid bencoding")

// EncodeBencode encodes int64, []byte, []any and map[string]any (the keys as bytes, sorted). Other
// types panic: only the node itself makes such values.
func EncodeBencode(v any) []byte { return appendBencode(nil, v) }

func appendBencode(b []byte, v any) []byte {
	text := func(b, s []byte) []byte {
		return append(append(strconv.AppendInt(b, int64(len(s)), 10), ':'), s...)
	}
	switch v := v.(type) {
	case int64:
		return append(strconv.AppendInt(append(b, 'i'), v, 10), 'e')
	case []byte:
		return text(b, v)
	case []any:
		b = append(b, 'l')
		for _, x := range v {
			b = appendBencode(b, x)
		}
		return append(b, 'e')
	case map[string]any:
		b = append(b, 'd')
		for _, k := range slices.Sorted(maps.Keys(v)) {
			b = appendBencode(text(b, []byte(k)), v[k])
		}
		return append(b, 'e')
	default:
		panic("alligator: type without bencoding")
	}
}

// DecodeBencode reads exactly one value: int64, []byte, []any or map[string]any. The keys of a
// dictionary may come in any order, because some programs do not sort them, but none twice.
func DecodeBencode(b []byte) (any, error) {
	if len(b) > BencodeMax {
		return nil, ErrBencode
	}
	v, rest, ok := readBencode(b, 0)
	if !ok || len(rest) > 0 {
		return nil, ErrBencode
	}
	return v, nil
}

// bencodeDigits reads the digits up to end, at most 16, without a zero in front.
func bencodeDigits(b []byte, end byte) (int64, []byte, bool) {
	n := 0
	for n < len(b) && b[n] >= '0' && b[n] <= '9' {
		n++
	}
	if n == 0 || n > 16 || (n > 1 && b[0] == '0') || n == len(b) || b[n] != end {
		return 0, nil, false
	}
	v, err := strconv.ParseInt(string(b[:n]), 10, 64)
	return v, b[n+1:], err == nil && v <= maxSafeInt
}

func bencodeString(b []byte) ([]byte, []byte, bool) {
	n, rest, ok := bencodeDigits(b, ':')
	if !ok || n > int64(len(rest)) {
		return nil, nil, false
	}
	return slices.Clone(rest[:n]), rest[n:], true
}

func readBencode(b []byte, depth int) (v any, rest []byte, ok bool) {
	if len(b) == 0 {
		return nil, nil, false
	}
	switch b[0] {
	case 'i':
		b = b[1:]
		minus := len(b) > 0 && b[0] == '-'
		if minus {
			b = b[1:]
		}
		n, rest, ok := bencodeDigits(b, 'e')
		if !ok || (minus && n == 0) {
			return nil, nil, false
		}
		if minus {
			n = -n
		}
		return n, rest, true
	case 'l', 'd':
		if depth == BencodeDepth {
			return nil, nil, false
		}
		isList := b[0] == 'l'
		list, dict := []any{}, map[string]any{}
		for b = b[1:]; len(b) > 0 && b[0] != 'e'; {
			var key []byte
			if !isList {
				if key, b, ok = bencodeString(b); !ok {
					return nil, nil, false
				}
				if _, twice := dict[string(key)]; twice {
					return nil, nil, false
				}
			}
			var x any
			if x, b, ok = readBencode(b, depth+1); !ok {
				return nil, nil, false
			}
			if isList {
				list = append(list, x)
			} else {
				dict[string(key)] = x
			}
		}
		if len(b) == 0 {
			return nil, nil, false
		}
		if isList {
			return list, b[1:], true
		}
		return dict, b[1:], true
	default:
		s, rest, ok := bencodeString(b)
		if !ok {
			return nil, nil, false
		}
		return s, rest, true
	}
}
