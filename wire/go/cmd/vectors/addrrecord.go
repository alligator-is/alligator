package main

import (
	"crypto/ed25519"
	"crypto/sha512"
	"encoding/hex"
	"fmt"
	"math/big"
	"strings"

	wire "alligator-wire"

	"filippo.io/edwards25519"
)

type arValid struct {
	Name     string   `json:"name"`
	Seed     string   `json:"seed"`
	Profile  string   `json:"profile"`
	NowMs    uint64   `json:"now_ms"`
	Addrs    []string `json:"addrs"`
	TTL      uint64   `json:"ttl"`
	StaticEK bool     `json:"static_ek"`
	PeerID   string   `json:"peer_id"`
	Record   string   `json:"record"`
}

type arInvalid struct {
	Name   string `json:"name"`
	Record string `json:"record"`
}

type arStep struct {
	Op     string `json:"op"`      // put oder get
	Record string `json:"record"`  // put: der Record; get: erwarteter Record, leer = keiner
	PeerID string `json:"peer_id"` // nur get
	NowMs  uint64 `json:"now_ms"`
	Result string `json:"result"` // nur put
}

type arStoreCase struct {
	Name     string   `json:"name"`
	Capacity int      `json:"capacity"`
	Steps    []arStep `json:"steps"`
}

type addressRecordFile struct {
	Comment []string      `json:"comment"`
	Valid   []arValid     `json:"valid"`
	Invalid []arInvalid   `json:"invalid"`
	Parse   []arInvalid   `json:"parse_valid"`
	Store   []arStoreCase `json:"store"`
}

const arNow = uint64(1_797_800_000_000) // 2026-12-21

