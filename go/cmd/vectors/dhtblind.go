package main

import (
	"bytes"
	"crypto/sha512"
	"encoding/hex"
	"math/big"
	"slices"

	"filippo.io/edwards25519"
	"golang.org/x/crypto/blake2s"

	alligator "alligator.is/go"
)

type dbValid struct {
	Name        string `json:"name"`
	Seed        string `json:"seed"`
	Profile     string `json:"profile"`
	PeerID      string `json:"peer_id"`
	AppKey      string `json:"app_key"`
	KNet        string `json:"k_net"`
	Day         uint32 `json:"day"`
	Factor      string `json:"factor"`
	BlindKey    string `json:"blind_key"`
	BlindScalar string `json:"blind_scalar"`
	BlindPrefix string `json:"blind_prefix"`
	Message     string `json:"message"`
	Signature   string `json:"signature"`
}

type dbFactor struct {
	Name        string `json:"name"`
	Seed        string `json:"seed"`
	Raw         string `json:"raw"`
	Factor      string `json:"factor"`
	FactorModL  string `json:"factor_mod_l"`
	BlindKey    string `json:"blind_key"`
	BlindScalar string `json:"blind_scalar"`
	Message     string `json:"message"`
	Signature   string `json:"signature"`
}

type dbKey struct {
	Name string `json:"name"`
	Key  string `json:"key"`
}

type dbBadSig struct {
	Name      string `json:"name"`
	BlindKey  string `json:"blind_key"`
	Message   string `json:"message"`
	Signature string `json:"signature"`
}

type dhtBlindFile struct {
	Comment       []string   `json:"comment"`
	Valid         []dbValid  `json:"valid"`
	Factors       []dbFactor `json:"factors"`
	RejectedKeys  []dbKey    `json:"rejected_keys"`
	BadSignatures []dbBadSig `json:"bad_signatures"`
}

// leBytes is a number as 32 bytes little endian.
func leBytes(n *big.Int) []byte {
	b := n.FillBytes(make([]byte, 32))
	slices.Reverse(b)
	return b
}

// groupOrder is L, the order of the base group of edwards25519.
func groupOrder() *big.Int {
	l, _ := new(big.Int).SetString("27742317777372353535851937790883648493", 10)
	return l.Add(l, new(big.Int).Lsh(big.NewInt(1), 252))
}

