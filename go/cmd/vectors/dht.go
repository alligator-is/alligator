package main

import (
	"bytes"
	"encoding/hex"
	"fmt"
	"math"
	"slices"

	"golang.org/x/crypto/chacha20poly1305"

	alligator "alligator.is/go"
)

type dhtDerived struct {
	Name      string `json:"name"`
	PeerID    string `json:"peer_id"`
	AppKey    string `json:"app_key"`
	Day       uint32 `json:"day"`
	KNet      string `json:"k_net"`
	PacketKey string `json:"packet_key"`
	NodeID    string `json:"node_id"`
	BlindKey  string `json:"blind_key"`
	Target    string `json:"target"`
	RecordKey string `json:"record_key"`
}

type dhtEntryVec struct {
	Name    string   `json:"name"`
	Seed    string   `json:"seed"`
	Profile string   `json:"profile"`
	PeerID  string   `json:"peer_id"`
	AppKey  string   `json:"app_key"`
	Addrs   []string `json:"addrs"`
	TTL     uint64   `json:"ttl"`
	Now     uint64   `json:"now"`
	Day     uint32   `json:"day"`
	Nonce   string   `json:"nonce"`
	Kept    int      `json:"kept"`
	Exp     uint64   `json:"exp"`
	Record  string   `json:"record"`
	Hex     string   `json:"hex"`
}

type dhtOpenVec struct {
	Name     string `json:"name"`
	Hex      string `json:"hex"`
	AppKey   string `json:"app_key"`
	PeerID   string `json:"peer_id"`
	Day      uint32 `json:"day"`
	Now      uint64 `json:"now"`
	Verifies bool   `json:"verifies"`
	Result   string `json:"result"`
}

type dhtBadVec struct {
	Name string `json:"name"`
	Hex  string `json:"hex"`
}

type dhtMessageVec struct {
	Name    string         `json:"name"`
	Request map[string]any `json:"request,omitempty"`
	Answer  map[string]any `json:"answer,omitempty"`
	Seed    string         `json:"seed,omitempty"` // of the answering server
	To      string         `json:"to,omitempty"`   // the request it answers
	Hex     string         `json:"hex"`
	Nonce   string         `json:"nonce"`
	Packet  string         `json:"packet"`
}

type dhtBadSig struct {
	Name string `json:"name"`
	To   string `json:"to"`
	Hex  string `json:"hex"`
}

type dhtFile struct {
	Comment       []string        `json:"comment"`
	Derived       []dhtDerived    `json:"derived"`
	Entries       []dhtEntryVec   `json:"entries"`
	Opened        []dhtOpenVec    `json:"opened"`
	BadEntries    []dhtBadVec     `json:"bad_entries"`
	AppKey        string          `json:"app_key"`
	PacketKey     string          `json:"packet_key"`
	Messages      []dhtMessageVec `json:"messages"`
	BadSignatures []dhtBadSig     `json:"bad_signatures"`
	BadMessages   []dhtBadVec     `json:"bad_messages"`
	BadPackets    []dhtBadVec     `json:"bad_packets"`
}

const (
	dhtAppKey = "my-network"
	dhtDay    = uint32(20810)
	dhtNoon   = uint64(dhtDay)*86_400_000 + 43_200_000
	dhtHour   = uint64(3_600_000)
)

func dhtNonce(b byte) []byte { return bytes.Repeat([]byte{b}, 12) }

func dhtIdentity(b byte, profile alligator.Profile) alligator.Identity {
	id, err := alligator.NewIdentity(bytes.Repeat([]byte{b}, 32), profile)
	must(err)
	return id
}

// dhtChanged decodes a message or an entry, applies f to its parts and encodes it again.
func dhtChanged(b []byte, f func(a []any) any) []byte {
	v, err := alligator.DecodeValue(b)
	must(err)
	out, err := alligator.EncodeValue(f(v.([]any)))
	must(err)
	return out
}

func dhtSet(i int, x any) func([]any) any {
	return func(a []any) any { a[i] = x; return a }
}

func dhtAddrs(texts ...string) [][]byte {
	out := make([][]byte, len(texts))
	for i, t := range texts {
		b, err := alligator.ParseMultiaddr(t)
		must(err)
		out[i] = b
	}
	return out
}

