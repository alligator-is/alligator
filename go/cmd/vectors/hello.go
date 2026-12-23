package main

import (
	"math"
	"strconv"

	alligator "alligator.is/go"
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
		"Alligator v2, HELLO_I and HELLO_R in profile classic (SPEC 4, Appendix C). Generated with go/cmd/vectors.",
		"valid: content → bytes. Each language encodes hello (= hex) and decodes hex again (= hello). features as decimal text.",
		"From metadata level 1 (features bits 0–1) on, token_refs are mandatory, and pad (zero bytes) fills up to the size with 8 token-refs and an empty pad.",
		"invalid MUST be rejected (initiator = true: as HELLO_I, otherwise as HELLO_R).",
	}}
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = byte(i)
	}
	id, err := alligator.NewIdentity(seed, alligator.ProfileClassic)
	must(err)
	pq, err := alligator.NewIdentity(seed, alligator.ProfilePQ)
	must(err)
	mh := fixed("manifest")[:16]
	refs := func(n int) [][]byte {
		var r [][]byte
		for i := 0; i < n; i++ {
			r = append(r, fixed("token " + strconv.Itoa(i))[:16])
		}
		return r
	}
	add := func(name string, initiator bool, in alligator.Hello) {
		if initiator {
			in.PeerID = id.PeerID
		}
		b, err := alligator.EncodeHello(in, initiator)
		must(err)
		back, err := alligator.DecodeHello(b, initiator, alligator.ProfileClassic)
		must(err)
		j := helloJSON{Features: strconv.FormatUint(back.Features, 10), ManifestHash: h(back.ManifestHash), TokenRefs: []string{}}
		if initiator {
			j.PeerID = h([]byte(back.PeerID))
		}
		for _, r := range back.TokenRefs {
			j.TokenRefs = append(j.TokenRefs, h(r))
		}
		if len(j.TokenRefs) != len(in.TokenRefs) || back.Features != in.Features {
			panic("HELLO not stable: " + name)
		}
		f.Valid = append(f.Valid, helloVec{name, initiator, j, h(b), len(b)})
	}
	for _, n := range []int{0, 2} {
		add("HELLO_I, level 0, "+strconv.Itoa(n)+" tokens", true, alligator.Hello{Features: 0, ManifestHash: mh, TokenRefs: refs(n)})
		add("HELLO_R, level 0, "+strconv.Itoa(n)+" tokens", false, alligator.Hello{Features: 0, ManifestHash: mh, TokenRefs: refs(n)})
	}
	for _, n := range []int{0, 1, 6, 7, 8} {
		add("HELLO_I, level 1, "+strconv.Itoa(n)+" tokens", true, alligator.Hello{Features: 1, ManifestHash: mh, TokenRefs: refs(n)})
		add("HELLO_R, level 1, "+strconv.Itoa(n)+" tokens", false, alligator.Hello{Features: 1, ManifestHash: mh, TokenRefs: refs(n)})
	}
	add("HELLO_I, level 2, 3 tokens", true, alligator.Hello{Features: 2, ManifestHash: mh, TokenRefs: refs(3)})
	add("HELLO_I, level 1 with unknown bit 5", true, alligator.Hello{Features: 1<<5 | 1, ManifestHash: mh, TokenRefs: refs(2)})
	add("HELLO_R, unknown bit 40", false, alligator.Hello{Features: 1 << 40, ManifestHash: mh})

	// Sizes per SPEC 4: without tokens 55/19 bytes; from level 1 on fixed, independent of the number of tokens.
	for _, v := range f.Valid {
		want := map[string]int{"HELLO_I, level 0, 0 tokens": 55, "HELLO_R, level 0, 0 tokens": 19}[v.Name]
		if want != 0 && v.Size != want {
			panic("size: " + v.Name)
		}
	}

	pid := []byte(id.PeerID)
	enc := func(v ...any) string {
		b, err := alligator.EncodeValue(v)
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
	inv(true, "", "empty")
	inv(true, enc(), "empty array")
	inv(true, h(append(mustEnc([]any{u(0), pid, mh}), 0x00)), "extra bytes after the HELLO")
	inv(true, "a0", "map instead of array")
	inv(true, enc(u(0), pid), "manifest-hash missing")
	inv(true, enc("0", pid, mh), "features as text")
	inv(true, enc(int64(-1), pid, mh), "features negative")
	inv(true, enc(negZero, pid, mh), "features as float -0.0")
	inv(true, enc(math.Ldexp(1, 64), pid, mh), "features as float 2^64")
	inv(true, "83"+"1800"+h(mustEnc(pid))+h(mustEnc(mh)), "features not shortest")
	inv(true, enc(u(3), pid, mh, tok(0), []byte{}), "metadata level 3")
	inv(true, enc(u(0), pid[:33], mh), "peer ID 33 bytes")
	inv(true, enc(u(0), smallOrder, mh), "peer ID with small-order key")
	inv(true, enc(u(0), []byte(pq.PeerID), mh), "peer ID in profile pq")
	inv(true, enc(u(0), alligator.PeerIDText(id.PeerID), mh), "peer ID as text")
	inv(true, enc(u(0), pid, mh[:15]), "manifest-hash 15 bytes")
	inv(true, enc(u(0), pid, append(append([]byte{}, mh...), 0)), "manifest-hash 17 bytes")
	inv(true, enc(u(0), pid, mh, []any{fixed("x")[:17]}), "token-ref 17 bytes")
	inv(true, enc(u(0), pid, mh, []any{"token"}), "token-ref as text")
	inv(true, enc(u(0), pid, mh, tok(1), "pad"), "pad as text")
	inv(true, enc(u(0), pid, mh, tok(1), []byte{}, []byte{}), "two pads")
	inv(true, enc(u(0), pid, mh, []byte{}, tok(1)), "pad before the token-refs")
	inv(true, enc(u(1), pid, mh), "level 1 without token-refs and pad")
	inv(true, enc(u(1), pid, mh, tok(8)), "level 1 without pad")
	inv(true, enc(u(1), pid, mh, make([]byte, 136)), "level 1 without token-refs")
	inv(false, enc(u(0)), "HELLO_R without manifest-hash")
	inv(false, enc(u(0), pid, mh), "HELLO_R with peer ID")
	inv(false, enc(negZero, mh), "HELLO_R with features as float -0.0")
	inv(false, enc(math.Ldexp(1, 64), mh), "HELLO_R with features as float 2^64")
	inv(false, enc(u(3), mh, tok(0), []byte{}), "HELLO_R with metadata level 3")
	inv(false, enc(u(2), mh), "HELLO_R level 2 without pad")
	inv(false, enc(u(0), mh, tok(0), []byte{}, u(0)), "HELLO_R with 5 elements")
	for _, v := range f.Invalid {
		if _, err := alligator.DecodeHello(unhex(v.Hex), v.Initiator, alligator.ProfileClassic); err == nil {
			panic("invalid HELLO accepted: " + v.Reason)
		}
	}
	return f
}