func dhtBlindVectors() dhtBlindFile {
	f := dhtBlindFile{Comment: []string{
		"Alligator v2, SPEC section 2 (own DHT, blinded key). Generated with go/cmd/vectors.",
		"All bytes as hex, scalars little endian. L is the order of the base group, B its generator, A the Ed25519 key in peer_id.",
		"valid: factor = clamp(BLAKE2s-256(key = k_net, \"dht blind\" ‖ peer_id ‖ uint32be(day))); blind_key = [factor]A = [blind_scalar]B; blind_scalar = factor·a mod L; blind_prefix = BLAKE2s-256(key = SHA-512(seed)[32..64], \"alligator/2 blind prefix\" ‖ blind_key).",
		"signature: RFC 8032 with blind_scalar and blind_prefix over message; it MUST pass the ordinary strict check of SPEC section 1 under blind_key and fail under A.",
		"factors: the same with a given blinding factor: factor = clamp(raw), factor_mod_l its value modulo L (extremes of the reduction).",
		"rejected_keys MUST NOT be blinded; bad_signatures MUST fail the strict check; name is only a hint.",
	}}
	hx := hex.EncodeToString
	seq := make([]byte, 32)
	for i := range seq {
		seq[i] = byte(i)
	}
	s3 := blake2s.Sum256([]byte("alligator/2 testvektor"))
	msgs := [][]byte{{}, []byte("alligator/2 dht entry"), bytes.Repeat([]byte{0xa5}, 1000)}
	var keys []alligator.BlindedKey
	add := func(name string, seed []byte, p alligator.Profile, appKey string, day uint32, msg []byte) {
		id := mustID(seed, p)
		profile := "pq"
		if p == alligator.ProfileClassic {
			profile = "classic"
		}
		kNet := alligator.NetKey(appKey)
		factor := alligator.DHTBlindFactor(kNet, id.PeerID, day)
		k, err := alligator.NewBlindedKey(seed, factor)
		must(err)
		pub, err := alligator.BlindPublicKey(alligator.PeerIDEd25519(id.PeerID), factor)
		must(err)
		sig, err := alligator.SignBlinded(k, msg)
		must(err)
		if !bytes.Equal(pub, k.PublicKey[:]) || !alligator.VerifyEd25519(sig, msg, pub) || alligator.VerifyEd25519(sig, msg, alligator.PeerIDEd25519(id.PeerID)) {
			panic("blinding: " + name)
		}
		keys = append(keys, k)
		f.Valid = append(f.Valid, dbValid{name, hx(seed), profile, hx([]byte(id.PeerID)), appKey, hx(kNet), day,
			hx(factor), hx(pub), hx(k.Scalar[:]), hx(k.Prefix[:]), hx(msg), hx(sig)})
	}
	pq, classic := alligator.ProfilePQ, alligator.ProfileClassic
	add("pq", seq, pq, "vectors", 20445, msgs[1])
	add("pq, next day", seq, pq, "vectors", 20446, msgs[1])
	add("pq, other network", seq, pq, "other", 20445, msgs[1])
	add("classic, same seed", seq, classic, "vectors", 20445, msgs[1])
	add("classic, day 0, empty message", make([]byte, 32), classic, "vectors", 0, msgs[0])
	add("pq, last day, long message", bytes.Repeat([]byte{0xff}, 32), pq, "vectors", 1<<32-1, msgs[2])
	add("pq, long message", s3[:], pq, "v", 1, msgs[2])

	l := groupOrder()
	near := func(times, plus int64) []byte {
		n := new(big.Int).Mul(l, big.NewInt(times))
		return leBytes(n.Add(n, big.NewInt(plus)))
	}
	for _, c := range []struct {
		name string
		raw  []byte
	}{
		{"smallest factor, 2^254", make([]byte, 32)},
		{"largest factor, 2^255 - 8", bytes.Repeat([]byte{0xff}, 32)},
		{"5L + 7: 7 modulo L", near(5, 7)},
		{"7L - 3: L - 3 modulo L", near(7, -3)},
		{"only bits that clamping clears", unhex("0700000000000000000000000000000000000000000000000000000000000080")},
	} {
		k, err := alligator.NewBlindedKey(s3[:], c.raw)
		must(err)
		pub, err := alligator.BlindPublicKey(mustID(s3[:], classic).Ed25519[32:], c.raw)
		must(err)
		if !bytes.Equal(pub, k.PublicKey[:]) {
			panic("factor: " + c.name)
		}
		clamped := bytes.Clone(c.raw)
		clamped[0] &= 248
		clamped[31] = clamped[31]&127 | 64
		m, err := edwards25519.NewScalar().SetBytesWithClamping(c.raw)
		must(err)
		// cross-check of a' = h·a mod L with big numbers
		d := sha512.Sum512(s3[:])
		d[0] &= 248
		d[31] = d[31]&127 | 64
		be := func(b []byte) *big.Int { x := bytes.Clone(b); slices.Reverse(x); return new(big.Int).SetBytes(x) }
		prod := new(big.Int).Mul(be(clamped), be(d[:32]))
		if !bytes.Equal(leBytes(prod.Mod(prod, l)), k.Scalar[:]) || !bytes.Equal(leBytes(new(big.Int).Mod(be(clamped), l)), m.Bytes()) {
			panic("factor modulo L: " + c.name)
		}
		sig, err := alligator.SignBlinded(k, msgs[1])
		must(err)
		if !alligator.VerifyEd25519(sig, msgs[1], pub) {
			panic("factor signature: " + c.name)
		}
		f.Factors = append(f.Factors, dbFactor{c.name, hx(s3[:]), hx(c.raw), hx(clamped), hx(m.Bytes()), hx(pub), hx(k.Scalar[:]), hx(msgs[1]), hx(sig)})
	}

	point := func(s string) *edwards25519.Point {
		p, err := new(edwards25519.Point).SetBytes(unhex(s))
		must(err)
		return p
	}
	t2 := point("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
	t4 := point("0000000000000000000000000000000000000000000000000000000000000000")
	t8 := point("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a")
	own := point(hx(mustID(seq, classic).Ed25519[32:]))
	plus := func(p, t *edwards25519.Point) string { return hx(new(edwards25519.Point).Add(p, t).Bytes()) }
	f.RejectedKeys = []dbKey{
		{"A plus a point of order 2", plus(own, t2)},
		{"A plus a point of order 4", plus(own, t4)},
		{"A plus a point of order 8", plus(own, t8)},
		{"small order: neutral element", "0100000000000000000000000000000000000000000000000000000000000000"},
		{"small order: order 8", hx(t8.Bytes())},
		{"non-canonical (y = p + 1)", "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"},
		{"not a curve point", "0200000000000000000000000000000000000000000000000000000000000000"},
		{"31 bytes", hx(own.Bytes()[:31])},
		{"empty", ""},
	}
	for _, k := range f.RejectedKeys {
		if _, err := alligator.BlindPublicKey(unhex(k.Key), make([]byte, 32)); err == nil {
			panic("blinded: " + k.Name)
		}
	}

	v0, k0 := f.Valid[0], keys[0]
	sig := unhex(v0.Signature)
	flip := func(b []byte, i int) []byte { c := bytes.Clone(b); c[i] ^= 1; return c }
	// s + L: the same value modulo L, but not canonical
	sBig := new(big.Int).SetBytes(func() []byte { b := bytes.Clone(sig[32:]); slices.Reverse(b); return b }())
	sPlusL := append(bytes.Clone(sig[:32]), leBytes(sBig.Add(sBig, l))...)
	// R or the key with a torsion component: passes a check with cofactor, not the one of SPEC 1
	a, err := edwards25519.NewScalar().SetCanonicalBytes(k0.Scalar[:])
	must(err)
	signWith := func(torsionR, key *edwards25519.Point) []byte {
		h := sha512.Sum512(append(bytes.Clone(k0.Prefix[:]), msgs[1]...))
		r, err := edwards25519.NewScalar().SetUniformBytes(h[:])
		must(err)
		p := new(edwards25519.Point).ScalarBaseMult(r)
		R := p.Add(p, torsionR).Bytes()
		c := sha512.Sum512(slices.Concat(R, key.Bytes(), msgs[1]))
		k, err := edwards25519.NewScalar().SetUniformBytes(c[:])
		must(err)
		return append(R, k.MultiplyAdd(k, a, r).Bytes()...)
	}
	zero := edwards25519.NewIdentityPoint()
	blind := point(v0.BlindKey)
	twisted := new(edwards25519.Point).Add(blind, t8)
	f.BadSignatures = []dbBadSig{
		{"key of the next day", f.Valid[1].BlindKey, v0.Message, v0.Signature},
		{"key of another network", f.Valid[2].BlindKey, v0.Message, v0.Signature},
		{"key of the other profile", f.Valid[3].BlindKey, v0.Message, v0.Signature},
		{"the key of the peer itself", hx(own.Bytes()), v0.Message, v0.Signature},
		{"other message", v0.BlindKey, hx(append(bytes.Clone(msgs[1]), 0)), v0.Signature},
		{"R changed", v0.BlindKey, v0.Message, hx(flip(sig, 0))},
		{"s changed", v0.BlindKey, v0.Message, hx(flip(sig, 32))},
		{"s + L", v0.BlindKey, v0.Message, hx(sPlusL)},
		{"R with a torsion component", v0.BlindKey, v0.Message, hx(signWith(t8, blind))},
		{"key with a torsion component", hx(twisted.Bytes()), v0.Message, hx(signWith(zero, twisted))},
		{"63 bytes", v0.BlindKey, v0.Message, hx(sig[:63])},
		{"empty", v0.BlindKey, v0.Message, ""},
	}
	if !bytes.Equal(signWith(zero, blind), sig) {
		panic("signWith differs from SignBlinded")
	}
	for _, b := range f.BadSignatures {
		if alligator.VerifyEd25519(unhex(b.Signature), unhex(b.Message), unhex(b.BlindKey)) {
			panic("accepted: " + b.Name)
		}
	}
	return f
}
