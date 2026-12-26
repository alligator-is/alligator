package main

// Vectors for the precheck of tokens (SPEC 8.2): real tokens from biscuit-go and
// deliberately modified ones. The signatures of the modified tokens no longer match; that is
// intended, because the precheck does not verify signatures.

import (
	"bytes"
	"crypto/ed25519"
	"fmt"
	mrand "math/rand/v2"
	"strings"

	"github.com/eclipse-biscuit/biscuit-go/v2"
	"github.com/eclipse-biscuit/biscuit-go/v2/parser"
	"github.com/eclipse-biscuit/biscuit-go/v2/pb"
	"google.golang.org/protobuf/encoding/protowire"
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

// blockKeys supplies the keys of the appended blocks from a fixed seed, so that
// token-precheck.json stays the same on every run (vectors only).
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

// withVersion resets the version of a block (0 = authority); nil removes it.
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

// editSigned modifies a SignedBlock (0 = authority) and re-encodes the token.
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

// withBlockBytes appends raw protobuf bytes to a block (content outside of v3.0).
func withBlockBytes(token []byte, index int, extra string) []byte {
	return editSigned(token, index, func(s *pb.SignedBlock) { s.Block = append(s.Block, unhex(extra)...) })
}

// editRaw applies f to the bytes of a nested message without decoding the others, so that fields
// can occur twice. path names the fields from the outside to the inside; of several fields with
// the same number the first one counts that has the rest of the path. ok is false without a match.
func editRaw(msg []byte, path []protowire.Number, f func(raw []byte) []byte) (out []byte, ok bool) {
	if len(path) == 0 {
		return f(msg), true
	}
	for i := 0; i < len(msg); {
		no, typ, n := protowire.ConsumeField(msg[i:])
		if n < 0 {
			panic(protowire.ParseError(n))
		}
		if no == path[0] && typ == protowire.BytesType {
			_, _, tag := protowire.ConsumeTag(msg[i:])
			inner, _ := protowire.ConsumeBytes(msg[i+tag:])
			if changed, ok := editRaw(inner, path[1:], f); ok {
				out = append(out, msg[:i]...)
				out = protowire.AppendBytes(protowire.AppendTag(out, no, typ), changed)
				return append(out, msg[i+n:]...), true
			}
		}
		i += n
	}
	return nil, false
}

// withExtra puts raw protobuf bytes before and after the content of a nested message.
func withExtra(token []byte, before, after []byte, path ...protowire.Number) string {
	out, ok := editRaw(token, path, func(raw []byte) []byte {
		return append(append(append([]byte(nil), before...), raw...), after...)
	})
	if !ok {
		panic(fmt.Sprint("withExtra: no field ", path))
	}
	return h(out)
}

// repeatVectors: every field that is not a list occurs at most once, at every level (SPEC 8.2).
func repeatVectors(one, two []byte) []precheckVec {
	// The unsigned block names another holder; the libraries read the last block, the signed one.
	var front []byte
	editRaw(one, []protowire.Number{2, 1}, func(raw []byte) []byte {
		other := bytes.Replace(raw, unhex(vecHolder)[2:], bytes.Repeat([]byte{0xbb}, 32), 1)
		front = protowire.AppendBytes(protowire.AppendTag(nil, 1, protowire.BytesType), other)
		return raw
	})
	twice := func(name string, extra string, path ...protowire.Number) precheckVec {
		return precheckVec{Name: name + " twice", Token: withExtra(two, nil, unhex(extra), path...), Error: "format"}
	}
	lists := tokenFrom(`holder(hex:` + vecHolder + `); right("echo"); limit(0); limit(2);
		both($x, $y) <- limit($x), limit($y), $x < 1, $y > 1;
		check if limit($x), limit($y), $x < 1, [1, 2].contains($y) or right("status");
		check if right("echo");`)
	return []precheckVec{
		{Name: "every list with more than one element", Token: h(lists), Versions: []int{3}},
		{Name: "unsigned block in front of the signed one", Token: withExtra(one, front, nil, 2), Error: "format"},
		{Name: "unsigned block in front, second block", Token: withExtra(two, front, nil, 3), Error: "format"},
		{Name: "root key ID (Biscuit field 1)", Token: withExtra(two, nil, unhex("0801")), Error: "version"},
		twice("proof", "2200"),
		twice("next key", "1200", 2),
		twice("signature", "1a00", 2),
		twice("algorithm", "0800", 2, 2),
		twice("key", "1200", 2, 2),
		twice("context", "12001200", 2, 1),
		{Name: "version 3, then version 4", Token: withExtra(one, nil, unhex("1804"), 2, 1), Error: "format"},
		twice("predicate of a fact", "0a020800", 2, 1, 4),
		twice("name of a predicate", "0800", 2, 1, 4, 1),
		twice("head of a rule", "0a020800", 3, 1, 6, 1),
		twice("kind of an operation", "0806", 3, 1, 6, 1, 3, 1, 3),
		// One more fact with the integer -1, once with a bit too many.
		{Name: "varint with more than 64 bits", Token: h(withBlockBytes(one, 0, "22110a0f0800120b10ffffffffffffffffff02")), Error: "format"},
		{Name: "varint with 64 bits (limit)", Token: h(withBlockBytes(one, 0, "22110a0f0800120b10ffffffffffffffffff01")), Versions: []int{3}},
	}
}

// tokenFrom: a token with only an authority block.
func tokenFrom(code string) []byte {
	b := biscuit.NewBuilder(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32)), biscuit.WithRNG(blockKeys))
	blk, err := parser.FromStringBlock(code)
	must(err)
	must(b.AddBlock(blk))
	t, err := b.Build()
	must(err)
	data, err := t.Serialize()
	must(err)
	return data
}

