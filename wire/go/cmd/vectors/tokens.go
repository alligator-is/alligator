package main

// Vektoren für die Vorprüfung von Tokens (SPEC 8.2): echte Tokens aus biscuit-go und
// gezielt veränderte. Die Signaturen der veränderten Tokens stimmen nicht mehr; das ist
// gewollt, denn die Vorprüfung prüft keine Signaturen.

import (
	"crypto/ed25519"
	"fmt"
	mrand "math/rand/v2"
	"strings"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
	"github.com/eclipse-biscuit/biscuit-go/v2/pb"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

type precheckVec struct {
	Name     string `json:"name"`
	Token    string `json:"token"`
	Versions []int  `json:"versions,omitempty"`
	Error    string `json:"error,omitempty"` // size, blocks, version, format
}

type tokensFile struct {
	Comment   []string      `json:"comment"`
	MaxSize   int           `json:"max_size"`
	MaxBlocks int           `json:"max_blocks"`
	Precheck  []precheckVec `json:"precheck"`
}

const vecHolder = "ed01aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

// blockKeys liefert die Schlüssel der angehängten Blöcke aus einem festen Seed, damit
// token-precheck.json bei jedem Lauf gleich bleibt (nur für Vektoren).
var blockKeys = mrand.NewChaCha8([32]byte{'b', 'l', 'o', 'c', 'k'})

func tokenWithBlocks(n int) []byte {
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = 7
	}
	b := biscuit.NewBuilder(ed25519.NewKeyFromSeed(seed), biscuit.WithRNG(blockKeys))
	blk, err := parser.FromStringBlock(`holder(hex:` + vecHolder + `); right("echo");`)
	must(err)
	must(b.AddBlock(blk))
	t, err := b.Build()
	must(err)
	for i := 1; i < n; i++ {
		att, err := parser.FromStringBlock(fmt.Sprintf(`check if method($m), $m.starts_with("p%d");`, i))
		must(err)
		bb := t.CreateBlock()
		must(bb.AddBlock(att))
		t, err = t.Append(blockKeys, bb.Build())
		must(err)
	}
	data, err := t.Serialize()
	must(err)
	return data
}

// withVersion setzt die Version eines Blocks (0 = Authority) neu; nil entfernt sie.
func withVersion(token []byte, index int, version *uint32) []byte {
	var top pb.Biscuit
	must(proto.Unmarshal(token, &top))
	signed := top.Authority
	if index > 0 {
		signed = top.Blocks[index-1]
	}
	var blk pb.Block
	must(proto.Unmarshal(signed.Block, &blk))
	blk.Version = version
	raw, err := proto.Marshal(&blk)
	must(err)
	signed.Block = raw
	out, err := proto.Marshal(&top)
	must(err)
	return out
}

func u32(v uint32) *uint32 { return &v }

// editSigned ändert einen SignedBlock (0 = Authority) und codiert das Token neu.
func editSigned(token []byte, index int, f func(signed *pb.SignedBlock)) []byte {
	var top pb.Biscuit
	must(proto.Unmarshal(token, &top))
	signed := top.Authority
	if index > 0 {
		signed = top.Blocks[index-1]
	}
	f(signed)
	out, err := proto.Marshal(&top)
	must(err)
	return out
}

// withBlockBytes hängt rohe Protobuf-Bytes an einen Block an (Inhalt außerhalb von v3.0).
func withBlockBytes(token []byte, index int, extra string) []byte {
	return editSigned(token, index, func(s *pb.SignedBlock) { s.Block = append(s.Block, unhex(extra)...) })
}

// padded füllt das Feld context der Authority, bis das Token genau total Byte hat.
func padded(token []byte, total int) []byte {
	for n := total - len(token) - 16; n < total; n++ {
		out := editSigned(token, 0, func(s *pb.SignedBlock) {
			var blk pb.Block
			must(proto.Unmarshal(s.Block, &blk))
			ctx := strings.Repeat("x", n)
			blk.Context = &ctx
			raw, err := proto.Marshal(&blk)
			must(err)
			s.Block = raw
		})
		if len(out) == total {
			return out
		}
	}
	panic("padded: keine passende Länge")
}

