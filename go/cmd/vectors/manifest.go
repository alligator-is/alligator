package main

import (
	alligator "alligator.is/go"
)

type methodJSON struct {
	Name string `json:"name"`
	ID   uint64 `json:"id"`
	Kind uint8  `json:"kind"`
}

type manifestVec struct {
	Name string `json:"name"`
	// Methods in arbitrary order (input); Sorted as in the manifest.
	Methods []methodJSON `json:"methods"`
	Sorted  []string     `json:"sorted_names"`
	Hex     string       `json:"hex"`
	Hash    string       `json:"manifest_hash"`
}

type manifestFile struct {
	Comment       []string       `json:"comment"`
	Valid         []manifestVec  `json:"valid"`
	Invalid       []hexVec       `json:"invalid"`
	InvalidEncode []invalidInput `json:"invalid_encode"`
	WrongHash     []wrongHash    `json:"wrong_hash"`
}

type invalidInput struct {
	Methods []methodJSON `json:"methods"`
	Reason  string       `json:"reason"`
}

type wrongHash struct {
	Hex    string `json:"hex"`
	Hash   string `json:"manifest_hash"`
	Reason string `json:"reason"`
}

func manifestVectors() manifestFile {
	f := manifestFile{Comment: []string{
		"Alligator v2, manifest (SPEC 7, 7.1). Generated with go/cmd/vectors.",
		"valid: methods (arbitrary order) → manifest bytes (hex), sorted bytewise by the UTF-8 of the name; manifest_hash = BLAKE2s-256(bytes)[0..16].",
		"Caution JS: strings are compared by UTF-16 there; sorting is by UTF-8 bytes (see vector \"UTF-8 instead of UTF-16\").",
		"invalid: manifest bytes that a decoder MUST reject. invalid_encode: method lists that cannot be encoded.",
		"wrong_hash: bytes whose hash does not match the given manifest_hash; MUST be rejected.",
	}}
	conv := func(ms []alligator.Method) []methodJSON {
		out := []methodJSON{}
		for _, m := range ms {
			out = append(out, methodJSON{m.Name, m.ID, m.Kind})
		}
		return out
	}
	add := func(name string, ms []alligator.Method) {
		b, err := alligator.EncodeManifest(ms)
		must(err)
		back, err := alligator.DecodeManifest(b)
		must(err)
		names := []string{}
		for _, m := range back {
			names = append(names, m.Name)
		}
		f.Valid = append(f.Valid, manifestVec{name, conv(ms), names, h(b), h(alligator.ManifestHash(b))})
	}
	add("empty", nil)
	add("echo", []alligator.Method{meth("echo", 8, alligator.KindCall)})
	add("all kinds, unsorted", []alligator.Method{
		meth("tail", 9, alligator.KindOutput), meth("upload", 10, alligator.KindInput), meth("chat", 11, alligator.KindDuplex),
		meth("ping", 12, alligator.KindNotify), meth("echo", 8, alligator.KindCall),
	})
	add("prefixes and upper case", []alligator.Method{meth("ab", 8, 0), meth("a", 9, 0), meth("B", 10, 0), meth("a.b", 11, 0), meth("a_b", 12, 0)})
	add("large IDs", []alligator.Method{meth("x", 23, 0), meth("y", 24, 0), meth("w", 1<<20-1, 0), meth("z", 1<<21, 0), meth("max", alligator.MaxFrameUint, 0)})
	add("UTF-8 instead of UTF-16", []alligator.Method{meth("😀", 8, 0), meth("｡", 9, 0), meth("é", 10, 0)})

	m := func(v ...any) string {
		b, err := alligator.EncodeValue(v)
		must(err)
		return h(b)
	}
	e := func(name string, id uint64, kind uint64) []any { return []any{name, id, kind} }
	u := func(x uint64) any { return x }
	f.Invalid = []hexVec{
		{"", "empty"},
		{"a0", "map instead of array"},
		{m(e("b", 8, 0), e("a", 9, 0)), "not sorted"},
		{m(e("a", 8, 0), e("a", 9, 0)), "duplicate name"},
		{m(e("a", 8, 0), e("b", 8, 0)), "duplicate ID"},
		{m(e("a", 7, 0)), "ID below 8 (reserved)"},
		{m(e("a", 8, 5)), "kind 5"},
		{m(e("$manifest", 8, 0)), "name with $"},
		{m(e("", 8, 0)), "empty name"},
		{m([]any{"a", u(8)}), "entry with 2 elements"},
		{m([]any{"a", u(8), u(0), u(0)}), "entry with 4 elements"},
		{m([]any{[]byte("a"), u(8), u(0)}), "name as bytes"},
		{m([]any{"a", "8", u(0)}), "ID as text"},
		{m([]any{"a", int64(-8), u(0)}), "ID negative"},
		{m([]any{"a", u(8), 0.5}), "kind as float"},
		{m([]any{"a", u(8), negZero}), "kind as float -0.0"},
		{m([]any{"a", negZero, u(0)}), "ID as float -0.0"},
		{m(e("a", 1<<53, 0)), "ID 2^53"},
		{m(e("a", 1<<20, 0)), "ID 2^20 (protocol, EL22)"},
		{m(e("a", 1<<21-1, 0)), "ID 2^21 - 1 (protocol, EL22)"},
		{m(e("😀", 8, 0), e("｡", 9, 0)), "sorted by UTF-16 instead of UTF-8"},
		{"81" + "83" + "6161" + "1808" + "00", "ID not shortest"},
		{m(e("a", 8, 0)) + "00", "extra bytes"},
	}
	for _, v := range f.Invalid {
		if _, err := alligator.DecodeManifest(unhex(v.Hex)); err == nil {
			panic("invalid manifest accepted: " + v.Reason)
		}
	}
	f.InvalidEncode = []invalidInput{
		{conv([]alligator.Method{meth("a", 8, 0), meth("a", 9, 0)}), "duplicate name"},
		{conv([]alligator.Method{meth("a", 8, 0), meth("b", 8, 0)}), "duplicate ID"},
		{conv([]alligator.Method{meth("a", 0, 0)}), "ID 0 is $manifest"},
		{conv([]alligator.Method{meth("a", 7, 0)}), "ID 7 is $invite"},
		{conv([]alligator.Method{meth("a", 1<<20, 0)}), "ID 2^20 (protocol, EL22)"},
		{conv([]alligator.Method{meth("$x", 8, 0)}), "name with $"},
		{conv([]alligator.Method{meth("a", 8, 5)}), "kind 5"},
		{conv([]alligator.Method{meth("", 8, 0)}), "empty name"},
	}
	for _, v := range f.InvalidEncode {
		var ms []alligator.Method
		for _, x := range v.Methods {
			ms = append(ms, alligator.Method{Name: x.Name, ID: x.ID, Kind: x.Kind})
		}
		if _, err := alligator.EncodeManifest(ms); err == nil {
			panic("invalid method list encoded: " + v.Reason)
		}
	}
	echo := unhex(f.Valid[1].Hex)
	other := unhex(f.Valid[0].Hex)
	flipped := alligator.ManifestHash(echo)
	flipped[15] ^= 1
	f.WrongHash = []wrongHash{
		{h(echo), h(alligator.ManifestHash(other)), "hash of a different manifest"},
		{h(echo), h(flipped), "last bit of the hash modified"},
		{h(echo), h(fixed("echo")[:16]), "arbitrary hash"},
	}
	for _, v := range f.WrongHash {
		if _, err := alligator.VerifyManifest(unhex(v.Hex), unhex(v.Hash)); err == nil {
			panic("wrong hash accepted: " + v.Reason)
		}
	}
	return f
}

func meth(name string, id uint64, kind uint8) alligator.Method {
	return alligator.Method{Name: name, ID: id, Kind: kind}
}
