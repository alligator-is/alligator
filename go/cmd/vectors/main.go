// vectors generates the test vectors in vectors/*.json (reference for JS and Rust).
//
//	go run ./cmd/vectors ../spec/vectors
package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"filippo.io/edwards25519"
	"golang.org/x/crypto/blake2s"

	alligator "alligator.is/go"
)

type classicVec struct {
	PeerID string `json:"peer_id"`
	Text   string `json:"text"`
}

type pqVec struct {
	MLKEMSeed   string `json:"mlkem_seed"`
	MLKEMEk     string `json:"mlkem_ek"`
	MLKEMEkHash string `json:"mlkem_ek_hash"`
	PeerID      string `json:"peer_id"`
	Text        string `json:"text"`
}

type identityVec struct {
	Seed          string     `json:"seed"`
	Ed25519Public string     `json:"ed25519_public"`
	X25519Private string     `json:"x25519_private"`
	X25519Public  string     `json:"x25519_public"`
	Classic       classicVec `json:"classic"`
	PQ            pqVec      `json:"pq"`
}

type invalidVec struct {
	PeerID string `json:"peer_id"`
	Reason string `json:"reason"`
}

type invalidTextVec struct {
	Text   string `json:"text"`
	Reason string `json:"reason"`
}

type textVec struct {
	Text   string `json:"text"`
	PeerID string `json:"peer_id"`
}

type mismatchVec struct {
	PeerIDOf  int    `json:"peer_id_of"`
	MLKEMEkOf int    `json:"mlkem_ek_of"`
	Profile   string `json:"profile"`
}

type file struct {
	Comment      []string         `json:"comment"`
	Identities   []identityVec    `json:"identities"`
	TextValid    []textVec        `json:"text_valid"`
	InvalidIDs   []invalidVec     `json:"invalid_peer_ids"`
	InvalidTexts []invalidTextVec `json:"invalid_texts"`
	StaticKeyBad []mismatchVec    `json:"static_key_mismatch"`
}

func h(b []byte) string { return hex.EncodeToString(b) }

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func unhex(s string) []byte {
	b, err := hex.DecodeString(s)
	must(err)
	return b
}