func dhtDerivedVectors(pq, classic alligator.Identity) []dhtDerived {
	var out []dhtDerived
	for _, x := range []struct {
		name, app string
		id        alligator.Identity
		day       uint32
	}{
		{"profile pq", dhtAppKey, pq, dhtDay},
		{"profile classic", dhtAppKey, classic, dhtDay},
		{"next day", dhtAppKey, pq, dhtDay + 1},
		{"other network", "other-network", pq, dhtDay},
		{"appKey with umlauts", "Grüße", classic, 0},
		{"largest day", dhtAppKey, classic, 1<<32 - 1},
	} {
		kNet := alligator.NetKey(x.app)
		key, err := alligator.DHTBlindKey(kNet, x.id.PeerID, x.day)
		must(err)
		out = append(out, dhtDerived{x.name, hex.EncodeToString([]byte(x.id.PeerID)), x.app, x.day, hex.EncodeToString(kNet),
			hex.EncodeToString(alligator.DHTPacketKey(kNet)), hex.EncodeToString(alligator.DHTNodeID(kNet, x.id.PeerID)),
			hex.EncodeToString(key), hex.EncodeToString(alligator.DHTTarget(key)), hex.EncodeToString(alligator.DHTRecordKey(kNet, x.id.PeerID, x.day))})
	}
	return out
}

func dhtEntryVectors(pq, classic alligator.Identity) []dhtEntryVec {
	relay := alligator.PeerIDText(dhtIdentity(9, alligator.ProfilePQ).PeerID)
	relayed := "/ip4/198.51.100.%d/tcp/4100/alg-relay/" + relay
	var many []string
	for i := range 16 {
		many = append(many, fmt.Sprintf(relayed, i+1))
	}
	kNet := alligator.NetKey(dhtAppKey)
	dayEnd := (uint64(dhtDay) + 1) * 86_400_000
	var out []dhtEntryVec
	for i, x := range []struct {
		name  string
		id    alligator.Identity
		addrs []string
		ttl   uint64
		now   uint64
		day   uint32
		kept  int
	}{
		{"one address, profile pq", pq, []string{"/ip4/203.0.113.7/tcp/4100"}, 7200, dhtNoon, dhtDay, 1},
		{"profile classic", classic, []string{"/ip4/203.0.113.7/tcp/4100", "/dns/node.example.org/tcp/443/tls/ws"}, 7200, dhtNoon, dhtDay, 2},
		{"no address", pq, []string{}, 60, dhtNoon, dhtDay, 0},
		{"exp is limited to an hour after the day", pq, []string{"/ip6/2001:db8::7/tcp/4100"}, 7 * 24 * 3600, dhtNoon, dhtDay, 1},
		{"for the next day", pq, []string{"/ip4/203.0.113.7/tcp/4100"}, 7200, dayEnd - dhtHour, dhtDay + 1, 1},
		{"for yesterday in the first hour", pq, []string{"/ip4/203.0.113.7/tcp/4100"}, 7200, dayEnd + dhtHour/2, dhtDay, 1},
		{"addresses that do not fit are left out", pq, many, 7200, dhtNoon, dhtDay, 7},
	} {
		nonce := dhtNonce(byte(0x10 + i))
		e, err := alligator.CreateDHTEntry(x.id, kNet, dhtAddrs(x.addrs...), x.ttl, x.now, x.day, nonce)
		must(err)
		b, err := alligator.EncodeDHTEntry(e)
		must(err)
		rec, result := alligator.OpenDHTEntry(e, kNet, x.id.PeerID, x.day, x.now)
		r, err := alligator.ParseAddressRecord(rec)
		must(err)
		if result != "" || len(r.Addrs) != x.kept {
			panic(fmt.Sprintf("%s: %q, %d addresses", x.name, result, len(r.Addrs)))
		}
		profile := "pq"
		if x.id.Profile == alligator.ProfileClassic {
			profile = "classic"
		}
		out = append(out, dhtEntryVec{x.name, hex.EncodeToString(x.id.Seed[:]), profile, hex.EncodeToString([]byte(x.id.PeerID)), dhtAppKey,
			x.addrs, x.ttl, x.now, x.day, hex.EncodeToString(nonce), x.kept, e.Exp, hex.EncodeToString(rec), hex.EncodeToString(b)})
	}
	return out
}