func tokenVectors() tokensFile {
	one := tokenWithBlocks(1)
	two := tokenWithBlocks(2)
	eight := tokenWithBlocks(8)
	nine := tokenWithBlocks(9)
	// Größe: das Feld context der Authority wird aufgefüllt, bis das Token genau 4096 bzw. 4097 Byte hat.
	pad := func(total int) []byte { return padded(one, total) }
	twoAuth := append(append([]byte(nil), one...), one[:len(one)]...) // zweimal alle Felder
	vecs := []precheckVec{
		{Name: "ein Block", Token: h(one), Versions: []int{3}},
		{Name: "zwei Blöcke", Token: h(two), Versions: []int{3, 3}},
		{Name: "acht Blöcke (Grenze)", Token: h(eight), Versions: []int{3, 3, 3, 3, 3, 3, 3, 3}},
		{Name: "neun Blöcke", Token: h(nine), Error: "blocks"},
		{Name: "4096 Byte (Grenze)", Token: h(pad(4096)), Versions: []int{3}},
		{Name: "4097 Byte", Token: h(pad(4097)), Error: "size"},
		{Name: "Authority mit Version 4", Token: h(withVersion(one, 0, u32(4))), Error: "version"},
		{Name: "Einschränkung mit Version 6 (wie bei !=)", Token: h(withVersion(two, 1, u32(6))), Error: "version"},
		{Name: "Authority mit Version 2", Token: h(withVersion(one, 0, u32(2))), Error: "version"},
		{Name: "Block ohne Version", Token: h(withVersion(one, 0, nil)), Error: "version"},
		// Inhalt außerhalb von Datalog v3.0 in einem Block mit Version 3 (SPEC 8.2).
		{Name: "Array (Term 9, v3.3) mit Version 3", Token: h(withBlockBytes(one, 0, "22080a06080012024a00")), Error: "version"},
		{Name: "check all (v3.1)", Token: h(withBlockBytes(two, 1, "32021001")), Error: "version"},
		{Name: "BitwiseAnd (Operation 17, v3.1)", Token: h(withBlockBytes(two, 1, "320e0a0c0a0208001a060a041a020811")), Error: "version"},
		{Name: "Menge mit gemischten Typen", Token: h(withBlockBytes(one, 0, "22100a0e0800120a3a080a0210010a021800")), Error: "version"},
		{Name: "leere Menge", Token: h(withBlockBytes(one, 0, "22080a06080012023a00")), Error: "version"},
		{Name: "Schlüssel mit Algorithmus 1 (P-256)", Token: h(editSigned(two, 1, func(s *pb.SignedBlock) { s.NextKey.Algorithm = pb.PublicKey_Algorithm(1).Enum() })), Error: "version"},
		{Name: "Signatur eines Dritten (SignedBlock Feld 4)", Token: h(editSigned(two, 1, func(s *pb.SignedBlock) {
			s.ProtoReflect().SetUnknown(protoreflect.RawFields(unhex("2200")))
		})), Error: "version"},
		{Name: "Term ohne Inhalt", Token: h(withBlockBytes(one, 0, "22060a0408001200")), Error: "format"},
		{Name: "Term-Feld mit falschem Wire-Typ", Token: h(withBlockBytes(one, 0, "22080a06080012020a00")), Error: "format"},
		{Name: "leer", Token: "", Error: "format"},
		{Name: "abgeschnitten", Token: h(one[:len(one)-10]), Error: "format"},
		{Name: "zwei Authority-Blöcke", Token: h(twoAuth), Error: "format"},
		{Name: "Feldnummer 0", Token: "0001", Error: "format"},
		{Name: "unbekannter Wire-Typ", Token: "13", Error: "format"},
		{Name: "Varint zu lang", Token: "08ffffffffffffffffffff01", Error: "format"},
	}
	return tokensFile{
		Comment: []string{
			"Vorprüfung von Biscuit-Tokens (SPEC 8.2): Größe ≤ max_size, Blöcke ≤ max_blocks, jede Blockversion = 3,",
			"und jedes Protobuf-Feld gehört zu Datalog v3.0 (Schema von biscuit-go v2.2.3); sonst error version.",
			"versions: erwartete Versionen (Authority zuerst); error: size, blocks, version oder format.",
			"Signaturen werden nicht geprüft; die veränderten Tokens haben absichtlich ungültige Signaturen.",
			"Erzeugt mit go run ./cmd/vectors (biscuit-go, Root-Seed 32 × 0x07).",
		},
		MaxSize:   4096,
		MaxBlocks: 8,
		Precheck:  vecs,
	}
}
