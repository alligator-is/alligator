package main

import (
	"strconv"

	wire "alligator-wire"
)

type helloJSON struct {
	Features     string   `json:"features"`
	PeerID       string   `json:"peer_id,omitempty"`
	ManifestHash string   `json:"manifest_hash"`
	TokenRefs    []string `json:"token_refs"`
}

type helloVec struct {
	Name      string    `json:"name"`
	Initiator bool      `json:"initiator"`
	Hello     helloJSON `json:"hello"`
	Hex       string    `json:"hex"`
	Size      int       `json:"size"`
}

type helloInvalid struct {
	Initiator bool   `json:"initiator"`
	Hex       string `json:"hex"`
	Reason    string `json:"reason"`
}

type helloFile struct {
	Comment []string       `json:"comment"`
	Valid   []helloVec     `json:"valid"`
	Invalid []helloInvalid `json:"invalid"`
}

func helloVectors() helloFile {
	f := helloFile{Comment: []string{
		"Alligator Wire v2, HELLO_I und HELLO_R im Profil classic (SPEC 4, Anhang C). Erzeugt mit go/cmd/vectors.",
		"valid: Inhalt → Bytes. Jede Sprache codiert hello (= hex) und decodiert hex wieder (= hello). features als Dezimaltext.",
		"Ab Metadaten-Stufe 1 (features Bits 0–1) sind token_refs Pflicht, und pad (Null-Bytes) füllt auf die Größe mit 8 token-refs und leerem pad auf.",
		"invalid MUSS abgelehnt werden (initiator = true: als HELLO_I, sonst als HELLO_R).",
	}}
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = byte(i)
	}
	id, err := wire.NewIdentity(seed, wire.ProfileClassic)
	must(err)
	pq, err := wire.NewIdentity(seed, wire.ProfilePQ)
	must(err)
	mh := fixed("manifest")[:16]
	refs := func(n int) [][]byte {
		var r [][]byte
		for i := 0; i < n; i++ {
			r = append(r, fixed("token " + strconv.Itoa(i))[:16])
		}
		return r
	}
	add := func(name string, initiator bool, in wire.Hello) {
		if initiator {
			in.PeerID = id.PeerID
		}
		b, err := wire.EncodeHello(in, initiator)
		must(err)
		back, err := wire.DecodeHello(b, initiator, wire.ProfileClassic)
		must(err)
		j := helloJSON{Features: strconv.FormatUint(back.Features, 10), ManifestHash: h(back.ManifestHash), TokenRefs: []string{}}
		if initiator {
			j.PeerID = h([]byte(back.PeerID))
		}
		for _, r := range back.TokenRefs {
			j.TokenRefs = append(j.TokenRefs, h(r))
		}
		if len(j.TokenRefs) != len(in.TokenRefs) || back.Features != in.Features {
			panic("HELLO nicht stabil: " + name)
		}
		f.Valid = append(f.Valid, helloVec{name, initiator, j, h(b), len(b)})
	}
	for _, n := range []int{0, 2} {
		add("HELLO_I, Stufe 0, "+strconv.Itoa(n)+" Tokens", true, wire.Hello{Features: 0, ManifestHash: mh, TokenRefs: refs(n)})
		add("HELLO_R, Stufe 0, "+strconv.Itoa(n)+" Tokens", false, wire.Hello{Features: 0, ManifestHash: mh, TokenRefs: refs(n)})
	}
	for _, n := range []int{0, 1, 6, 7, 8} {
		add("HELLO_I, Stufe 1, "+strconv.Itoa(n)+" Tokens", true, wire.Hello{Features: 1, ManifestHash: mh, TokenRefs: refs(n)})
		add("HELLO_R, Stufe 1, "+strconv.Itoa(n)+" Tokens", false, wire.Hello{Features: 1, ManifestHash: mh, TokenRefs: refs(n)})
	}
	add("HELLO_I, Stufe 2, 3 Tokens", true, wire.Hello{Features: 2, ManifestHash: mh, TokenRefs: refs(3)})
	add("HELLO_I, Stufe 1 mit unbekanntem Bit 5", true, wire.Hello{Features: 1<<5 | 1, ManifestHash: mh, TokenRefs: refs(2)})
	add("HELLO_R, unbekanntes Bit 40", false, wire.Hello{Features: 1 << 40, ManifestHash: mh})

	// Größen nach SPEC 4: ohne Tokens 55/19 Byte; ab Stufe 1 fest, unabhängig von der Zahl der Tokens.
	for _, v := range f.Valid {
		want := map[string]int{"HELLO_I, Stufe 0, 0 Tokens": 55, "HELLO_R, Stufe 0, 0 Tokens": 19}[v.Name]
		if want != 0 && v.Size != want {
			panic("Größe: " + v.Name)
		}
	}

	pid := []byte(id.PeerID)
	enc := func(v ...any) string {
		b, err := wire.EncodeValue(v)
		must(err)
		return h(b)
	}
	tok := func(n int) []any {
		out := []any{}
		for _, r := range refs(n) {
			out = append(out, r)
		}
		return out
	}
	smallOrder := append([]byte{0xed, 0x01}, make([]byte, 32)...)
	inv := func(initiator bool, hexs, reason string) {
		f.Invalid = append(f.Invalid, helloInvalid{initiator, hexs, reason})
	}
	u := func(x uint64) any { return x }
	inv(true, "", "leer")
	inv(true, enc(), "leeres Array")
	inv(true, h(append(mustEnc([]any{u(0), pid, mh}), 0x00)), "zusätzliche Bytes nach dem HELLO")
	inv(true, "a0", "Map statt Array")
	inv(true, enc(u(0), pid), "manifest-hash fehlt")
	inv(true, enc("0", pid, mh), "features als Text")
	inv(true, enc(int64(-1), pid, mh), "features negativ")
	inv(true, "83"+"1800"+h(mustEnc(pid))+h(mustEnc(mh)), "features nicht kürzest")
	inv(true, enc(u(3), pid, mh, tok(0), []byte{}), "Metadaten-Stufe 3")
	inv(true, enc(u(0), pid[:33], mh), "Peer-ID 33 Byte")
	inv(true, enc(u(0), smallOrder, mh), "Peer-ID mit Schlüssel kleiner Ordnung")
	inv(true, enc(u(0), []byte(pq.PeerID), mh), "Peer-ID im Profil pq")
	inv(true, enc(u(0), wire.PeerIDText(id.PeerID), mh), "Peer-ID als Text")
	inv(true, enc(u(0), pid, mh[:15]), "manifest-hash 15 Byte")
	inv(true, enc(u(0), pid, append(append([]byte{}, mh...), 0)), "manifest-hash 17 Byte")
	inv(true, enc(u(0), pid, mh, []any{fixed("x")[:17]}), "token-ref 17 Byte")
	inv(true, enc(u(0), pid, mh, []any{"token"}), "token-ref als Text")
	inv(true, enc(u(0), pid, mh, tok(1), "pad"), "pad als Text")
	inv(true, enc(u(0), pid, mh, tok(1), []byte{}, []byte{}), "zwei pad")
	inv(true, enc(u(0), pid, mh, []byte{}, tok(1)), "pad vor den token-refs")
	inv(true, enc(u(1), pid, mh), "Stufe 1 ohne token-refs und pad")
	inv(true, enc(u(1), pid, mh, tok(8)), "Stufe 1 ohne pad")
	inv(true, enc(u(1), pid, mh, make([]byte, 136)), "Stufe 1 ohne token-refs")
	inv(false, enc(u(0)), "HELLO_R ohne manifest-hash")
	inv(false, enc(u(0), pid, mh), "HELLO_R mit Peer-ID")
	inv(false, enc(u(3), mh, tok(0), []byte{}), "HELLO_R mit Metadaten-Stufe 3")
	inv(false, enc(u(2), mh), "HELLO_R Stufe 2 ohne pad")
	inv(false, enc(u(0), mh, tok(0), []byte{}, u(0)), "HELLO_R mit 5 Elementen")
	for _, v := range f.Invalid {
		if _, err := wire.DecodeHello(unhex(v.Hex), v.Initiator, wire.ProfileClassic); err == nil {
			panic("ungültiges HELLO angenommen: " + v.Reason)
		}
	}
	return f
}