// padded fills the context field of the authority until the token has exactly total bytes.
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
	panic("padded: no matching length")
}

func tokenVectors() tokensFile {
	one := tokenWithBlocks(1)
	two := tokenWithBlocks(2)
	eight := tokenWithBlocks(8)
	nine := tokenWithBlocks(9)
	// Size: the context field of the authority is filled until the token has exactly 4096 or 4097 bytes.
	pad := func(total int) []byte { return padded(one, total) }
	twoAuth := append(append([]byte(nil), one...), one[:len(one)]...) // all fields twice
	vecs := []precheckVec{
		{Name: "one block", Token: h(one), Versions: []int{3}},
		{Name: "two blocks", Token: h(two), Versions: []int{3, 3}},
		{Name: "eight blocks (limit)", Token: h(eight), Versions: []int{3, 3, 3, 3, 3, 3, 3, 3}},
		{Name: "nine blocks", Token: h(nine), Error: "blocks"},
		{Name: "4096 bytes (limit)", Token: h(pad(4096)), Versions: []int{3}},
		{Name: "4097 bytes", Token: h(pad(4097)), Error: "size"},
		{Name: "authority with version 4", Token: h(withVersion(one, 0, u32(4))), Error: "version"},
		{Name: "attenuation with version 6 (as with !=)", Token: h(withVersion(two, 1, u32(6))), Error: "version"},
		{Name: "authority with version 2", Token: h(withVersion(one, 0, u32(2))), Error: "version"},
		{Name: "block without version", Token: h(withVersion(one, 0, nil)), Error: "version"},
		// Content outside of Datalog v3.0 in a block with version 3 (SPEC 8.2).
		{Name: "array (term 9, v3.3) with version 3", Token: h(withBlockBytes(one, 0, "22080a06080012024a00")), Error: "version"},
		{Name: "check all (v3.1)", Token: h(withBlockBytes(two, 1, "32021001")), Error: "version"},
		{Name: "BitwiseAnd (operation 17, v3.1)", Token: h(withBlockBytes(two, 1, "320e0a0c0a0208001a060a041a020811")), Error: "version"},
		{Name: "matches (operation 8)", Token: h(withBlockBytes(two, 1, "320e0a0c0a0208001a060a041a020808")), Error: "version"},
		{Name: "addition (operation 9)", Token: h(withBlockBytes(two, 1, "320e0a0c0a0208001a060a041a020809")), Error: "version"},
		{Name: "intersection (operation 15)", Token: h(withBlockBytes(two, 1, "320e0a0c0a0208001a060a041a02080f")), Error: "version"},
		{Name: "union (operation 16)", Token: h(withBlockBytes(two, 1, "320e0a0c0a0208001a060a041a020810")), Error: "version"},
		{Name: "every allowed binary operation", Token: h(withBlockBytes(two, 1, "32560a540a0208001a4e0a041a0208000a041a0208010a041a0208020a041a0208030a041a0208040a041a0208050a041a0208060a041a0208070a041a02080a0a041a02080b0a041a02080c0a041a02080d0a041a02080e")), Versions: []int{3, 3}},
		{Name: "set with mixed types", Token: h(withBlockBytes(one, 0, "22100a0e0800120a3a080a0210010a021800")), Error: "version"},
		{Name: "empty set", Token: h(withBlockBytes(one, 0, "22080a06080012023a00")), Error: "version"},
		{Name: "key with algorithm 1 (P-256)", Token: h(editSigned(two, 1, func(s *pb.SignedBlock) { s.NextKey.Algorithm = pb.PublicKey_Algorithm(1).Enum() })), Error: "version"},
		{Name: "third-party signature (SignedBlock field 4)", Token: h(editSigned(two, 1, func(s *pb.SignedBlock) {
			s.ProtoReflect().SetUnknown(protoreflect.RawFields(unhex("2200")))
		})), Error: "version"},
		{Name: "term without content", Token: h(withBlockBytes(one, 0, "22060a0408001200")), Error: "format"},
		{Name: "term field with wrong wire type", Token: h(withBlockBytes(one, 0, "22080a06080012020a00")), Error: "format"},
		{Name: "empty", Token: "", Error: "format"},
		{Name: "truncated", Token: h(one[:len(one)-10]), Error: "format"},
		{Name: "two authority blocks", Token: h(twoAuth), Error: "format"},
		{Name: "field number 0", Token: "0001", Error: "format"},
		{Name: "unknown wire type", Token: "13", Error: "format"},
		{Name: "varint too long", Token: "08ffffffffffffffffffff01", Error: "format"},
	}
	vecs = append(vecs, repeatVectors(one, two)...)
	return tokensFile{
		Comment: []string{
			"Precheck of Biscuit tokens (SPEC 8.2): size ≤ max_size, blocks ≤ max_blocks, every block version = 3,",
			"and every protobuf field belongs to Datalog v3.0 (schema of biscuit-go v2.2.3); otherwise error version.",
			"A field that is not a list occurs at most once, at every level; otherwise error format.",
			"versions: expected versions (authority first); error: size, blocks, version or format.",
			"Signatures are not verified; the modified tokens deliberately have invalid signatures.",
			"Generated with go run ./cmd/vectors (biscuit-go, root seed 32 × 0x07).",
		},
		MaxSize:   4096,
		MaxBlocks: 8,
		Precheck:  vecs,
	}
}
