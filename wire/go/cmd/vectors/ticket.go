package main

import (
	"encoding/base32"
	"fmt"
	"strings"

	wire "alligator-wire"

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
		"Alligator Wire v2, SPEC Abschnitt 2 (Ticket). Erzeugt mit go/cmd/vectors.",
		"valid: aus peer_id (aus seed und profile), addrs (Multiaddr-Text) und static_ek entsteht genau text; ParseTicket(text) gibt dieselben Felder.",
		"aliases: text MUSS angenommen werden und dasselbe Ticket ergeben wie is (Groß- und Kleinschreibung, Leerraum außen).",
		"invalid MÜSSEN abgelehnt werden; name ist nur ein Hinweis.",
	}}
	b32 := base32.StdEncoding.WithPadding(base32.NoPadding)
	txt := func(raw []byte) string { return "alg1" + strings.ToLower(b32.EncodeToString(raw)) }
	enc := func(v any) []byte {
		b, err := wire.EncodeValue(v)
		must(err)
		return b
	}
	ma := func(ts ...string) [][]byte {
		out := [][]byte{}
		for _, t := range ts {
			b, err := wire.ParseMultiaddr(t)
			must(err)
			out = append(out, b)
		}
		return out
	}
	s1, s9 := seedBytes(1), seedBytes(9)
	c1 := mustID(s1, wire.ProfileClassic)
	q1 := mustID(s1, wire.ProfilePQ)
	q9 := mustID(s9, wire.ProfilePQ)
	c9 := mustID(s9, wire.ProfileClassic)
	ekQ1 := q1.MLKEM.EncapsulationKey().Bytes()
	ekQ9 := q9.MLKEM.EncapsulationKey().Bytes()
	sixteen := []string{}
	for i := range 16 {
		sixteen = append(sixteen, fmt.Sprintf("/ip6/2001:db8::%x/tcp/%d", i+1, 4100+i))
	}
	add := func(name string, id wire.Identity, seed []byte, profile string, addrs []string, ek bool) string {
		t := wire.Ticket{PeerID: id.PeerID, Addrs: ma(addrs...)}
		if ek {
			t.StaticEK = id.MLKEM.EncapsulationKey().Bytes()
		}
		s, err := wire.TicketText(t)
		must(err)
		f.Valid = append(f.Valid, tkValid{name, h(seed), profile, addrs, ek, h([]byte(id.PeerID)), s})
		return s
	}
	a := add("classic, zwei Adressen", c1, s1, "classic", []string{"/ip4/203.0.113.7/tcp/4100", "/dns/knoten.example.org/tcp/443"}, false)
	add("classic, nur Peer-ID", c1, s1, "classic", []string{}, false)
	add("classic, 16 Adressen", c1, s1, "classic", sixteen, false)
	add("classic, Relay-Adresse", c1, s1, "classic", []string{"/ip4/192.0.2.1/tcp/4100/alg-relay/" + wire.PeerIDText(c9.PeerID)}, false)
	add("classic, lokale Adresse", c1, s1, "classic", []string{`/unix/\\.\pipe\alligator-1`}, false)
	add("pq mit static-ek", q1, s1, "pq", []string{"/ip6/2001:db8::7/tcp/4100"}, true)
	add("pq ohne static-ek", q1, s1, "pq", []string{"/ip6/2001:db8::7/tcp/4100"}, false)

	f.Aliases = []tkAlias{
		{"Großbuchstaben (für QR im Alphanumerik-Modus)", strings.ToUpper(a), a},
		{"gemischt", "ALG1" + a[4:], a},
		{"Leerraum außen", "  " + a + "\r\n", a},
	}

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
		b, err := wire.ParseMultiaddr(fmt.Sprintf("/dns/%s%02d.example/tcp/4100", strings.Repeat("a", 58), i))
		must(err)
		longDNS = append(longDNS, b)
	}
	// Schlüssel mit Torsionsanteil: B + T (T der Ordnung 8)
	T, err := new(edwards25519.Point).SetBytes(unhex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"))
	must(err)
	torsion := append([]byte{0xed, 0x01}, new(edwards25519.Point).Add(edwards25519.NewGeneratorPoint(), T).Bytes()...)
	gb := b32.EncodeToString(good)
	fill := []byte(strings.ToLower(gb))
	// letztes Zeichen trägt Füllbits, wenn die Länge kein Vielfaches von 5 ist
	if len(good)%5 == 0 {
		panic("Länge ohne Füllbits")
	}
	last := strings.IndexByte("abcdefghijklmnopqrstuvwxyz234567", fill[len(fill)-1])
	fill[len(fill)-1] = "abcdefghijklmnopqrstuvwxyz234567"[last|1]
	if "alg1"+string(fill) == txt(good) {
		fill[len(fill)-1] = "abcdefghijklmnopqrstuvwxyz234567"[last&^1]
	}
	if good[0] != 0x82 {
		panic("Ticket beginnt nicht mit 0x82")
	}
	nonCanon := append([]byte{0x98, 0x02}, good[1:]...) // Array-Länge mit 1 Byte statt im Kopf
	for _, x := range []tkInvalid{
		{"leer", ""},
		{"nur Präfix", "alg1"},
		{"Präfix eines Tokens", "alt1" + txt(good)[4:]},
		{"anderes Präfix", "alg2" + txt(good)[4:]},
		{"ohne Präfix", txt(good)[4:]},
		{"mit Padding", txt(good) + strings.Repeat("=", (8-len(gb)%8)%8)},
		{"Füllbits nicht null", "alg1" + string(fill)},
		{"Zeichen außerhalb base32 (1)", txt(good)[:10] + "1" + txt(good)[11:]},
		{"Zeilenumbruch innen", txt(good)[:20] + "\n" + txt(good)[20:]},
		{"Leerzeichen innen", txt(good)[:20] + " " + txt(good)[20:]},
		{"CBOR nicht kanonisch", txt(nonCanon)},
		{"Bytes nach dem CBOR", txt(append(append([]byte{}, good...), 0x00))},
		{"Map statt Array", txt(enc(map[any]any{uint64(0): pid}))},
		{"Array mit einem Element", txt(enc([]any{pid}))},
		{"Array mit vier Elementen", txt(enc([]any{pid, addrs, ekQ1, uint64(0)}))},
		{"Peer-ID als Text", txt(enc([]any{wire.PeerIDText(c1.PeerID), addrs}))},
		{"Peer-ID ungültig (Torsionsanteil)", txt(enc([]any{torsion, addrs}))},
		{"Peer-ID mit falschem Präfix", txt(enc([]any{append([]byte{0xed, 0x02}, pid[2:]...), addrs}))},
		{"Adressen keine Liste", txt(enc([]any{pid, addrs[0]}))},
		{"Adresse als Text", txt(enc([]any{pid, []any{"/ip4/203.0.113.7/tcp/4100"}}))},
		{"Adresse ungültig (ip4 abgeschnitten)", txt(enc([]any{pid, []any{[]byte{0x04, 1, 2, 3}}}))},
		{"17 Adressen", txt(enc([]any{pid, seventeen}))},
		{"größer als 1 KB", txt(enc([]any{pid, longDNS}))},
		{"static-ek im Profil classic", txt(enc([]any{pid, addrs, ekQ1}))},
		{"static-ek eines anderen Schlüssels", txt(enc([]any{[]byte(q1.PeerID), addrs, ekQ9}))},
		{"static-ek zu kurz", txt(enc([]any{[]byte(q1.PeerID), addrs, ekQ1[:1183]}))},
		{"static-ek als Text", txt(enc([]any{[]byte(q1.PeerID), addrs, "ek"}))},
	} {
		if _, err := wire.ParseTicket(x.Text); err == nil {
			panic("Ticket angenommen: " + x.Name)
		}
		f.Invalid = append(f.Invalid, x)
	}
	for _, x := range f.Aliases {
		t, err := wire.ParseTicket(x.Text)
		must(err)
		s, err := wire.TicketText(t)
		must(err)
		if s != x.Is {
			panic("Alias ergibt anderes Ticket: " + x.Name)
		}
	}
	return f
}
