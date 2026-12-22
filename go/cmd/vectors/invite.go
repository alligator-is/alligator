package main

import (
	"encoding/base32"
	"errors"
	"fmt"
	"strings"

	"alligator"
)

type ivValid struct {
	Name     string   `json:"name"`
	Seed     string   `json:"seed"`
	Profile  string   `json:"profile"`
	Addrs    []string `json:"addrs"`
	Code     string   `json:"code"`
	Expires  uint64   `json:"expires"`
	Flags    uint64   `json:"flags"`
	Net      string   `json:"net,omitempty"`
	PeerID   string   `json:"peer_id"`
	Text     string   `json:"text"`
	CodeHash string   `json:"code_hash,omitempty"`
	ID       string   `json:"id,omitempty"`
}

type ivFit struct {
	Name       string   `json:"name"`
	Seed       string   `json:"seed"`
	Profile    string   `json:"profile"`
	Code       string   `json:"code"`
	Expires    uint64   `json:"expires"`
	Flags      uint64   `json:"flags"`
	Net        string   `json:"net,omitempty"`
	Candidates []string `json:"candidates"`
	Addrs      []string `json:"addrs"`
	Text       string   `json:"text"`
}

type ivSAS struct {
	Name  string `json:"name"`
	Code  string `json:"code"`
	PeerA string `json:"peer_a"`
	PeerB string `json:"peer_b"`
	SAS   uint32 `json:"sas"`
	Text  string `json:"text"`
}

type inviteFile struct {
	Comment []string    `json:"comment"`
	Valid   []ivValid   `json:"valid"`
	TooLong []ivValid   `json:"too_long"`
	Fit     []ivFit     `json:"fit"`
	Aliases []tkAlias   `json:"aliases"`
	Invalid []tkInvalid `json:"invalid"`
	SAS     []ivSAS     `json:"sas"`
}