func main() {
	dir := "../spec/vectors"
	if len(os.Args) > 1 {
		dir = os.Args[1]
	}
	f := file{Comment: []string{
		"Alligator v2, SPEC section 1 (identity). Generated with go/cmd/vectors.",
		"All bytes as hex. HKDF is the HKDF of the Noise specification with HMAC-BLAKE2s: ck = seed, ikm = \"alligator/2 mlkem\", two outputs = mlkem_seed (d ‖ z).",
		"mlkem_ek = ML-KEM-768.KeyGen_internal(d, z).ek; mlkem_ek_hash = BLAKE2s-256(mlkem_ek).",
		"invalid_peer_ids and invalid_texts MUST be rejected; reason is only a hint, the first failing check may differ per language.",
		"static_key_mismatch: the static key of identities[mlkem_ek_of] does not match the peer ID of identities[peer_id_of] in the given profile.",
	}}

	seeds := [][]byte{make([]byte, 32), make([]byte, 32), bytes.Repeat([]byte{0xff}, 32)}
	for i := range seeds[1] {
		seeds[1][i] = byte(i)
	}
	s3 := blake2s.Sum256([]byte("alligator/2 testvektor"))
	seeds = append(seeds, s3[:])

	var ids []alligator.Identity
	for _, seed := range seeds {
		c, err := alligator.NewIdentity(seed, alligator.ProfileClassic)
		must(err)
		q, err := alligator.NewIdentity(seed, alligator.ProfilePQ)
		must(err)
		ids = append(ids, q)
		pub := []byte(c.Ed25519.Public().(ed25519.PublicKey))
		xpriv := alligator.X25519Private(seed)
		xpub := alligator.PeerIDX25519(c.PeerID)
		// Cross-check: X25519(priv, base point) == Edwards → Montgomery(pub)
		k, err := ecdh.X25519().NewPrivateKey(xpriv)
		must(err)
		if !bytes.Equal(k.PublicKey().Bytes(), xpub) {
			panic("X25519 cross-check failed")
		}
		ek := q.MLKEM.EncapsulationKey().Bytes()
		eh := blake2s.Sum256(ek)
		f.Identities = append(f.Identities, identityVec{
			Seed: h(seed), Ed25519Public: h(pub), X25519Private: h(xpriv), X25519Public: h(xpub),
			Classic: classicVec{PeerID: h([]byte(c.PeerID)), Text: alligator.PeerIDText(c.PeerID)},
			PQ: pqVec{MLKEMSeed: h(alligator.MLKEMSeed(seed)), MLKEMEk: h(ek), MLKEMEkHash: h(eh[:]),
				PeerID: h([]byte(q.PeerID)), Text: alligator.PeerIDText(q.PeerID)},
		})
		if len(alligator.PeerIDText(c.PeerID)) != 56 || len(alligator.PeerIDText(q.PeerID)) != 110 {
			panic("length of the text form")
		}
	}

	// Text form: upper case is accepted and yields the same peer ID.
	for _, v := range f.Identities[1:2] {
		f.TextValid = append(f.TextValid,
			textVec{Text: strings.ToUpper(v.Classic.Text), PeerID: v.Classic.PeerID},
			textVec{Text: strings.ToUpper(v.PQ.Text), PeerID: v.PQ.PeerID})
	}

	// Invalid keys: small order (canonical), non-canonical, not a curve point.
	var badKeys []invalidVec
	smallOrder := []string{
		"0100000000000000000000000000000000000000000000000000000000000000",
		"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"0000000000000000000000000000000000000000000000000000000000000000",
		"0000000000000000000000000000000000000000000000000000000000000080",
		"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
		"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
		"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
		"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
	}
	for _, k := range smallOrder {
		if alligator.CheckEd25519Key(unhex(k)) != alligator.ErrKeySmallOrder {
			panic("not a small-order point: " + k)
		}
		badKeys = append(badKeys, invalidVec{PeerID: k, Reason: "small order"})
	}
	// Torsion component: B + T for T of order 2, 4 and 8 (SPEC 1).
	for _, t := range smallOrder[1:5] {
		T, err := new(edwards25519.Point).SetBytes(unhex(t))
		must(err)
		k := new(edwards25519.Point).Add(edwards25519.NewGeneratorPoint(), T).Bytes()
		if alligator.CheckEd25519Key(k) != alligator.ErrKeyTorsion {
			panic("no torsion component: " + h(k))
		}
		badKeys = append(badKeys, invalidVec{PeerID: h(k), Reason: "torsion component"})
	}
	// y = p + k (k = 0..18), with and without sign bit; plus x = 0 with sign bit.
	p := unhex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
	for k := 0; k < 19; k++ {
		for _, sign := range []byte{0, 0x80} {
			y := append([]byte{}, p...)
			y[0] += byte(k)
			y[31] |= sign
			if _, err := new(edwards25519.Point).SetBytes(y); err != nil {
				continue // not a point
			}
			if alligator.CheckEd25519Key(y) == nil {
				panic("non-canonical accepted")
			}
			badKeys = append(badKeys, invalidVec{PeerID: h(y), Reason: "non-canonical (y ≥ p)"})
		}
	}
	negZero := unhex("0100000000000000000000000000000000000000000000000000000000000080")
	if alligator.CheckEd25519Key(negZero) == nil {
		panic("-0 accepted")
	}
	badKeys = append(badKeys, invalidVec{PeerID: h(negZero), Reason: "non-canonical (x = 0 with sign bit)"})
	found := 0
	for y := 2; found < 2; y++ {
		k := make([]byte, 32)
		k[0] = byte(y)
		if _, err := new(edwards25519.Point).SetBytes(k); err != nil {
			badKeys = append(badKeys, invalidVec{PeerID: h(k), Reason: "not a curve point"})
			found++
		}
	}
	zero32 := make([]byte, 32)
	for _, bk := range badKeys {
		k := unhex(bk.PeerID)
		f.InvalidIDs = append(f.InvalidIDs,
			invalidVec{PeerID: "ed01" + h(k), Reason: "classic: " + bk.Reason},
			invalidVec{PeerID: "8180c001" + h(k) + h(zero32), Reason: "pq: " + bk.Reason})
	}
	good := f.Identities[1]
	gc, gq := good.Classic.PeerID, good.PQ.PeerID
	f.InvalidIDs = append(f.InvalidIDs,
		invalidVec{PeerID: "", Reason: "empty"},
		invalidVec{PeerID: gc[:66], Reason: "classic: 33 bytes"},
		invalidVec{PeerID: gc + "00", Reason: "classic: 35 bytes"},
		invalidVec{PeerID: gq[:134], Reason: "pq: 67 bytes"},
		invalidVec{PeerID: gq + "00", Reason: "pq: 69 bytes"},
		invalidVec{PeerID: "ed02" + gc[4:], Reason: "unknown prefix"},
		invalidVec{PeerID: "8180c002" + gq[8:], Reason: "unknown prefix"},
		invalidVec{PeerID: "1220" + gc[4:], Reason: "unknown prefix (sha2-256 multihash)"},
	)
	for _, v := range f.InvalidIDs {
		if _, err := alligator.ParsePeerID(unhex(v.PeerID)); err == nil {
			panic("invalid peer ID accepted: " + v.Reason)
		}
	}

	// Invalid text forms.
	ct := good.Classic.Text
	last := ct[len(ct)-1]
	alpha := "abcdefghijklmnopqrstuvwxyz234567"
	idx := strings.IndexByte(alpha, last)
	f.InvalidTexts = []invalidTextVec{
		{Text: "", Reason: "empty"},
		{Text: "b", Reason: "prefix only"},
		{Text: "z" + ct[1:], Reason: "different multibase prefix"},
		{Text: ct[1:], Reason: "without prefix"},
		{Text: ct + "a", Reason: "too long"},
		{Text: ct[:len(ct)-1] + string(alpha[idx|1]), Reason: "padding bits not zero"},
		{Text: ct[:10] + "1" + ct[11:], Reason: "character outside base32"},
		{Text: ct + "=", Reason: "with padding"},
		{Text: "b" + strings.ToLower(strings.TrimRight(encodeB32(unhex(f.InvalidIDs[0].PeerID)), "=")), Reason: "valid text form, invalid key"},
	}
	if f.InvalidTexts[5].Text == ct {
		panic("padding-bit vector equals valid text")
	}
	for _, v := range f.InvalidTexts {
		if _, err := alligator.ParsePeerIDText(v.Text); err == nil {
			panic("invalid text form accepted: " + v.Reason)
		}
	}
	f.StaticKeyBad = []mismatchVec{{PeerIDOf: 1, MLKEMEkOf: 2, Profile: "pq"}, {PeerIDOf: 1, MLKEMEkOf: 1, Profile: "classic"}}

	mf := manifestVectors()
	mout, err := json.MarshalIndent(mf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "manifest.json"), append(mout, '\n'), 0o644))
	fmt.Println("vectors/manifest.json:", len(mf.Valid), "valid,", len(mf.Invalid), "invalid manifests,", len(mf.WrongHash), "wrong hashes")

	tf := tokenVectors()
	tout, err := json.MarshalIndent(tf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "token-precheck.json"), append(tout, '\n'), 0o644))
	fmt.Println("vectors/token-precheck.json:", len(tf.Precheck), "cases")

	te := tokenEndVectors()
	teout, err := json.MarshalIndent(te, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "token-end.json"), append(teout, '\n'), 0o644))
	fmt.Println("vectors/token-end.json:", len(te.Tokens), "tokens")

	pf := paddingVectors()
	pout, err := json.MarshalIndent(pf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "padding.json"), append(pout, '\n'), 0o644))
	fmt.Println("vectors/padding.json:", len(pf.Padme), "Padmé values,", len(pf.Padded), "padded messages")

	hf := helloVectors()
	hout, err := json.MarshalIndent(hf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "hello.json"), append(hout, '\n'), 0o644))
	fmt.Println("vectors/hello.json:", len(hf.Valid), "valid,", len(hf.Invalid), "invalid HELLOs")

	ff := framesVectors()
	fout, err := json.MarshalIndent(ff, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "frames.json"), append(fout, '\n'), 0o644))
	fmt.Println("vectors/frames.json:", len(ff.Values), "values,", len(ff.InvalidValues), "invalid values,", len(ff.Frames), "frame sequences,", len(ff.InvalidFrames), "invalid frames")

	nf := noiseVectors(ids)
	nout, err := json.MarshalIndent(nf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "noise-ik.json"), append(nout, '\n'), 0o644))
	fmt.Println("vectors/noise-ik.json:", len(nf.Cases), "handshakes,", len(nf.SmallOrder), "small-order keys")

	qf := pqVectors()
	qout, err := json.MarshalIndent(qf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "noise-ik-pq.json"), append(qout, '\n'), 0o644))
	fmt.Println("vectors/noise-ik-pq.json:", len(qf.Cases), "handshakes in profile pq")

	arf := addressRecordVectors()
	arout, err := json.MarshalIndent(arf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "address-record.json"), append(arout, '\n'), 0o644))
	fmt.Println("vectors/address-record.json:", len(arf.Valid), "valid,", len(arf.Invalid), "invalid,", len(arf.Store), "store cases")

	tkf := ticketVectors()
	tkout, err := json.MarshalIndent(tkf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "ticket.json"), append(tkout, '\n'), 0o644))
	fmt.Println("vectors/ticket.json:", len(tkf.Valid), "valid,", len(tkf.Aliases), "aliases,", len(tkf.Invalid), "invalid")

	ivf := inviteVectors()
	ivout, err := json.MarshalIndent(ivf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "invite.json"), append(ivout, '\n'), 0o644))
	fmt.Println("vectors/invite.json:", len(ivf.Valid), "valid,", len(ivf.TooLong), "too long,", len(ivf.Fit), "fit,", len(ivf.Aliases), "aliases,", len(ivf.Invalid), "invalid,", len(ivf.Records), "records,", len(ivf.OldRecords), "old records")

	maf := multiaddrVectors(f.Identities[1].Classic.Text)
	maout, err := json.MarshalIndent(maf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "multiaddr.json"), append(maout, '\n'), 0o644))
	fmt.Println("vectors/multiaddr.json:", len(maf.Valid), "valid,", len(maf.Aliases), "aliases,", len(maf.InvalidTexts), "invalid texts,", len(maf.InvalidBytes), "invalid bytes")

	dbf := dhtBlindVectors()
	dbout, err := json.MarshalIndent(dbf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "dht-blind.json"), append(dbout, '\n'), 0o644))

	dhtout, err := json.MarshalIndent(dhtVectors(), "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "dht.json"), append(dhtout, '\n'), 0o644))
	fmt.Println("vectors/dht-blind.json:", len(dbf.Valid), "valid,", len(dbf.Factors), "factors,", len(dbf.RejectedKeys), "rejected keys,", len(dbf.BadSignatures), "bad signatures")

	out, err := json.MarshalIndent(f, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "identity.json"), append(out, '\n'), 0o644))
	fmt.Println("vectors/identity.json:", len(f.Identities), "identities,", len(f.InvalidIDs), "invalid peer IDs,", len(f.InvalidTexts), "invalid text forms")
}

func encodeB32(b []byte) string {
	return strings.ToUpper(alligator.PeerIDText(alligator.PeerID(b))[1:])
}