func addressRecordVectors() addressRecordFile {
	f := addressRecordFile{Comment: []string{
		"Alligator Wire v2, SPEC Abschnitt 2 (Adress-Record). Erzeugt mit go/cmd/vectors.",
		"valid: aus seed (hex), profile, now_ms (= seq), addrs (Multiaddr-Text), ttl und static_ek entsteht genau record (Ed25519 ist deterministisch); ParseAddressRecord(record) gibt dieselben Felder.",
		"invalid MÜSSEN abgelehnt werden (ohne Zeit); name ist nur ein Hinweis.",
		"parse_valid MÜSSEN angenommen werden: Grenzfälle der Ed25519-Prüfung (cofactorlos nach RFC 8032, wie Go crypto/ed25519).",
		"store: Schritte gegen einen leeren Speicher mit capacity Einträgen. put gibt result (ok, known, old, expired, future, invalid); get gibt den gespeicherten Record oder keinen (leer).",
	}}
	s1, s9 := seedBytes(1), seedBytes(9)
	c1 := mustID(s1, wire.ProfileClassic)
	q1 := mustID(s1, wire.ProfilePQ)
	c9 := mustID(s9, wire.ProfileClassic)
	q9 := mustID(s9, wire.ProfilePQ)

	ma := func(ts ...string) [][]byte {
		out := [][]byte{}
		for _, t := range ts {
			b, err := wire.ParseMultiaddr(t)
			must(err)
			out = append(out, b)
		}
		return out
	}
	relay := wire.PeerIDText(c9.PeerID)
	sixteen := []string{}
	for i := range 16 {
		sixteen = append(sixteen, fmt.Sprintf("/ip6/2001:db8::%x/tcp/%d", i+1, 4100+i))
	}
	add := func(name string, id wire.Identity, seed []byte, profile string, addrs []string, ttl uint64, ek bool) []byte {
		rec, err := wire.CreateAddressRecord(id, ma(addrs...), ttl, arNow, ek)
		must(err)
		f.Valid = append(f.Valid, arValid{name, h(seed), profile, arNow, addrs, ttl, ek, h([]byte(id.PeerID)), h(rec)})
		return rec
	}
	recA := add("classic, zwei Adressen", c1, s1, "classic", []string{"/ip4/203.0.113.7/tcp/4100", "/dns/knoten.example.org/tcp/443"}, 3600, false)
	add("classic, ohne Adressen", c1, s1, "classic", []string{}, 60, false)
	add("classic, 16 Adressen", c1, s1, "classic", sixteen, 600, false)
	add("classic, Relay-Adresse", c1, s1, "classic", []string{"/ip4/192.0.2.1/tcp/4100/alg-relay/" + relay}, wire.MaxRecordTTL, false)
	add("pq mit static-ek", q1, s1, "pq", []string{"/ip6/2001:db8::7/tcp/4100"}, 3600, true)
	add("pq ohne static-ek", q1, s1, "pq", []string{"/ip6/2001:db8::7/tcp/4100"}, 3600, false)

	// Ungültige: von Hand gebaut, meist mit gültiger Signatur, damit genau eine Regel greift.
	enc := func(v any) []byte {
		b, err := wire.EncodeValue(v)
		must(err)
		return b
	}
	hdr := []byte{0xa1, 0x01, 0x27}
	aad := []byte("alligator-wire/2 addr")
	signWith := func(key ed25519.PrivateKey, prot []byte, aad []byte, payload []byte) []byte {
		return ed25519.Sign(key, enc([]any{"Signature1", prot, aad, payload}))
	}
	cose := func(prot []byte, unprot any, payload []byte, sig []byte) []byte {
		return enc([]any{prot, unprot, payload, sig})
	}
	rec := func(payload []byte) []byte {
		return cose(hdr, map[any]any{}, payload, signWith(c1.Ed25519, hdr, aad, payload))
	}
	pl := func(extra ...any) []byte {
		return enc(append([]any{[]byte(c1.PeerID), arNow, []any{}, uint64(3600)}, extra...))
	}
	good := pl()
	goodSig := signWith(c1.Ed25519, hdr, aad, good)
	flip := func(b []byte, i int) []byte {
		c := append([]byte{}, b...)
		c[i] ^= 1
		return c
	}
	// s + L (gleiche Signatur, nicht kanonisches s)
	L, _ := new(big.Int).SetString("7237005577332262213973186563042994240857116359379907606001950938285454250989", 10)
	sLE := goodSig[32:]
	sBE := make([]byte, 32)
	for i := range 32 {
		sBE[i] = sLE[31-i]
	}
	s := new(big.Int).Add(new(big.Int).SetBytes(sBE), L)
	sb := s.FillBytes(make([]byte, 32))
	bigS := append([]byte{}, goodSig[:32]...)
	for i := range 32 {
		bigS = append(bigS, sb[31-i])
	}
	payloadWith := func(peer []byte, seq any, addrs any, ttl any, extra ...any) []byte {
		return rec(enc(append([]any{peer, seq, addrs, ttl}, extra...)))
	}
	longDNS := []any{}
	for i := range 16 {
		b, err := wire.ParseMultiaddr(fmt.Sprintf("/dns/%s%02d.example/tcp/4100", strings.Repeat("a", 58), i))
		must(err)
		longDNS = append(longDNS, b)
	}
	seventeen := []any{}
	for _, b := range ma(append(sixteen, "/ip4/1.2.3.4/tcp/1")...) {
		seventeen = append(seventeen, b)
	}
	// seq als 8-Byte-Zahl (nicht kanonisch)
	nonCanon := enc([]any{[]byte(c1.PeerID)})
	nonCanon[0] = 0x84
	nonCanon = append(nonCanon, 0x1b, 0, 0, 0, 0, 0, 0, 0, 5, 0x80, 0x19, 0x0e, 0x10)
	ekQ9 := q9.MLKEM.EncapsulationKey().Bytes()
	ekQ1 := q1.MLKEM.EncapsulationKey().Bytes()
	pqRec := func(payload []byte) []byte {
		return cose(hdr, map[any]any{}, payload, signWith(q1.Ed25519, hdr, aad, payload))
	}
	for _, x := range []struct {
		name string
		rec  []byte
	}{
		{"kein CBOR", []byte{0xff}},
		{"leer", []byte{}},
		{"Tag 18 (COSE_Sign1 getaggt)", append([]byte{0xd2}, recA...)},
		{"drei Elemente", enc([]any{hdr, map[any]any{}, good})},
		{"fünf Elemente", enc([]any{hdr, map[any]any{}, good, goodSig, []byte{}})},
		{"Bytes nach dem Record", append(append([]byte{}, recA...), 0x00)},
		{"protected mit alg -7", func() []byte {
			p := []byte{0xa1, 0x01, 0x26}
			return cose(p, map[any]any{}, good, signWith(c1.Ed25519, p, aad, good))
		}()},
		{"protected als Map statt bstr", enc([]any{map[any]any{uint64(1): int64(-8)}, map[any]any{}, good, goodSig})},
		{"unprotected nicht leer", cose(hdr, map[any]any{uint64(4): []byte{1}}, good, goodSig)},
		{"payload kein bstr", enc([]any{hdr, map[any]any{}, []any{}, goodSig})},
		{"Signatur verändert", cose(hdr, map[any]any{}, good, flip(goodSig, 5))},
		{"Signatur 63 Byte", cose(hdr, map[any]any{}, good, goodSig[:63])},
		{"Signatur mit s + L", cose(hdr, map[any]any{}, good, bigS)},
		{"anderer Schlüssel", cose(hdr, map[any]any{}, good, signWith(c9.Ed25519, hdr, aad, good))},
		{"external_aad von Widerrufen", cose(hdr, map[any]any{}, good, signWith(c1.Ed25519, hdr, []byte("alligator-wire/2 revoke"), good))},
		{"ohne external_aad", cose(hdr, map[any]any{}, good, signWith(c1.Ed25519, hdr, []byte{}, good))},
		{"payload mit drei Elementen", rec(enc([]any{[]byte(c1.PeerID), arNow, []any{}}))},
		{"payload mit sechs Elementen", rec(pl([]byte{}, []byte{}))},
		{"payload kein Array", rec(enc(uint64(1)))},
		{"payload nicht kanonisch (seq mit 8 Byte)", rec(nonCanon)},
		{"Peer-ID mit falschem Präfix", payloadWith(append([]byte{0xee, 0x01}, []byte(c1.PeerID)[2:]...), arNow, []any{}, uint64(3600))},
		{"Peer-ID zu kurz", payloadWith([]byte(c1.PeerID)[:33], arNow, []any{}, uint64(3600))},
		{"seq als Text", payloadWith([]byte(c1.PeerID), "1", []any{}, uint64(3600))},
		{"seq negativ", payloadWith([]byte(c1.PeerID), int64(-1), []any{}, uint64(3600))},
		{"seq über 2^53 − 1", payloadWith([]byte(c1.PeerID), uint64(1<<53), []any{}, uint64(3600))},
		{"Adressen keine Liste", payloadWith([]byte(c1.PeerID), arNow, []byte{}, uint64(3600))},
		{"17 Adressen", payloadWith([]byte(c1.PeerID), arNow, seventeen, uint64(3600))},
		{"Adresse kein bstr", payloadWith([]byte(c1.PeerID), arNow, []any{"/ip4/1.2.3.4/tcp/1"}, uint64(3600))},
		{"Adresse ungültig (ip4 abgeschnitten)", payloadWith([]byte(c1.PeerID), arNow, []any{[]byte{0x04, 1, 2, 3}}, uint64(3600))},
		{"ttl 0", payloadWith([]byte(c1.PeerID), arNow, []any{}, uint64(0))},
		{"ttl über 7 Tage", payloadWith([]byte(c1.PeerID), arNow, []any{}, uint64(wire.MaxRecordTTL+1))},
		{"größer als 1 KB", payloadWith([]byte(c1.PeerID), arNow, longDNS, uint64(3600))},
		{"static-ek im Profil classic", payloadWith([]byte(c1.PeerID), arNow, []any{}, uint64(3600), ekQ1)},
		{"static-ek eines anderen Schlüssels", pqRec(enc([]any{[]byte(q1.PeerID), arNow, []any{}, uint64(3600), ekQ9}))},
		{"static-ek zu kurz", pqRec(enc([]any{[]byte(q1.PeerID), arNow, []any{}, uint64(3600), ekQ1[:1183]}))},
	} {
		if _, err := wire.ParseAddressRecord(x.rec); err == nil {
			panic("angenommen: " + x.name)
		}
		f.Invalid = append(f.Invalid, arInvalid{x.name, h(x.rec)})
	}

	// R = Neutralelement (kleine Ordnung): s = k·a, gültig nach RFC 8032 ohne Cofactor.
	{
		h512 := sha512.Sum512(s1)
		a, err := edwards25519.NewScalar().SetBytesWithClamping(h512[:32])
		must(err)
		R := edwards25519.NewIdentityPoint().Bytes()
		kh := sha512.New()
		kh.Write(R)
		kh.Write(wire.PeerIDEd25519(c1.PeerID))
		kh.Write(enc([]any{"Signature1", hdr, aad, good}))
		k, err := edwards25519.NewScalar().SetUniformBytes(kh.Sum(nil))
		must(err)
		sig := append(append([]byte{}, R...), edwards25519.NewScalar().Multiply(k, a).Bytes()...)
		r := cose(hdr, map[any]any{}, good, sig)
		if _, err := wire.ParseAddressRecord(r); err != nil {
			panic("R = Neutralelement abgelehnt")
		}
		f.Parse = append(f.Parse, arInvalid{"Signatur mit R = Neutralelement (kleine Ordnung)", h(r)})
	}

	// Torsionsanteil (T der Ordnung 8): mit Cofactor geprüft gültig, ohne Cofactor nicht
	// (SPEC 1). Eine Prüfung nur mit Cofactor nähme beide an.
	{
		T, err := new(edwards25519.Point).SetBytes(unhex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"))
		must(err)
		h512 := sha512.Sum512(s1)
		a, err := edwards25519.NewScalar().SetBytesWithClamping(h512[:32])
		must(err)
		rh := sha512.Sum512([]byte("torsion"))
		r, err := edwards25519.NewScalar().SetUniformBytes(rh[:])
		must(err)
		A := new(edwards25519.Point).ScalarBaseMult(a)
		sign := func(R, A *edwards25519.Point, payload []byte) []byte {
			kh := sha512.New()
			kh.Write(R.Bytes())
			kh.Write(A.Bytes())
			kh.Write(enc([]any{"Signature1", hdr, aad, payload}))
			k, err := edwards25519.NewScalar().SetUniformBytes(kh.Sum(nil))
			must(err)
			s := edwards25519.NewScalar().MultiplyAdd(k, a, r)
			d := new(edwards25519.Point).ScalarBaseMult(s)
			d.Subtract(d, R)
			d.Subtract(d, new(edwards25519.Point).ScalarMult(k, A))
			if d.MultByCofactor(d).Equal(edwards25519.NewIdentityPoint()) != 1 {
				panic("mit Cofactor nicht gültig")
			}
			return append(R.Bytes(), s.Bytes()...)
		}
		rT := new(edwards25519.Point).Add(new(edwards25519.Point).ScalarBaseMult(r), T)
		aT := new(edwards25519.Point).Add(A, T)
		pT := enc([]any{append([]byte{0xed, 0x01}, aT.Bytes()...), arNow, []any{}, uint64(3600)})
		for _, x := range []struct {
			name string
			rec  []byte
		}{
			{"R mit Torsionsanteil (nur mit Cofactor gültig)", cose(hdr, map[any]any{}, good, sign(rT, A, good))},
			{"Peer-ID mit Torsionsanteil (nur mit Cofactor gültig)", cose(hdr, map[any]any{}, pT, sign(new(edwards25519.Point).ScalarBaseMult(r), aT, pT))},
		} {
			if _, err := wire.ParseAddressRecord(x.rec); err == nil {
				panic("angenommen: " + x.name)
			}
			f.Invalid = append(f.Invalid, arInvalid{x.name, h(x.rec)})
		}
	}

	// Speicher
	at := func(seq uint64, ttl uint64) string {
		r, err := wire.CreateAddressRecord(c1, ma("/ip4/203.0.113.7/tcp/4100"), ttl, seq, false)
		must(err)
		return h(r)
	}
	other := func(seed byte, seq uint64, ttl uint64) (string, string) {
		id := mustID(seedBytes(seed), wire.ProfileClassic)
		r, err := wire.CreateAddressRecord(id, ma("/ip4/203.0.113.7/tcp/4100"), ttl, seq, false)
		must(err)
		return h(r), h([]byte(id.PeerID))
	}
	p1 := h([]byte(c1.PeerID))
	put := func(rec string, now uint64, result string) arStep { return arStep{"put", rec, "", now, result} }
	get := func(peer string, now uint64, rec string) arStep { return arStep{"get", rec, peer, now, ""} }
	r1, r2 := at(arNow, 3600), at(arNow+1000, 3600)
	f.Store = append(f.Store, arStoreCase{"höchste seq gewinnt", 10, []arStep{
		put(r1, arNow, "ok"),
		put(r1, arNow, "known"),
		get(p1, arNow, r1),
		put(r2, arNow+1000, "ok"),
		put(r1, arNow+1000, "old"),
		put(at(arNow+1000, 60), arNow+1000, "old"),
		get(p1, arNow+2000, r2),
		put(hex.EncodeToString([]byte{0xff}), arNow, "invalid"),
	}})
	f.Store = append(f.Store, arStoreCase{"Zeit: Zukunft und Ablauf", 10, []arStep{
		put(at(arNow+wire.MaxRecordFutureMs+1, 3600), arNow, "future"),
		put(at(arNow+wire.MaxRecordFutureMs, 60), arNow, "ok"),
		get(p1, arNow+wire.MaxRecordFutureMs+60_000, at(arNow+wire.MaxRecordFutureMs, 60)),
		get(p1, arNow+wire.MaxRecordFutureMs+60_001, ""),
		put(at(arNow, 60), arNow+60_000, "ok"),
		put(at(arNow+1, 60), arNow+60_002, "expired"),
	}})
	a, pa := other(2, arNow, 100)
	b, pb := other(3, arNow, 200)
	c, pc := other(4, arNow, 300)
	f.Store = append(f.Store, arStoreCase{"voll: der früheste Ablauf weicht", 2, []arStep{
		put(a, arNow, "ok"),
		put(b, arNow, "ok"),
		put(c, arNow, "ok"),
		get(pa, arNow, ""),
		get(pb, arNow, b),
		get(pc, arNow, c),
	}})
	return f
}

func mustID(seed []byte, p wire.Profile) wire.Identity {
	id, err := wire.NewIdentity(seed, p)
	must(err)
	return id
}
