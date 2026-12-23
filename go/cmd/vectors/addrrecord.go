package main

import (
	"crypto/ed25519"
	"crypto/sha512"
	"encoding/hex"
	"fmt"
	"math/big"
	"strings"

	alligator "alligator.is/go"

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
	Op     string `json:"op"`      // put or get
	Record string `json:"record"`  // put: the record; get: expected record, empty = none
	PeerID string `json:"peer_id"` // get only
	NowMs  uint64 `json:"now_ms"`
	Result string `json:"result"` // put only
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
		"Alligator v2, SPEC section 2 (address record). Generated with go/cmd/vectors.",
		"valid: seed (hex), profile, now_ms (= seq), addrs (multiaddr text), ttl and static_ek yield exactly record (Ed25519 is deterministic); ParseAddressRecord(record) returns the same fields.",
		"invalid MUST be rejected (without time); name is only a hint.",
		"parse_valid MUST be accepted: edge cases of the Ed25519 check (cofactorless per RFC 8032, like Go crypto/ed25519).",
		"store: steps against an empty store with capacity entries. put returns result (ok, known, old, expired, future, invalid); get returns the stored record or none (empty).",
	}}
	s1, s9 := seedBytes(1), seedBytes(9)
	c1 := mustID(s1, alligator.ProfileClassic)
	q1 := mustID(s1, alligator.ProfilePQ)
	c9 := mustID(s9, alligator.ProfileClassic)
	q9 := mustID(s9, alligator.ProfilePQ)

	ma := func(ts ...string) [][]byte {
		out := [][]byte{}
		for _, t := range ts {
			b, err := alligator.ParseMultiaddr(t)
			must(err)
			out = append(out, b)
		}
		return out
	}
	relay := alligator.PeerIDText(c9.PeerID)
	sixteen := []string{}
	for i := range 16 {
		sixteen = append(sixteen, fmt.Sprintf("/ip6/2001:db8::%x/tcp/%d", i+1, 4100+i))
	}
	add := func(name string, id alligator.Identity, seed []byte, profile string, addrs []string, ttl uint64, ek bool) []byte {
		rec, err := alligator.CreateAddressRecord(id, ma(addrs...), ttl, arNow, ek)
		must(err)
		f.Valid = append(f.Valid, arValid{name, h(seed), profile, arNow, addrs, ttl, ek, h([]byte(id.PeerID)), h(rec)})
		return rec
	}
	recA := add("classic, two addresses", c1, s1, "classic", []string{"/ip4/203.0.113.7/tcp/4100", "/dns/knoten.example.org/tcp/443"}, 3600, false)
	add("classic, no addresses", c1, s1, "classic", []string{}, 60, false)
	add("classic, 16 addresses", c1, s1, "classic", sixteen, 600, false)
	add("classic, relay address", c1, s1, "classic", []string{"/ip4/192.0.2.1/tcp/4100/alg-relay/" + relay}, alligator.MaxRecordTTL, false)
	add("pq with static-ek", q1, s1, "pq", []string{"/ip6/2001:db8::7/tcp/4100"}, 3600, true)
	add("pq without static-ek", q1, s1, "pq", []string{"/ip6/2001:db8::7/tcp/4100"}, 3600, false)

	// Invalid: built by hand, mostly with a valid signature, so that exactly one rule applies.
	enc := func(v any) []byte {
		b, err := alligator.EncodeValue(v)
		must(err)
		return b
	}
	hdr := []byte{0xa1, 0x01, 0x27}
	aad := []byte("alligator/2 addr")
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
	// s + L (same signature, non-canonical s)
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
		b, err := alligator.ParseMultiaddr(fmt.Sprintf("/dns/%s%02d.example/tcp/4100", strings.Repeat("a", 58), i))
		must(err)
		longDNS = append(longDNS, b)
	}
	seventeen := []any{}
	for _, b := range ma(append(sixteen, "/ip4/1.2.3.4/tcp/1")...) {
		seventeen = append(seventeen, b)
	}
	// seq as an 8-byte number (non-canonical)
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
		{"not CBOR", []byte{0xff}},
		{"empty", []byte{}},
		{"tag 18 (COSE_Sign1 tagged)", append([]byte{0xd2}, recA...)},
		{"three elements", enc([]any{hdr, map[any]any{}, good})},
		{"five elements", enc([]any{hdr, map[any]any{}, good, goodSig, []byte{}})},
		{"bytes after the record", append(append([]byte{}, recA...), 0x00)},
		{"protected with alg -7", func() []byte {
			p := []byte{0xa1, 0x01, 0x26}
			return cose(p, map[any]any{}, good, signWith(c1.Ed25519, p, aad, good))
		}()},
		{"protected as map instead of bstr", enc([]any{map[any]any{uint64(1): int64(-8)}, map[any]any{}, good, goodSig})},
		{"unprotected not empty", cose(hdr, map[any]any{uint64(4): []byte{1}}, good, goodSig)},
		{"payload not a bstr", enc([]any{hdr, map[any]any{}, []any{}, goodSig})},
		{"signature modified", cose(hdr, map[any]any{}, good, flip(goodSig, 5))},
		{"signature 63 bytes", cose(hdr, map[any]any{}, good, goodSig[:63])},
		{"signature with s + L", cose(hdr, map[any]any{}, good, bigS)},
		{"different key", cose(hdr, map[any]any{}, good, signWith(c9.Ed25519, hdr, aad, good))},
		{"external_aad of revocations", cose(hdr, map[any]any{}, good, signWith(c1.Ed25519, hdr, []byte("alligator/2 revoke"), good))},
		{"without external_aad", cose(hdr, map[any]any{}, good, signWith(c1.Ed25519, hdr, []byte{}, good))},
		{"payload with three elements", rec(enc([]any{[]byte(c1.PeerID), arNow, []any{}}))},
		{"payload with six elements", rec(pl([]byte{}, []byte{}))},
		{"payload not an array", rec(enc(uint64(1)))},
		{"payload non-canonical (seq with 8 bytes)", rec(nonCanon)},
		{"peer ID with wrong prefix", payloadWith(append([]byte{0xee, 0x01}, []byte(c1.PeerID)[2:]...), arNow, []any{}, uint64(3600))},
		{"peer ID too short", payloadWith([]byte(c1.PeerID)[:33], arNow, []any{}, uint64(3600))},
		{"seq as text", payloadWith([]byte(c1.PeerID), "1", []any{}, uint64(3600))},
		{"seq negative", payloadWith([]byte(c1.PeerID), int64(-1), []any{}, uint64(3600))},
		{"seq as float -0.0", payloadWith([]byte(c1.PeerID), negZero, []any{}, uint64(3600))},
		{"seq above 2^53 − 1", payloadWith([]byte(c1.PeerID), uint64(1<<53), []any{}, uint64(3600))},
		{"addresses not a list", payloadWith([]byte(c1.PeerID), arNow, []byte{}, uint64(3600))},
		{"17 addresses", payloadWith([]byte(c1.PeerID), arNow, seventeen, uint64(3600))},
		{"address not a bstr", payloadWith([]byte(c1.PeerID), arNow, []any{"/ip4/1.2.3.4/tcp/1"}, uint64(3600))},
		{"address invalid (ip4 truncated)", payloadWith([]byte(c1.PeerID), arNow, []any{[]byte{0x04, 1, 2, 3}}, uint64(3600))},
		{"start contact of the DHT as address", payloadWith([]byte(c1.PeerID), arNow, []any{dhtAddrs("/ip4/203.0.113.7/udp/4100")[0]}, uint64(3600))},
		{"ttl 0", payloadWith([]byte(c1.PeerID), arNow, []any{}, uint64(0))},
		{"ttl as float -0.0", payloadWith([]byte(c1.PeerID), arNow, []any{}, negZero)},
		{"ttl above 7 days", payloadWith([]byte(c1.PeerID), arNow, []any{}, uint64(alligator.MaxRecordTTL+1))},
		{"larger than 1 KB", payloadWith([]byte(c1.PeerID), arNow, longDNS, uint64(3600))},
		{"static-ek in profile classic", payloadWith([]byte(c1.PeerID), arNow, []any{}, uint64(3600), ekQ1)},
		{"static-ek of a different key", pqRec(enc([]any{[]byte(q1.PeerID), arNow, []any{}, uint64(3600), ekQ9}))},
		{"static-ek too short", pqRec(enc([]any{[]byte(q1.PeerID), arNow, []any{}, uint64(3600), ekQ1[:1183]}))},
	} {
		if _, err := alligator.ParseAddressRecord(x.rec); err == nil {
			panic("accepted: " + x.name)
		}
		f.Invalid = append(f.Invalid, arInvalid{x.name, h(x.rec)})
	}

	// R = identity element (small order): s = k·a, valid per RFC 8032 without cofactor.
	{
		h512 := sha512.Sum512(s1)
		a, err := edwards25519.NewScalar().SetBytesWithClamping(h512[:32])
		must(err)
		R := edwards25519.NewIdentityPoint().Bytes()
		kh := sha512.New()
		kh.Write(R)
		kh.Write(alligator.PeerIDEd25519(c1.PeerID))
		kh.Write(enc([]any{"Signature1", hdr, aad, good}))
		k, err := edwards25519.NewScalar().SetUniformBytes(kh.Sum(nil))
		must(err)
		sig := append(append([]byte{}, R...), edwards25519.NewScalar().Multiply(k, a).Bytes()...)
		r := cose(hdr, map[any]any{}, good, sig)
		if _, err := alligator.ParseAddressRecord(r); err != nil {
			panic("R = identity element rejected")
		}
		f.Parse = append(f.Parse, arInvalid{"signature with R = identity element (small order)", h(r)})
	}

	// Torsion component (T of order 8): valid when checked with cofactor, not without
	// (SPEC 1). A check with cofactor only would accept both.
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
				panic("not valid with cofactor")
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
			{"R with torsion component (valid only with cofactor)", cose(hdr, map[any]any{}, good, sign(rT, A, good))},
			{"peer ID with torsion component (valid only with cofactor)", cose(hdr, map[any]any{}, pT, sign(new(edwards25519.Point).ScalarBaseMult(r), aT, pT))},
		} {
			if _, err := alligator.ParseAddressRecord(x.rec); err == nil {
				panic("accepted: " + x.name)
			}
			f.Invalid = append(f.Invalid, arInvalid{x.name, h(x.rec)})
		}
	}

	// Store
	at := func(seq uint64, ttl uint64) string {
		r, err := alligator.CreateAddressRecord(c1, ma("/ip4/203.0.113.7/tcp/4100"), ttl, seq, false)
		must(err)
		return h(r)
	}
	other := func(seed byte, seq uint64, ttl uint64) (string, string) {
		id := mustID(seedBytes(seed), alligator.ProfileClassic)
		r, err := alligator.CreateAddressRecord(id, ma("/ip4/203.0.113.7/tcp/4100"), ttl, seq, false)
		must(err)
		return h(r), h([]byte(id.PeerID))
	}
	p1 := h([]byte(c1.PeerID))
	put := func(rec string, now uint64, result string) arStep { return arStep{"put", rec, "", now, result} }
	get := func(peer string, now uint64, rec string) arStep { return arStep{"get", rec, peer, now, ""} }
	r1, r2 := at(arNow, 3600), at(arNow+1000, 3600)
	f.Store = append(f.Store, arStoreCase{"highest seq wins", 10, []arStep{
		put(r1, arNow, "ok"),
		put(r1, arNow, "known"),
		get(p1, arNow, r1),
		put(r2, arNow+1000, "ok"),
		put(r1, arNow+1000, "old"),
		put(at(arNow+1000, 60), arNow+1000, "old"),
		get(p1, arNow+2000, r2),
		put(hex.EncodeToString([]byte{0xff}), arNow, "invalid"),
	}})
	f.Store = append(f.Store, arStoreCase{"time: future and expiry", 10, []arStep{
		put(at(arNow+alligator.MaxRecordFutureMs+1, 3600), arNow, "future"),
		put(at(arNow+alligator.MaxRecordFutureMs, 60), arNow, "ok"),
		get(p1, arNow+alligator.MaxRecordFutureMs+60_000, at(arNow+alligator.MaxRecordFutureMs, 60)),
		get(p1, arNow+alligator.MaxRecordFutureMs+60_001, ""),
		put(at(arNow, 60), arNow+60_000, "ok"),
		put(at(arNow+1, 60), arNow+60_002, "expired"),
	}})
	a, pa := other(2, arNow, 100)
	b, pb := other(3, arNow, 200)
	c, pc := other(4, arNow, 300)
	f.Store = append(f.Store, arStoreCase{"full: the earliest expiry is evicted", 2, []arStep{
		put(a, arNow, "ok"),
		put(b, arNow, "ok"),
		put(c, arNow, "ok"),
		get(pa, arNow, ""),
		get(pb, arNow, b),
		get(pc, arNow, c),
	}})
	return f
}

func mustID(seed []byte, p alligator.Profile) alligator.Identity {
	id, err := alligator.NewIdentity(seed, p)
	must(err)
	return id
}