func dhtOpenVectors(pq, classic alligator.Identity) []dhtOpenVec {
	kNet := alligator.NetKey(dhtAppKey)
	addrs := dhtAddrs("/ip4/203.0.113.7/tcp/4100")
	record := func(id alligator.Identity, ttl, now uint64, ek bool) []byte {
		b, err := alligator.CreateAddressRecord(id, addrs, ttl, now, ek)
		must(err)
		return b
	}
	seal := func(day uint32, seq, exp uint64, rec []byte) alligator.DHTEntry {
		e, err := alligator.SealDHTEntry(pq.Seed[:], kNet, pq.PeerID, day, seq, exp, rec, dhtNonce(0x20))
		must(err)
		return e
	}
	// sign again with the blinded key of the peer after a change
	resign := func(e alligator.DHTEntry) alligator.DHTEntry {
		k, err := alligator.NewBlindedKey(pq.Seed[:], alligator.DHTBlindFactor(kNet, pq.PeerID, dhtDay))
		must(err)
		body, err := alligator.EncodeValue([]any{e.BlindKey, e.Seq, e.Exp, e.CT})
		must(err)
		e.Sig, err = alligator.SignBlinded(k, append([]byte("alligator/2 dht entry"), body...))
		must(err)
		return e
	}
	// seal any plaintext of the right length
	raw := func(plain []byte) alligator.DHTEntry {
		e := seal(dhtDay, dhtNoon, dhtNoon+dhtHour, nil)
		aead, err := chacha20poly1305.New(alligator.DHTRecordKey(kNet, pq.PeerID, dhtDay))
		must(err)
		e.CT = aead.Seal(dhtNonce(0x21), dhtNonce(0x21), plain, nil)
		return resign(e)
	}
	good := record(pq, 7200, dhtNoon, false)
	ok := seal(dhtDay, dhtNoon, dhtNoon+dhtHour, good)
	dayEnd := (uint64(dhtDay) + 1) * 86_400_000
	flip := func(b []byte, i int) []byte { b = bytes.Clone(b); b[i] ^= 1; return b }
	otherKey, err := alligator.DHTBlindKey(kNet, classic.PeerID, dhtDay)
	must(err)
	bad := slices.Clone(good)
	bad[len(bad)-1] ^= 1
	pad := make([]byte, 2+alligator.DHTMaxRecordLen)
	padded := func(n int, rec []byte, last byte) []byte {
		p := bytes.Clone(pad)
		p[0], p[1] = byte(n>>8), byte(n)
		copy(p[2:], rec)
		p[len(p)-1] = last
		return p
	}
	week := uint64(7 * 24 * 3600)
	wrongKey := ok
	wrongKey.BlindKey = otherKey
	wrongSig := ok
	wrongSig.Sig = flip(ok.Sig, 0)
	wrongCT := ok
	wrongCT.CT = flip(ok.CT, 40)
	later := ok
	later.Exp += 1000
	newer := ok
	newer.Seq++
	brokenCT := ok
	brokenCT.CT = flip(ok.CT, 40)
	plain, err := alligator.EncodeValue([]any{ok.BlindKey, ok.Seq, ok.Exp, ok.CT})
	must(err)
	unlabelled := ok
	k, err := alligator.NewBlindedKey(pq.Seed[:], alligator.DHTBlindFactor(kNet, pq.PeerID, dhtDay))
	must(err)
	unlabelled.Sig, err = alligator.SignBlinded(k, plain)
	must(err)

	var out []dhtOpenVec
	for _, x := range []struct {
		name string
		e    alligator.DHTEntry
		app  string
		peer alligator.PeerID
		day  uint32
		now  uint64
		want string
	}{
		{"valid", ok, dhtAppKey, pq.PeerID, dhtDay, dhtNoon, ""},
		{"valid up to and including exp", ok, dhtAppKey, pq.PeerID, dhtDay, ok.Exp, ""},
		{"expired one ms after exp", ok, dhtAppKey, pq.PeerID, dhtDay, ok.Exp + 1, "expired"},
		{"seq exactly 5 min ahead", ok, dhtAppKey, pq.PeerID, dhtDay, dhtNoon - 300_000, ""},
		{"seq more than 5 min ahead", ok, dhtAppKey, pq.PeerID, dhtDay, dhtNoon - 300_001, "future"},
		{"entry of today, searched for tomorrow", ok, dhtAppKey, pq.PeerID, dhtDay + 1, dhtNoon, "key"},
		{"entry of another peer", ok, dhtAppKey, classic.PeerID, dhtDay, dhtNoon, "key"},
		{"other appKey", ok, "other-network", pq.PeerID, dhtDay, dhtNoon, "key"},
		{"blind-key replaced", wrongKey, dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "key"},
		{"blind-key replaced, searched for its peer", wrongKey, dhtAppKey, classic.PeerID, dhtDay, dhtNoon, "signature"},
		{"signature changed", wrongSig, dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "signature"},
		{"signature without the label", unlabelled, dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "signature"},
		{"ct changed", wrongCT, dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "signature"},
		{"exp changed", later, dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "signature"},
		{"seq changed", newer, dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "signature"},
		{"ct changed, signed again", resign(brokenCT), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "decrypt"},
		{"padding not zero", raw(padded(len(good), good, 1)), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "decrypt"},
		{"length larger than the plaintext", raw(padded(alligator.DHTMaxRecordLen+1, good, 0)), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "decrypt"},
		{"no record", raw(pad), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "record"},
		{"record with a broken signature", raw(padded(len(bad), bad, 0)), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "record"},
		{"record of another peer", seal(dhtDay, dhtNoon, dhtNoon+dhtHour, record(classic, 7200, dhtNoon, false)), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "record"},
		{"seq smaller than in the record", seal(dhtDay, dhtNoon-1, dhtNoon+dhtHour, good), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "seq"},
		{"seq greater than in the record", seal(dhtDay, dhtNoon+1, dhtNoon+dhtHour, good), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "seq"},
		{"exp exactly the end of the record", seal(dhtDay, dhtNoon, dhtNoon+2*dhtHour, good), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, ""},
		{"exp after the end of the record", seal(dhtDay, dhtNoon, dhtNoon+2*dhtHour+1, good), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "exp"},
		{"exp exactly an hour after the day", seal(dhtDay, dhtNoon, dayEnd+dhtHour, record(pq, week, dhtNoon, false)), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, ""},
		{"exp more than an hour after the day", seal(dhtDay, dhtNoon, dayEnd+dhtHour+1, record(pq, week, dhtNoon, false)), dhtAppKey, pq.PeerID, dhtDay, dhtNoon, "exp"},
	} {
		b, err := alligator.EncodeDHTEntry(x.e)
		must(err)
		if _, got := alligator.OpenDHTEntry(x.e, alligator.NetKey(x.app), x.peer, x.day, x.now); got != x.want {
			panic(fmt.Sprintf("%s: %q, expected %q", x.name, got, x.want))
		}
		out = append(out, dhtOpenVec{x.name, hex.EncodeToString(b), x.app, hex.EncodeToString([]byte(x.peer)), x.day, x.now, alligator.VerifyDHTEntry(x.e), x.want})
	}
	return out
}

