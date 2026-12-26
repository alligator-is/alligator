package main

import (
	"encoding/base32"
	"fmt"
	"strings"

	alligator "alligator.is/go"

	"filippo.io/edwards25519"
)

type tkValid struct {
	Name     string   `json:"name"`
	Seed     string   `json:"seed"`
	Profile  string   `json:"profile"`
	Addrs    []string `json:"addrs"`
	StaticEK bool     `json:"static_ek"`
	PeerID   string   `json:"peer_id"`
	Text     string   `json:"text"`
}

type tkAlias struct {
	Name string `json:"name"`
	Text string `json:"text"`
	Is   string `json:"is"`
}

type tkInvalid struct {
	Name string `json:"name"`
	Text string `json:"text"`
}

type ticketFile struct {
	Comment []string    `json:"comment"`
	Valid   []tkValid   `json:"valid"`
	Aliases []tkAlias   `json:"aliases"`
	Invalid []tkInvalid `json:"invalid"`
}

func ticketVectors() ticketFile {
	f := ticketFile{Comment: []string{
		"Alligator v2, SPEC section 2 (ticket). Generated with go/cmd/vectors.",
		"valid: peer_id (from seed and profile), addrs (multiaddr text) and static_ek yield exactly text; ParseTicket(text) returns the same fields.",
		"aliases: text MUST be accepted and yield the same ticket as is (upper and lower case, outer whitespace).",
		"invalid MUST be rejected; name is only a hint.",
		textComment,
	}}
	b32 := base32.StdEncoding.WithPadding(base32.NoPadding)
	txt := func(raw []byte) string { return "alg1" + strings.ToLower(b32.EncodeToString(raw)) }
	enc := func(v any) []byte {
		b, err := alligator.EncodeValue(v)
		must(err)
		return b
	}
	ma := func(ts ...string) [][]byte {
		out := [][]byte{}
		for _, t := range ts {
			b, err := alligator.ParseMultiaddr(t)
			must(err)
			out = append(out, b)
		}
		return out
	}
	s1, s9 := seedBytes(1), seedBytes(9)
	c1 := mustID(s1, alligator.ProfileClassic)
	q1 := mustID(s1, alligator.ProfilePQ)
	q9 := mustID(s9, alligator.ProfilePQ)
	c9 := mustID(s9, alligator.ProfileClassic)
	ekQ1 := q1.MLKEM.EncapsulationKey().Bytes()
	ekQ9 := q9.MLKEM.EncapsulationKey().Bytes()
	sixteen := []string{}
	for i := range 16 {
		sixteen = append(sixteen, fmt.Sprintf("/ip6/2001:db8::%x/tcp/%d", i+1, 4100+i))
	}
	add := func(name string, id alligator.Identity, seed []byte, profile string, addrs []string, ek bool) string {
		t := alligator.Ticket{PeerID: id.PeerID, Addrs: ma(addrs...)}
		if ek {
			t.StaticEK = id.MLKEM.EncapsulationKey().Bytes()
		}
		s, err := alligator.TicketText(t)
		must(err)
		f.Valid = append(f.Valid, tkValid{name, h(seed), profile, addrs, ek, h([]byte(id.PeerID)), s})
		return s
	}
	a := add("classic, two addresses", c1, s1, "classic", []string{"/ip4/203.0.113.7/tcp/4100", "/dns/node.example.org/tcp/443"}, false)
	add("classic, peer ID only", c1, s1, "classic", []string{}, false)
	add("classic, 16 addresses", c1, s1, "classic", sixteen, false)
	add("classic, relay address", c1, s1, "classic", []string{"/ip4/192.0.2.1/tcp/4100/alg-relay/" + alligator.PeerIDText(c9.PeerID)}, false)
	add("classic, local address", c1, s1, "classic", []string{`/unix/\\.\pipe\alligator-1`}, false)
	add("pq with static-ek", q1, s1, "pq", []string{"/ip6/2001:db8::7/tcp/4100"}, true)
	add("pq without static-ek", q1, s1, "pq", []string{"/ip6/2001:db8::7/tcp/4100"}, false)

	f.Aliases = []tkAlias{
		{"upper case (for QR in alphanumeric mode)", strings.ToUpper(a), a},
		{"mixed", "ALG1" + a[4:], a},
		{"outer whitespace", "  " + a + "\r\n", a},
	}
	f.Aliases = append(f.Aliases, textAliases(a)...)

	pid := []byte(c1.PeerID)
	addrs := []any{}
	for _, b := range ma("/ip4/203.0.113.7/tcp/4100") {
		addrs = append(addrs, b)
	}
	good := enc([]any{pid, addrs})
	seventeen := []any{}
	for _, b := range ma(append(sixteen, "/ip4/1.2.3.4/tcp/1")...) {
		seventeen = append(seventeen, b)
	}
	longDNS := []any{}
	for i := range 16 {
		b, err := alligator.ParseMultiaddr(fmt.Sprintf("/dns/%s%02d.example/tcp/4100", strings.Repeat("a", 58), i))
		must(err)
		longDNS = append(longDNS, b)
	}
	// Key with torsion component: B + T (T of order 8)
	T, err := new(edwards25519.Point).SetBytes(unhex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"))
	must(err)
	torsion := append([]byte{0xed, 0x01}, new(edwards25519.Point).Add(edwards25519.NewGeneratorPoint(), T).Bytes()...)
	gb := b32.EncodeToString(good)
	fill := []byte(strings.ToLower(gb))
	// the last character carries padding bits if the length is not a multiple of 5
	if len(good)%5 == 0 {
		panic("length without padding bits")
	}
	last := strings.IndexByte("abcdefghijklmnopqrstuvwxyz234567", fill[len(fill)-1])
	fill[len(fill)-1] = "abcdefghijklmnopqrstuvwxyz234567"[last|1]
	if "alg1"+string(fill) == txt(good) {
		fill[len(fill)-1] = "abcdefghijklmnopqrstuvwxyz234567"[last&^1]
	}
	if good[0] != 0x82 {
		panic("ticket does not start with 0x82")
	}
	nonCanon := append([]byte{0x98, 0x02}, good[1:]...) // array length in 1 byte instead of in the head
	for _, x := range append([]tkInvalid{
		{"empty", ""},
		{"prefix only", "alg1"},
		{"prefix of a token", "alt1" + txt(good)[4:]},
		{"different prefix", "alg2" + txt(good)[4:]},
		{"without prefix", txt(good)[4:]},
		{"with padding", txt(good) + strings.Repeat("=", (8-len(gb)%8)%8)},
		{"padding bits not zero", "alg1" + string(fill)},
		{"character outside base32 (1)", txt(good)[:10] + "1" + txt(good)[11:]},
		{"line break inside", txt(good)[:20] + "\n" + txt(good)[20:]},
		{"space inside", txt(good)[:20] + " " + txt(good)[20:]},
		{"CBOR non-canonical", txt(nonCanon)},
		{"bytes after the CBOR", txt(append(append([]byte{}, good...), 0x00))},
		{"map instead of array", txt(enc(map[any]any{uint64(0): pid}))},
		{"array with one element", txt(enc([]any{pid}))},
		{"array with four elements", txt(enc([]any{pid, addrs, ekQ1, uint64(0)}))},
		{"peer ID as text", txt(enc([]any{alligator.PeerIDText(c1.PeerID), addrs}))},
		{"peer ID invalid (torsion component)", txt(enc([]any{torsion, addrs}))},
		{"peer ID with wrong prefix", txt(enc([]any{append([]byte{0xed, 0x02}, pid[2:]...), addrs}))},
		{"addresses not a list", txt(enc([]any{pid, addrs[0]}))},
		{"address as text", txt(enc([]any{pid, []any{"/ip4/203.0.113.7/tcp/4100"}}))},
		{"address invalid (ip4 truncated)", txt(enc([]any{pid, []any{[]byte{0x04, 1, 2, 3}}}))},
		{"start contact of the DHT as address", txt(enc([]any{pid, []any{dhtAddrs("/ip4/203.0.113.7/udp/4100")[0]}}))},
		{"17 addresses", txt(enc([]any{pid, seventeen}))},
		{"larger than 1 KB", txt(enc([]any{pid, longDNS}))},
		{"static-ek in profile classic", txt(enc([]any{pid, addrs, ekQ1}))},
		{"static-ek of a different key", txt(enc([]any{[]byte(q1.PeerID), addrs, ekQ9}))},
		{"static-ek too short", txt(enc([]any{[]byte(q1.PeerID), addrs, ekQ1[:1183]}))},
		{"static-ek as text", txt(enc([]any{[]byte(q1.PeerID), addrs, "ek"}))},
	}, textInvalid(a)...) {
		if _, err := alligator.ParseTicket(x.Text); err == nil {
			panic("ticket accepted: " + x.Name)
		}
		f.Invalid = append(f.Invalid, x)
	}
	for _, x := range f.Aliases {
		t, err := alligator.ParseTicket(x.Text)
		must(err)
		s, err := alligator.TicketText(t)
		must(err)
		if s != x.Is {
			panic("alias yields a different ticket: " + x.Name)
		}
	}
	return f
}
