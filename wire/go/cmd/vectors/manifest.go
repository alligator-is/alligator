package main

import (
	wire "alligator-wire"
)

type methodJSON struct {
	Name string `json:"name"`
	ID   uint64 `json:"id"`
	Kind uint8  `json:"kind"`
}

type manifestVec struct {
	Name string `json:"name"`
	// Methods in beliebiger Reihenfolge (Eingabe); Sorted wie im Manifest.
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
		"Alligator Wire v2, Manifest (SPEC 7, 7.1). Erzeugt mit go/cmd/vectors.",
		"valid: methods (beliebige Reihenfolge) → Manifest-Bytes (hex), sortiert bytewise nach UTF-8 des Namens; manifest_hash = BLAKE2s-256(Bytes)[0..16].",
		"Achtung JS: Strings werden dort nach UTF-16 verglichen; sortiert wird nach UTF-8-Bytes (siehe Vektor \"UTF-8 statt UTF-16\").",
		"invalid: Manifest-Bytes, die ein Decoder ablehnen MUSS. invalid_encode: Methodenlisten, die sich nicht codieren lassen.",
		"wrong_hash: Bytes, deren Hash nicht zum angegebenen manifest_hash passt; MUSS abgelehnt werden.",
	}}
	conv := func(ms []wire.Method) []methodJSON {
		out := []methodJSON{}
		for _, m := range ms {
			out = append(out, methodJSON{m.Name, m.ID, m.Kind})
		}
		return out
	}
	add := func(name string, ms []wire.Method) {
		b, err := wire.EncodeManifest(ms)
		must(err)
		back, err := wire.DecodeManifest(b)
		must(err)
		names := []string{}
		for _, m := range back {
			names = append(names, m.Name)
		}
		f.Valid = append(f.Valid, manifestVec{name, conv(ms), names, h(b), h(wire.ManifestHash(b))})
	}
	add("leer", nil)
	add("echo", []wire.Method{meth("echo", 8, wire.KindCall)})
	add("alle Arten, unsortiert", []wire.Method{
		meth("tail", 9, wire.KindOutput), meth("upload", 10, wire.KindInput), meth("chat", 11, wire.KindDuplex),
		meth("ping", 12, wire.KindNotify), meth("echo", 8, wire.KindCall),
	})
	add("Präfixe und Großbuchstaben", []wire.Method{meth("ab", 8, 0), meth("a", 9, 0), meth("B", 10, 0), meth("a.b", 11, 0), meth("a_b", 12, 0)})
	add("große IDs", []wire.Method{meth("x", 23, 0), meth("y", 24, 0), meth("z", 1<<20, 0), meth("max", wire.MaxFrameUint, 0)})
	add("UTF-8 statt UTF-16", []wire.Method{meth("😀", 8, 0), meth("｡", 9, 0), meth("é", 10, 0)})

	m := func(v ...any) string {
		b, err := wire.EncodeValue(v)
		must(err)
		return h(b)
	}
	e := func(name string, id uint64, kind uint64) []any { return []any{name, id, kind} }
	u := func(x uint64) any { return x }
	f.Invalid = []hexVec{
		{"", "leer"},
		{"a0", "Map statt Array"},
		{m(e("b", 8, 0), e("a", 9, 0)), "nicht sortiert"},
		{m(e("a", 8, 0), e("a", 9, 0)), "Name doppelt"},
		{m(e("a", 8, 0), e("b", 8, 0)), "ID doppelt"},
		{m(e("a", 7, 0)), "ID unter 8 (reserviert)"},
		{m(e("a", 8, 5)), "kind 5"},
		{m(e("$manifest", 8, 0)), "Name mit $"},
		{m(e("", 8, 0)), "leerer Name"},
		{m([]any{"a", u(8)}), "Eintrag mit 2 Elementen"},
		{m([]any{"a", u(8), u(0), u(0)}), "Eintrag mit 4 Elementen"},
		{m([]any{[]byte("a"), u(8), u(0)}), "Name als Bytes"},
		{m([]any{"a", "8", u(0)}), "ID als Text"},
		{m([]any{"a", int64(-8), u(0)}), "ID negativ"},
		{m([]any{"a", u(8), 0.5}), "kind als Gleitkomma"},
		{m(e("a", 1<<53, 0)), "ID 2^53"},
		{m(e("😀", 8, 0), e("｡", 9, 0)), "nach UTF-16 statt UTF-8 sortiert"},
		{"81" + "83" + "6161" + "1808" + "00", "ID nicht kürzest"},
		{m(e("a", 8, 0)) + "00", "zusätzliche Bytes"},
	}
	for _, v := range f.Invalid {
		if _, err := wire.DecodeManifest(unhex(v.Hex)); err == nil {
			panic("ungültiges Manifest angenommen: " + v.Reason)
		}
	}
	f.InvalidEncode = []invalidInput{
		{conv([]wire.Method{meth("a", 8, 0), meth("a", 9, 0)}), "Name doppelt"},
		{conv([]wire.Method{meth("a", 8, 0), meth("b", 8, 0)}), "ID doppelt"},
		{conv([]wire.Method{meth("a", 0, 0)}), "ID 0 ist $manifest"},
		{conv([]wire.Method{meth("$x", 8, 0)}), "Name mit $"},
		{conv([]wire.Method{meth("a", 8, 5)}), "kind 5"},
		{conv([]wire.Method{meth("", 8, 0)}), "leerer Name"},
	}
	for _, v := range f.InvalidEncode {
		var ms []wire.Method
		for _, x := range v.Methods {
			ms = append(ms, wire.Method{Name: x.Name, ID: x.ID, Kind: x.Kind})
		}
		if _, err := wire.EncodeManifest(ms); err == nil {
			panic("ungültige Methodenliste codiert: " + v.Reason)
		}
	}
	echo := unhex(f.Valid[1].Hex)
	other := unhex(f.Valid[0].Hex)
	flipped := wire.ManifestHash(echo)
	flipped[15] ^= 1
	f.WrongHash = []wrongHash{
		{h(echo), h(wire.ManifestHash(other)), "Hash eines anderen Manifests"},
		{h(echo), h(flipped), "letztes Bit des Hashes verändert"},
		{h(echo), h(fixed("echo")[:16]), "beliebiger Hash"},
	}
	for _, v := range f.WrongHash {
		if _, err := wire.VerifyManifest(unhex(v.Hex), unhex(v.Hash)); err == nil {
			panic("falscher Hash angenommen: " + v.Reason)
		}
	}
	return f
}

func meth(name string, id uint64, kind uint8) wire.Method {
	return wire.Method{Name: name, ID: id, Kind: kind}
}