func dhtBadEntries(good []byte) []dhtBadVec {
	at := func(i int) []byte {
		v, err := alligator.DecodeValue(good)
		must(err)
		return v.([]any)[i].([]byte)
	}
	key, ct, sig := at(0), at(3), at(4)
	var out []dhtBadVec
	for _, x := range []struct {
		name string
		b    []byte
	}{
		{"empty", []byte{}},
		{"null", []byte{0xf6}},
		{"byte after the entry", append(bytes.Clone(good), 0)},
		{"last byte missing", good[:len(good)-1]},
		{"four parts", dhtChanged(good, func(a []any) any { return a[:4] })},
		{"six parts", dhtChanged(good, func(a []any) any { return append(a, uint64(0)) })},
		{"blind-key of 31 bytes", dhtChanged(good, dhtSet(0, key[:31]))},
		{"blind-key of 33 bytes", dhtChanged(good, dhtSet(0, append(bytes.Clone(key), 0)))},
		{"blind-key as text", dhtChanged(good, dhtSet(0, hex.EncodeToString(key)[:32]))},
		{"seq negative", dhtChanged(good, dhtSet(1, int64(-1)))},
		{"seq larger than 2^53 - 1", dhtChanged(good, dhtSet(1, uint64(1)<<53))},
		{"seq as float", dhtChanged(good, dhtSet(1, 1.5))},
		{"seq as float -0.0", dhtChanged(good, dhtSet(1, math.Copysign(0, -1)))},
		{"exp larger than 2^53 - 1", dhtChanged(good, dhtSet(2, uint64(1)<<53))},
		{"exp null", dhtChanged(good, dhtSet(2, nil))},
		{"ct one byte too short", dhtChanged(good, dhtSet(3, ct[:len(ct)-1]))},
		{"ct one byte too long (record larger than 768)", dhtChanged(good, dhtSet(3, append(bytes.Clone(ct), 0)))},
		{"signature of 63 bytes", dhtChanged(good, dhtSet(4, sig[:63]))},
		{"signature of 65 bytes", dhtChanged(good, dhtSet(4, append(bytes.Clone(sig), 0)))},
		{"array of indefinite length", append(append([]byte{0x9f}, good[1:]...), 0xff)},
		{"length of the blind-key not in shortest form", append([]byte{0x85, 0x59, 0x00, 0x20}, good[3:]...)},
	} {
		if _, err := alligator.DecodeDHTEntry(x.b); err == nil {
			panic("accepted: " + x.name)
		}
		out = append(out, dhtBadVec{x.name, hex.EncodeToString(x.b)})
	}
	return out
}
