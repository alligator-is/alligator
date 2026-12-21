// vectors erzeugt die Testvektoren in vectors/*.json (Referenz für JS und Rust).
//
//	go run ./cmd/vectors ../vectors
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

	wire "alligator-wire"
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
	dir := "../vectors"
	if len(os.Args) > 1 {
		dir = os.Args[1]
	}
	f := file{Comment: []string{
		"Alligator Wire v2, SPEC Abschnitt 1 (Identität). Erzeugt mit go/cmd/vectors.",
		"Alle Bytes als Hex. HKDF ist das HKDF der Noise-Spezifikation mit HMAC-BLAKE2s: ck = seed, ikm = \"alligator-wire/2 mlkem\", zwei Ausgaben = mlkem_seed (d ‖ z).",
		"mlkem_ek = ML-KEM-768.KeyGen_internal(d, z).ek; mlkem_ek_hash = BLAKE2s-256(mlkem_ek).",
		"invalid_peer_ids und invalid_texts MÜSSEN abgelehnt werden; reason ist nur ein Hinweis, die erste fehlschlagende Prüfung darf je Sprache abweichen.",
		"static_key_mismatch: der statische Schlüssel von identities[mlkem_ek_of] passt nicht zur Peer-ID von identities[peer_id_of] im angegebenen Profil.",
	}}

	seeds := [][]byte{make([]byte, 32), make([]byte, 32), bytes.Repeat([]byte{0xff}, 32)}
	for i := range seeds[1] {
		seeds[1][i] = byte(i)
	}
	s3 := blake2s.Sum256([]byte("alligator-wire/2 testvektor"))
	seeds = append(seeds, s3[:])

	var ids []wire.Identity
	for _, seed := range seeds {
		c, err := wire.NewIdentity(seed, wire.ProfileClassic)
		must(err)
		q, err := wire.NewIdentity(seed, wire.ProfilePQ)
		must(err)
		ids = append(ids, q)
		pub := []byte(c.Ed25519.Public().(ed25519.PublicKey))
		xpriv := wire.X25519Private(seed)
		xpub := wire.PeerIDX25519(c.PeerID)
		// Gegenprobe: X25519(priv, Basispunkt) == Edwards → Montgomery(pub)
		k, err := ecdh.X25519().NewPrivateKey(xpriv)
		must(err)
		if !bytes.Equal(k.PublicKey().Bytes(), xpub) {
			panic("X25519-Gegenprobe fehlgeschlagen")
		}
		ek := q.MLKEM.EncapsulationKey().Bytes()
		eh := blake2s.Sum256(ek)
		f.Identities = append(f.Identities, identityVec{
			Seed: h(seed), Ed25519Public: h(pub), X25519Private: h(xpriv), X25519Public: h(xpub),
			Classic: classicVec{PeerID: h([]byte(c.PeerID)), Text: wire.PeerIDText(c.PeerID)},
			PQ: pqVec{MLKEMSeed: h(wire.MLKEMSeed(seed)), MLKEMEk: h(ek), MLKEMEkHash: h(eh[:]),
				PeerID: h([]byte(q.PeerID)), Text: wire.PeerIDText(q.PeerID)},
		})
		if len(wire.PeerIDText(c.PeerID)) != 56 || len(wire.PeerIDText(q.PeerID)) != 110 {
			panic("Länge der Textform")
		}
	}

	// Textform: Großschreibung wird angenommen und ergibt dieselbe Peer-ID.
	for _, v := range f.Identities[1:2] {
		f.TextValid = append(f.TextValid,
			textVec{Text: strings.ToUpper(v.Classic.Text), PeerID: v.Classic.PeerID},
			textVec{Text: strings.ToUpper(v.PQ.Text), PeerID: v.PQ.PeerID})
	}

	// Ungültige Schlüssel: kleine Ordnung (kanonisch), nicht kanonisch, kein Kurvenpunkt.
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
		if wire.CheckEd25519Key(unhex(k)) != wire.ErrKeySmallOrder {
			panic("kein Punkt kleiner Ordnung: " + k)
		}
		badKeys = append(badKeys, invalidVec{PeerID: k, Reason: "kleine Ordnung"})
	}
	// Torsionsanteil: B + T für T der Ordnung 2, 4 und 8 (SPEC 1).
	for _, t := range smallOrder[1:5] {
		T, err := new(edwards25519.Point).SetBytes(unhex(t))
		must(err)
		k := new(edwards25519.Point).Add(edwards25519.NewGeneratorPoint(), T).Bytes()
		if wire.CheckEd25519Key(k) != wire.ErrKeyTorsion {
			panic("kein Torsionsanteil: " + h(k))
		}
		badKeys = append(badKeys, invalidVec{PeerID: h(k), Reason: "Torsionsanteil"})
	}
	// y = p + k (k = 0..18), mit und ohne Vorzeichenbit; dazu x = 0 mit Vorzeichenbit.
	p := unhex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
	for k := 0; k < 19; k++ {
		for _, sign := range []byte{0, 0x80} {
			y := append([]byte{}, p...)
			y[0] += byte(k)
			y[31] |= sign
			if _, err := new(edwards25519.Point).SetBytes(y); err != nil {
				continue // kein Punkt
			}
			if wire.CheckEd25519Key(y) == nil {
				panic("nicht kanonisch angenommen")
			}
			badKeys = append(badKeys, invalidVec{PeerID: h(y), Reason: "nicht kanonisch (y ≥ p)"})
		}
	}
	negZero := unhex("0100000000000000000000000000000000000000000000000000000000000080")
	if wire.CheckEd25519Key(negZero) == nil {
		panic("-0 angenommen")
	}
	badKeys = append(badKeys, invalidVec{PeerID: h(negZero), Reason: "nicht kanonisch (x = 0 mit Vorzeichenbit)"})
	found := 0
	for y := 2; found < 2; y++ {
		k := make([]byte, 32)
		k[0] = byte(y)
		if _, err := new(edwards25519.Point).SetBytes(k); err != nil {
			badKeys = append(badKeys, invalidVec{PeerID: h(k), Reason: "kein Kurvenpunkt"})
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
		invalidVec{PeerID: "", Reason: "leer"},
		invalidVec{PeerID: gc[:66], Reason: "classic: 33 Byte"},
		invalidVec{PeerID: gc + "00", Reason: "classic: 35 Byte"},
		invalidVec{PeerID: gq[:134], Reason: "pq: 67 Byte"},
		invalidVec{PeerID: gq + "00", Reason: "pq: 69 Byte"},
		invalidVec{PeerID: "ed02" + gc[4:], Reason: "unbekanntes Präfix"},
		invalidVec{PeerID: "8180c002" + gq[8:], Reason: "unbekanntes Präfix"},
		invalidVec{PeerID: "1220" + gc[4:], Reason: "unbekanntes Präfix (sha2-256-Multihash)"},
	)
	for _, v := range f.InvalidIDs {
		if _, err := wire.ParsePeerID(unhex(v.PeerID)); err == nil {
			panic("ungültige Peer-ID angenommen: " + v.Reason)
		}
	}

	// Ungültige Textformen.
	ct := good.Classic.Text
	last := ct[len(ct)-1]
	alpha := "abcdefghijklmnopqrstuvwxyz234567"
	idx := strings.IndexByte(alpha, last)
	f.InvalidTexts = []invalidTextVec{
		{Text: "", Reason: "leer"},
		{Text: "b", Reason: "nur Präfix"},
		{Text: "z" + ct[1:], Reason: "anderes Multibase-Präfix"},
		{Text: ct[1:], Reason: "ohne Präfix"},
		{Text: ct + "a", Reason: "zu lang"},
		{Text: ct[:len(ct)-1] + string(alpha[idx|1]), Reason: "Füllbits ungleich null"},
		{Text: ct[:10] + "1" + ct[11:], Reason: "Zeichen außerhalb von base32"},
		{Text: ct + "=", Reason: "mit Padding"},
		{Text: "b" + strings.ToLower(strings.TrimRight(encodeB32(unhex(f.InvalidIDs[0].PeerID)), "=")), Reason: "gültige Textform, ungültiger Schlüssel"},
	}
	if f.InvalidTexts[5].Text == ct {
		panic("Füllbit-Vektor gleich gültigem Text")
	}
	for _, v := range f.InvalidTexts {
		if _, err := wire.ParsePeerIDText(v.Text); err == nil {
			panic("ungültige Textform angenommen: " + v.Reason)
		}
	}
	f.StaticKeyBad = []mismatchVec{{PeerIDOf: 1, MLKEMEkOf: 2, Profile: "pq"}, {PeerIDOf: 1, MLKEMEkOf: 1, Profile: "classic"}}

	mf := manifestVectors()
	mout, err := json.MarshalIndent(mf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "manifest.json"), append(mout, '\n'), 0o644))
	fmt.Println("vectors/manifest.json:", len(mf.Valid), "gültige,", len(mf.Invalid), "ungültige Manifeste,", len(mf.WrongHash), "falsche Hashes")

	tf := tokenVectors()
	tout, err := json.MarshalIndent(tf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "token-precheck.json"), append(tout, '\n'), 0o644))
	fmt.Println("vectors/token-precheck.json:", len(tf.Precheck), "Fälle")

	pf := paddingVectors()
	pout, err := json.MarshalIndent(pf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "padding.json"), append(pout, '\n'), 0o644))
	fmt.Println("vectors/padding.json:", len(pf.Padme), "Padmé-Werte,", len(pf.Padded), "aufgefüllte Nachrichten")

	hf := helloVectors()
	hout, err := json.MarshalIndent(hf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "hello.json"), append(hout, '\n'), 0o644))
	fmt.Println("vectors/hello.json:", len(hf.Valid), "gültige,", len(hf.Invalid), "ungültige HELLOs")

	ff := framesVectors()
	fout, err := json.MarshalIndent(ff, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "frames.json"), append(fout, '\n'), 0o644))
	fmt.Println("vectors/frames.json:", len(ff.Values), "Werte,", len(ff.InvalidValues), "ungültige Werte,", len(ff.Frames), "Frame-Folgen,", len(ff.InvalidFrames), "ungültige Frames")

	nf := noiseVectors(ids)
	nout, err := json.MarshalIndent(nf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "noise-ik.json"), append(nout, '\n'), 0o644))
	fmt.Println("vectors/noise-ik.json:", len(nf.Cases), "Handshakes,", len(nf.SmallOrder), "Schlüssel kleiner Ordnung")

	qf := pqVectors()
	qout, err := json.MarshalIndent(qf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "noise-ik-pq.json"), append(qout, '\n'), 0o644))
	fmt.Println("vectors/noise-ik-pq.json:", len(qf.Cases), "Handshakes im Profil pq")

	arf := addressRecordVectors()
	arout, err := json.MarshalIndent(arf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "address-record.json"), append(arout, '\n'), 0o644))
	fmt.Println("vectors/address-record.json:", len(arf.Valid), "gültig,", len(arf.Invalid), "ungültig,", len(arf.Store), "Fälle für den Speicher")

	tkf := ticketVectors()
	tkout, err := json.MarshalIndent(tkf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "ticket.json"), append(tkout, '\n'), 0o644))
	fmt.Println("vectors/ticket.json:", len(tkf.Valid), "gültig,", len(tkf.Aliases), "Aliase,", len(tkf.Invalid), "ungültig")

	maf := multiaddrVectors(f.Identities[1].Classic.Text)
	maout, err := json.MarshalIndent(maf, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "multiaddr.json"), append(maout, '\n'), 0o644))
	fmt.Println("vectors/multiaddr.json:", len(maf.Valid), "gültig,", len(maf.Aliases), "Aliase,", len(maf.InvalidTexts), "ungültige Texte,", len(maf.InvalidBytes), "ungültige Bytes")

	out, err := json.MarshalIndent(f, "", "  ")
	must(err)
	must(os.WriteFile(filepath.Join(dir, "identity.json"), append(out, '\n'), 0o644))
	fmt.Println("vectors/identity.json:", len(f.Identities), "Identitäten,", len(f.InvalidIDs), "ungültige Peer-IDs,", len(f.InvalidTexts), "ungültige Textformen")
}

func encodeB32(b []byte) string {
	return strings.ToUpper(wire.PeerIDText(wire.PeerID(b))[1:])
}