func inviteVectors() inviteFile {
	f := inviteFile{Comment: []string{
		"Alligator v2, invite (PLANUNG 68, EL5-EL8, EL14). Generated with go/cmd/vectors.",
		"valid: peer_id (from seed and profile), addrs (multiaddr text), code (hex), expires, flags and net yield exactly text; reading text returns the same fields; code_hash = BLAKE2s-256(key = code, \"alligator/2 invite\"), id = its first 8 bytes in hex.",
		"too_long: reading text returns the fields, but creating it MUST fail: more than 300 characters.",
		"fit: of the candidates in their order, the invite takes those that keep it within 300 characters (addrs) and yields text.",
		"aliases: text (also a link) MUST be accepted and yield the same invite as is.",
		"invalid MUST be rejected; name is only a hint.",
		"sas: comparison number of code, inviting peer A and redeeming peer B; text with six digits in two groups.",
	}}
	b32 := base32.StdEncoding.WithPadding(base32.NoPadding)
	txt := func(raw []byte) string { return "ali1" + strings.ToLower(b32.EncodeToString(raw)) }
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
	c9 := mustID(s9, alligator.ProfileClassic)
	q1 := mustID(s1, alligator.ProfilePQ)
	q9 := mustID(s9, alligator.ProfilePQ)
	code := make([]byte, 16)
	for i := range code {
		code[i] = byte(i)
	}
	const expires = 1_798_761_600 // 2027-01-01
	relayC := "/ip4/192.0.2.1/tcp/4100/alg-relay/" + alligator.PeerIDText(c9.PeerID)
	relayQ := "/ip4/192.0.2.1/tcp/4100/alg-relay/" + alligator.PeerIDText(q9.PeerID)
	ip4 := "/ip4/203.0.113.7/tcp/4100"
	ip6 := "/ip6/2001:db8::7/tcp/4100"
	ids := map[string]alligator.Identity{"classic": c1, "pq": q1}
	add := func(name, profile string, addrs []string, flags uint64, net string) string {
		id := ids[profile]
		inv := alligator.Invite{PeerID: id.PeerID, Addrs: ma(addrs...), Code: code, Expires: expires, Flags: flags, Net: net}
		s, err := alligator.InviteText(inv)
		must(err)
		f.Valid = append(f.Valid, ivValid{name, h(s1), profile, addrs, h(code), expires, flags, net, h([]byte(id.PeerID)), s, h(alligator.InviteCodeHash(code)), alligator.InviteID(code)})
		return s
	}
	a := add("classic, peer ID only", "classic", []string{}, 0, "")
	add("classic, IPv4 address, confirm", "classic", []string{ip4}, alligator.InviteConfirm, "")
	add("classic, relay address, mutual", "classic", []string{relayC}, alligator.InviteMutual, "")
	add("classic, own device with net", "classic", []string{relayC}, alligator.InviteDevice|alligator.InviteMutual, "chat-app")
	add("classic, unknown flag bits", "classic", []string{ip4}, 0x1f0|alligator.InviteConfirm, "")
	add("pq, peer ID only", "pq", []string{}, 0, "")
	add("pq, IPv4 address", "pq", []string{ip4}, 0, "")
	add("pq, relay address", "pq", []string{relayQ}, alligator.InviteConfirm, "")

	sixteen := []string{}
	for i := range 16 {
		sixteen = append(sixteen, fmt.Sprintf("/ip6/2001:db8::%x/tcp/%d", i+1, 4100+i))
	}
	inv16 := alligator.Invite{PeerID: q1.PeerID, Addrs: ma(sixteen...), Code: code, Expires: expires}
	if _, err := alligator.InviteText(inv16); !errors.Is(err, alligator.ErrInviteTooLong) {
		panic("16 addresses not too long")
	}
	long := alligator.Invite{PeerID: c1.PeerID, Code: code, Expires: expires, Net: strings.Repeat("n", 200)}
	if _, err := alligator.InviteText(long); !errors.Is(err, alligator.ErrInviteTooLong) {
		panic("net of 200 bytes not too long")
	}
	for _, x := range []struct {
		name string
		inv  alligator.Invite
		pid  alligator.PeerID
		prof string
		adr  []string
	}{
		{"pq, 16 addresses", inv16, q1.PeerID, "pq", sixteen},
		{"classic, net of 200 bytes", long, c1.PeerID, "classic", []string{}},
	} {
		addrs := []any{}
		for _, b := range x.inv.Addrs {
			addrs = append(addrs, b)
		}
		v := []any{[]any{[]byte(x.pid), addrs}, code, uint64(expires), uint64(0)}
		if x.inv.Net != "" {
			v = append(v, x.inv.Net)
		}
		s := txt(enc(v))
		if _, err := alligator.ParseInvite(s); err != nil {
			panic("too long invite not readable: " + x.name)
		}
		f.TooLong = append(f.TooLong, ivValid{Name: x.name, Seed: h(s1), Profile: x.prof, Addrs: x.adr, Code: h(code), Expires: expires, Net: x.inv.Net, PeerID: h([]byte(x.pid)), Text: s})
	}

	fit := func(name, profile string, cands []string, flags uint64, net string) {
		id := ids[profile]
		s, taken, err := alligator.FitInvite(alligator.Invite{PeerID: id.PeerID, Code: code, Expires: expires, Flags: flags, Net: net}, ma(cands...))
		must(err)
		got := []string{}
		for _, b := range taken {
			t, err := alligator.MultiaddrText(b)
			must(err)
			got = append(got, t)
		}
		f.Fit = append(f.Fit, ivFit{name, h(s1), profile, h(code), expires, flags, net, cands, got, s})
	}
	fit("pq: relay, then direct ones while they fit", "pq", []string{relayQ, ip4, ip6}, 0, "")
	fit("classic: all fit", "classic", []string{relayC, ip4, ip6}, 0, "")
	fit("pq with net: a long address is skipped, a later short one fits", "pq", []string{relayQ, ip4}, alligator.InviteDevice|alligator.InviteMutual, "chat-app")

	f.Aliases = []tkAlias{
		{"upper case (for QR in alphanumeric mode)", strings.ToUpper(a), a},
		{"mixed", "ALI1" + a[4:], a},
		{"outer whitespace", "  " + a + "\r\n", a},
		{"link of the command and the app", alligator.InviteLink(a), a},
		{"link in upper case (QR)", strings.ToUpper(alligator.InviteLink(a)), a},
		{"link with an own scheme", "meinchat://invite/" + a, a},
		{"https link with the invite in the fragment", "https://chat.example/i#" + a, a},
	}

	pid := []byte(c1.PeerID)
	addrs := []any{}
	for _, b := range ma(ip4) {
		addrs = append(addrs, b)
	}
	tk := []any{pid, addrs}
	good := enc([]any{tk, code, uint64(expires), uint64(0)})
	gb := b32.EncodeToString(good)
	fill := []byte(strings.ToLower(gb))
	if len(good)%5 == 0 {
		panic("length without padding bits")
	}
	alpha := "abcdefghijklmnopqrstuvwxyz234567"
	last := strings.IndexByte(alpha, fill[len(fill)-1])
	fill[len(fill)-1] = alpha[last|1]
	if "ali1"+string(fill) == txt(good) {
		fill[len(fill)-1] = alpha[last&^1]
	}
	if good[0] != 0x84 {
		panic("invite does not start with 0x84")
	}
	nonCanon := append([]byte{0x98, 0x04}, good[1:]...) // array length in 1 byte instead of in the head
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
	ticket, err := alligator.TicketText(alligator.Ticket{PeerID: c1.PeerID, Addrs: ma(ip4)})
	must(err)
	ekQ1 := q1.MLKEM.EncapsulationKey().Bytes()
	qaddrs := []any{}
	for _, b := range ma(ip4) {
		qaddrs = append(qaddrs, b)
	}
	const big = uint64(1) << 53
	for _, x := range []tkInvalid{
		{"empty", ""},
		{"prefix only", "ali1"},
		{"ticket (alg1)", ticket},
		{"payload with the ticket prefix", "alg1" + txt(good)[4:]},
		{"prefix of a token", "alt1" + txt(good)[4:]},
		{"without prefix", txt(good)[4:]},
		{"with padding", txt(good) + strings.Repeat("=", (8-len(gb)%8)%8)},
		{"padding bits not zero", "ali1" + string(fill)},
		{"space inside", txt(good)[:20] + " " + txt(good)[20:]},
		{"line break inside", txt(good)[:20] + "\n" + txt(good)[20:]},
		{"CBOR non-canonical", txt(nonCanon)},
		{"bytes after the CBOR", txt(append(append([]byte{}, good...), 0x00))},
		{"ticket with static-ek", txt(enc([]any{[]any{[]byte(q1.PeerID), qaddrs, ekQ1}, code, uint64(expires), uint64(0)}))},
		{"ticket not nested", txt(enc([]any{pid, addrs, code, uint64(expires), uint64(0)}))},
		{"ticket with one element", txt(enc([]any{[]any{pid}, code, uint64(expires), uint64(0)}))},
		{"peer ID invalid", txt(enc([]any{[]any{append([]byte{0xed, 0x02}, pid[2:]...), addrs}, code, uint64(expires), uint64(0)}))},
		{"address invalid", txt(enc([]any{[]any{pid, []any{[]byte{0x04, 1, 2, 3}}}, code, uint64(expires), uint64(0)}))},
		{"17 addresses", txt(enc([]any{[]any{pid, seventeen}, code, uint64(expires), uint64(0)}))},
		{"code of 15 bytes", txt(enc([]any{tk, code[:15], uint64(expires), uint64(0)}))},
		{"code of 17 bytes", txt(enc([]any{tk, append(append([]byte{}, code...), 16), uint64(expires), uint64(0)}))},
		{"code as text", txt(enc([]any{tk, "0123456789abcdef", uint64(expires), uint64(0)}))},
		{"expires negative", txt(enc([]any{tk, code, int64(-1), uint64(0)}))},
		{"expires 2^53", txt(enc([]any{tk, code, big, uint64(0)}))},
		{"flags 2^53", txt(enc([]any{tk, code, uint64(expires), big}))},
		{"flags as text", txt(enc([]any{tk, code, uint64(expires), "confirm"}))},
		{"net empty", txt(enc([]any{tk, code, uint64(expires), uint64(0), ""}))},
		{"net of 257 bytes", txt(enc([]any{tk, code, uint64(expires), uint64(0), strings.Repeat("n", 257)}))},
		{"net as bytes", txt(enc([]any{tk, code, uint64(expires), uint64(0), []byte("chat-app")}))},
		{"three elements", txt(enc([]any{tk, code, uint64(expires)}))},
		{"six elements", txt(enc([]any{tk, code, uint64(expires), uint64(0), "chat-app", uint64(0)}))},
		{"map instead of array", txt(enc(map[any]any{uint64(0): pid}))},
		{"larger than 1 KB", txt(enc([]any{[]any{pid, longDNS}, code, uint64(expires), uint64(0)}))},
		{"https link with the invite in the path", "https://chat.example/i/" + a},
		{"https link with the invite in the query", "https://chat.example/i?ali1=" + a[4:]},
	} {
		if _, err := alligator.ParseInvite(x.Text); err == nil {
			panic("invite accepted: " + x.Name)
		}
		f.Invalid = append(f.Invalid, x)
	}
	for _, x := range f.Aliases {
		inv, err := alligator.ParseInvite(x.Text)
		must(err)
		s, err := alligator.InviteText(inv)
		must(err)
		if s != x.Is {
			panic("alias yields a different invite: " + x.Name)
		}
	}

	sas := func(name string, a, b alligator.PeerID) {
		n := alligator.InviteSAS(code, a, b)
		f.SAS = append(f.SAS, ivSAS{name, h(code), h([]byte(a)), h([]byte(b)), n, alligator.InviteSASText(n)})
	}
	sas("classic", c1.PeerID, c9.PeerID)
	sas("classic, roles swapped", c9.PeerID, c1.PeerID)
	sas("pq", q1.PeerID, q9.PeerID)
	other := append([]byte{}, code...)
	other[15] ^= 1
	n := alligator.InviteSAS(other, c1.PeerID, c9.PeerID)
	f.SAS = append(f.SAS, ivSAS{"classic, other code", h(other), h([]byte(c1.PeerID)), h([]byte(c9.PeerID)), n, alligator.InviteSASText(n)})
	return f
}
