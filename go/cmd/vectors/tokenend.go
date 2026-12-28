package main

// Vectors for the end of a token (SPEC 8.10): real tokens from biscuit-go.

import (
	"crypto/ed25519"
	"math"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"

	"alligator.is/go"
)

type tokenEndVec struct {
	Name  string `json:"name"`
	Token string `json:"token"`
	End   *int64 `json:"end"`
	Until *int64 `json:"until"`
}

type tokenEndFile struct {
	Comment []string      `json:"comment"`
	Tokens  []tokenEndVec `json:"tokens"`
}

func tokenEndVectors() tokenEndFile {
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = 7
	}
	const day = 1767225600 // 2026-01-01T00:00:00Z
	none := int64(math.MinInt64)
	f := tokenEndFile{Comment: []string{
		"Alligator v2, SPEC 8.10: the second from which on a token holds no more, read from its checks. Generated with go/cmd/vectors.",
		"end: seconds since 1970, null = no check of the form `check if time($t), $t < …` or `<=` with one query.",
		"until: the same from the authority block alone, for the until of a revocation (8.8), null = 0 there.",
	}}
	for _, c := range []struct {
		name   string
		blocks []string
		end    int64
	}{
		{"no check", []string{``}, none},
		{"the usual form", []string{`check if time($t), $t < 2026-01-01T00:00:00Z;`}, day},
		{"less or equal", []string{`check if time($t), $t <= 2026-01-01T00:00:00Z;`}, day + 1},
		{"the earliest of two", []string{`check if time($t), $t < 2026-01-02T00:00:00Z; check if time($t), $t < 2026-01-01T00:00:00Z;`}, day},
		{"an added block ends earlier", []string{`check if time($t), $t < 2026-01-02T00:00:00Z;`, `check if time($x), $x < 2026-01-01T00:00:00Z;`}, day},
		{"an added block ends later", []string{`check if time($t), $t < 2026-01-01T00:00:00Z;`, `check if time($t), $t < 2026-01-02T00:00:00Z;`}, day},
		{"with another condition", []string{`check if method($m), time($t), $t < 2026-01-01T00:00:00Z, $m.starts_with("a");`}, day},
		{"from and until", []string{`check if time($t), $t > 2025-01-01T00:00:00Z, $t < 2026-01-01T00:00:00Z;`}, day},
		{"two alternatives", []string{`check if time($t), $t < 2026-01-01T00:00:00Z or method("echo");`}, none},
		{"only a beginning", []string{`check if time($t), $t > 2026-01-01T00:00:00Z;`}, none},
		{"another fact than time", []string{`check if since($t), $t < 2026-01-01T00:00:00Z;`}, none},
		{"a variable that is not the time", []string{`check if time($t), since($s), $s < 2026-01-01T00:00:00Z;`}, none},
		{"the date on the left", []string{`check if time($t), 2026-01-01T00:00:00Z > $t;`}, none},
		{"in brackets", []string{`check if time($t), ($t < 2026-01-01T00:00:00Z);`}, none},
		{"before 1970 is not possible, 1970 itself is", []string{`check if time($t), $t < 1970-01-01T00:00:00Z;`}, 0},
	} {
		b := biscuit.NewBuilder(ed25519.NewKeyFromSeed(seed), biscuit.WithRNG(blockKeys))
		blk, err := parser.FromStringBlock(`holder(hex:` + vecHolder + `); right("echo"); ` + c.blocks[0])
		must(err)
		must(b.AddBlock(blk))
		t, err := b.Build()
		must(err)
		for _, code := range c.blocks[1:] {
			att, err := parser.FromStringBlock(code)
			must(err)
			bb := t.CreateBlock()
			must(bb.AddBlock(att))
			t, err = t.Append(blockKeys, bb.Build())
			must(err)
		}
		raw, err := t.Serialize()
		must(err)
		if _, err := alligator.TokenPrecheck(raw, alligator.DefaultTokenLimits); err != nil {
			panic(c.name + ": " + err.Error())
		}
		v := tokenEndVec{Name: c.name, Token: h(raw)}
		if c.end != none {
			v.End, v.Until = &c.end, &c.end
		}
		if c.name == "an added block ends earlier" {
			later := int64(day + 86400)
			v.Until = &later
		}
		end, ok := alligator.TokenEndOf(raw)
		if ok != (v.End != nil) || (ok && end != c.end) {
			panic("token end: " + c.name)
		}
		f.Tokens = append(f.Tokens, v)
	}
	return f
}
