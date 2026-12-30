package main

import (
	"bytes"
	"encoding/base32"
	"errors"
	"fmt"
	"slices"
	"strings"

	alligator "alligator.is/go"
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

type ivToken struct {
	Token string `json:"token"`
	Seal  string `json:"seal,omitempty"`
}

type ivRedemption struct {
	Peer   string    `json:"peer"`
	Time   uint64    `json:"time"`
	Until  uint64    `json:"until"`
	Tokens []ivToken `json:"tokens"`
	Groups []string  `json:"groups,omitempty"`
}

type ivRecord struct {
	Name     string         `json:"name"`
	ID       string         `json:"id"`
	CodeHash string         `json:"code_hash"`
	Groups   []string       `json:"groups"`
	Uses     uint64         `json:"uses"`
	Expires  uint64         `json:"expires"`
	ValidS   uint64         `json:"valid_s"`
	Flags    uint64         `json:"flags"`
	Anywhere bool           `json:"anywhere"`
	Created  uint64         `json:"created"`
	Label    *string        `json:"label"`
	Net      *string        `json:"net"`
	Redeemed []ivRedemption `json:"redeemed"`
	Via      []string       `json:"via,omitempty"`
	Record   string         `json:"record"`
}

// ivOldRecord: a record with a number in the field that is no longer used.
type ivOldRecord struct {
	Name   string `json:"name"`
	Old    string `json:"old"`
	Record string `json:"record"`
}

type ivBadRecord struct {
	Name   string `json:"name"`
	Record string `json:"record"`
}

type inviteFile struct {
	Comment []string    `json:"comment"`
	Valid   []ivValid   `json:"valid"`
	TooLong []ivValid   `json:"too_long"`
	Fit     []ivFit     `json:"fit"`
	Aliases []tkAlias   `json:"aliases"`
	Invalid []tkInvalid `json:"invalid"`
	// Records in invites/<id> at the inviting node (PLANUNG IA2, step 4c.3).
	Records        []ivRecord    `json:"records"`
	OldRecords     []ivOldRecord `json:"old_records"`
	InvalidRecords []ivBadRecord `json:"invalid_records"`
}

func inviteVectors() inviteFile {
	f := inviteFile{Comment: []string{
		"Alligator v2, invite (PLANUNG 68, EL5-EL8). Generated with go/cmd/vectors.",
		"valid: peer_id (from seed and profile), addrs (multiaddr text), code (hex), expires, flags and net yield exactly text; reading text returns the same fields; code_hash = BLAKE2s-256(key = code, \"alligator/2 invite\"), id = its first 8 bytes in hex.",
		"too_long: reading text returns the fields, but creating it MUST fail: more than 400 characters.",
		"fit: of the candidates in their order, the invite takes those that keep it within 400 characters, without net from the second address on within 300 (addrs), and yields text.",
		"aliases: text (also a link) MUST be accepted and yield the same invite as is.",
		"invalid MUST be rejected; name is only a hint.",
		"records: record of an invitation in invites/<id> (PLANUNG IA2): the fields yield exactly record (CBOR hex) and reading record returns the fields; id = first 8 bytes of code_hash in hex (the file name). Tokens in records are not checked when reading. The third field of a redemption is no longer used and always written as 0.",
		"old_records: reading old (older nodes wrote a number into the unused field) MUST yield the same record as reading record; writing it back yields record.",
		"invalid_records MUST be rejected when reading; name is only a hint.",
		"via in records: the own devices (peer IDs in hex) the record was renewed for, the 12th element of record; without via the record has 11 (SPEC 2, PLANUNG IW1).",
		textComment,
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
	relayQ6 := "/ip6/2001:db8::1/udp/4100/quic-v1/alg-relay/" + alligator.PeerIDText(q9.PeerID)
	relayFar := "/dns/" + strings.Repeat("a", 60) + ".example/tcp/4100/alg-relay/" + alligator.PeerIDText(q9.PeerID)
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
	key := strings.Repeat("abcdefghijklm", 2) // as long as the appKey of a new network
	add("pq, own device with net and a relay over IPv6", "pq", []string{relayQ6}, alligator.InviteDevice|alligator.InviteMutual, key)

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
	fit("pq: only the first address may go beyond 300", "pq", []string{relayQ6, ip4}, 0, "")
	fit("pq: beyond 300 from the second address on is skipped", "pq", []string{ip4, relayQ, ip6}, 0, "")
	fit("pq with net: relay and a direct one beyond 300", "pq", []string{relayQ, ip4}, alligator.InviteDevice|alligator.InviteMutual, key)
	fit("pq with net: beyond 400 is skipped, later ones fit", "pq", []string{relayFar, relayQ6, ip4}, alligator.InviteDevice|alligator.InviteMutual, key)

	f.Aliases = []tkAlias{
		{"upper case (for QR in alphanumeric mode)", strings.ToUpper(a), a},
		{"mixed", "ALI1" + a[4:], a},
		{"outer whitespace", "  " + a + "\r\n", a},
		{"link of the command and the app", alligator.InviteLink(a), a},
		{"link in upper case (QR)", strings.ToUpper(alligator.InviteLink(a)), a},
		{"link with an own scheme", "meinchat://invite/" + a, a},
		{"https link with the invite in the fragment", "https://chat.example/i#" + a, a},
	}
	f.Aliases = append(f.Aliases, textAliases(a)...)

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
	for _, x := range append([]tkInvalid{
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
		{"start contact of the DHT as address", txt(enc([]any{[]any{pid, []any{dhtAddrs("/ip4/203.0.113.7/udp/4100")[0]}}, code, uint64(expires), uint64(0)}))},
		{"17 addresses", txt(enc([]any{[]any{pid, seventeen}, code, uint64(expires), uint64(0)}))},
		{"code of 15 bytes", txt(enc([]any{tk, code[:15], uint64(expires), uint64(0)}))},
		{"code of 17 bytes", txt(enc([]any{tk, append(append([]byte{}, code...), 16), uint64(expires), uint64(0)}))},
		{"code as text", txt(enc([]any{tk, "0123456789abcdef", uint64(expires), uint64(0)}))},
		{"expires negative", txt(enc([]any{tk, code, int64(-1), uint64(0)}))},
		{"expires as float -0.0", txt(enc([]any{tk, code, negZero, uint64(0)}))},
		{"expires 2^53", txt(enc([]any{tk, code, big, uint64(0)}))},
		{"flags 2^53", txt(enc([]any{tk, code, uint64(expires), big}))},
		{"flags as float -0.0", txt(enc([]any{tk, code, uint64(expires), negZero}))},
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
	}, textInvalid(a)...) {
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

	// Records (step 4c.3)
	str := func(s string) *string { return &s }
	record := func(name string, r alligator.InviteRecord) {
		b, err := alligator.EncodeInviteRecord(r)
		must(err)
		back, err := alligator.DecodeInviteRecord(b)
		must(err)
		again, err := alligator.EncodeInviteRecord(back)
		must(err)
		if !bytes.Equal(again, b) {
			panic("record does not round-trip: " + name)
		}
		v := ivRecord{Name: name, ID: r.ID(), CodeHash: h(r.CodeHash), Groups: r.Groups, Uses: r.Uses, Expires: r.Expires, ValidS: r.ValidS,
			Flags: r.Flags, Anywhere: r.Anywhere, Created: r.Created, Label: r.Label, Net: r.Net, Redeemed: []ivRedemption{}, Record: h(b)}
		for _, x := range r.Redeemed {
			rd := ivRedemption{Peer: h(x.Peer), Time: x.Time, Until: x.Until, Tokens: []ivToken{}, Groups: x.Groups}
			for _, t := range x.Tokens {
				rd.Tokens = append(rd.Tokens, ivToken{Token: h(t.Token), Seal: h(t.Seal)})
			}
			v.Redeemed = append(v.Redeemed, rd)
		}
		for _, p := range r.Via {
			v.Via = append(v.Via, h(p))
		}
		f.Records = append(f.Records, v)
	}
	hash := alligator.InviteCodeHash(code)
	open := alligator.InviteRecord{CodeHash: hash, Groups: []string{"chat"}, Uses: 1, Expires: 1_800_086_400, ValidS: 7_776_000,
		Created: 1_800_000_000}
	record("open, one use", open)
	full := open
	full.Groups = []string{"chat", "files.read", "a/b:c-d_e", "x"}
	full.Uses, full.Flags, full.Anywhere = 98, alligator.InviteConfirm|alligator.InviteMutual|alligator.InviteDevice|8, true
	full.Label, full.Net = str("Anna, phone 📱"), str("my-network")
	full.Redeemed = []alligator.InviteRedemption{
		{Peer: []byte(c9.PeerID), Time: 1_800_000_100, Until: 1_807_776_100, Tokens: []alligator.TokenBundle{{Token: []byte{1, 2, 3}}}},
		{Peer: []byte(q9.PeerID), Time: 1_800_000_200, Until: 1_807_776_200, Tokens: []alligator.TokenBundle{{Token: []byte{4, 5}, Seal: []byte{6}}, {Token: []byte{7}}}},
	}
	record("all fields, two redemptions", full)
	renewed := func(via ...[]byte) alligator.InviteRecord {
		return alligator.InviteRecord{CodeHash: hash, Groups: []string{"chat"}, Expires: 1_800_000_000, ValidS: 3_600, Anywhere: true, Created: 1_800_000_000, Via: via,
			Redeemed: []alligator.InviteRedemption{{Peer: []byte(c9.PeerID), Time: 1_800_000_000, Until: 1_800_003_600, Tokens: []alligator.TokenBundle{{Token: []byte{1, 2, 3}}}}}}
	}
	devices := [][]byte{}
	for i := range 17 {
		devices = append(devices, []byte(mustID(seedBytes(byte(20+i)), alligator.ProfileClassic).PeerID))
	}
	record("renewed for the token of an own device", renewed(devices[0]))
	record("renewed over two own devices, one in profile pq", renewed([]byte(q9.PeerID), devices[0]))
	record("renewed over 16 own devices, the most", renewed(devices[:16]...))
	regrouped := full
	regrouped.Redeemed = slices.Clone(full.Redeemed)
	regrouped.Redeemed[1].Groups = []string{"x", "chat"}
	record("the groups of one redemption changed", regrouped)
	regrouped.Redeemed = slices.Clone(full.Redeemed)
	regrouped.Redeemed[0].Groups = []string{"a", "b", "c", "d"}
	record("four own groups, none of the invitation", regrouped)

	// the same record as older nodes wrote it: a number in the third field of each redemption
	now, err := alligator.EncodeInviteRecord(full)
	must(err)
	v, err := alligator.DecodeValue(now)
	must(err)
	for i, n := range []uint64{12_345, 999_999} {
		v.([]any)[10].([]any)[i].([]any)[2] = n
	}
	old := enc(v)
	back, err := alligator.DecodeInviteRecord(old)
	must(err)
	if again, err := alligator.EncodeInviteRecord(back); err != nil || !bytes.Equal(again, now) || bytes.Equal(old, now) {
		panic("older record is not written back with 0")
	}
	f.OldRecords = append(f.OldRecords, ivOldRecord{"all fields, two redemptions", h(old), h(now)})

	bad := func(name string, v any) {
		b := enc(v)
		if _, err := alligator.DecodeInviteRecord(b); err == nil {
			panic("record accepted: " + name)
		}
		f.InvalidRecords = append(f.InvalidRecords, ivBadRecord{name, h(b)})
	}
	base := func() []any {
		return []any{hash, []any{"chat"}, uint64(1), uint64(1_800_086_400), uint64(7_776_000), uint64(0), false, uint64(1_800_000_000), nil, nil, []any{}}
	}
	with := func(i int, x any) []any { a := base(); a[i] = x; return a }
	bad("10 elements", base()[:10])
	bad("code hash with 31 bytes", with(0, hash[:31]))
	bad("no groups", with(1, []any{}))
	bad("5 groups", with(1, []any{"a", "b", "c", "d", "e"}))
	bad("empty group name", with(1, []any{""}))
	bad("group name with a space", with(1, []any{"a b"}))
	bad("uses negative", with(2, int64(-1)))
	for _, x := range []struct {
		name string
		i    int
	}{{"uses", 2}, {"expires", 3}, {"valid-s", 4}, {"flags", 5}, {"created", 7}} {
		bad(x.name+" as float -0.0", with(x.i, negZero))
	}
	for _, x := range []struct {
		name string
		i    int
	}{{"time", 1}, {"the unused field", 2}, {"until", 3}} {
		r := []any{[]byte(c9.PeerID), uint64(1), uint64(2), uint64(3), []any{}}
		r[x.i] = negZero
		bad("redemption with "+x.name+" as float -0.0", with(10, []any{r}))
	}
	bad("anywhere not a bool", with(6, uint64(0)))
	bad("label not a string", with(8, uint64(1)))
	bad("redemption with 4 elements", with(10, []any{[]any{[]byte(c9.PeerID), uint64(1), uint64(2), uint64(3)}}))
	own := func(v ...any) []any {
		return with(10, []any{append([]any{[]byte(c9.PeerID), uint64(1), uint64(2), uint64(3), []any{}}, v...)})
	}
	bad("own groups empty", own([]any{}))
	bad("5 own groups", own([]any{"a", "b", "c", "d", "e"}))
	bad("own group name with a space", own([]any{"a b"}))
	bad("own groups not a list", own("chat"))
	bad("own groups null", own(nil))
	bad("redemption with 7 elements", own([]any{"chat"}, uint64(0)))
	bad("redemption with invalid peer ID", with(10, []any{[]any{[]byte{1, 2}, uint64(1), uint64(2), uint64(3), []any{}}}))
	bad("token with three elements", with(10, []any{[]any{[]byte(c9.PeerID), uint64(1), uint64(2), uint64(3), []any{[]any{[]byte{1}, []byte{2}, []byte{3}}}}}))
	// uses = 1 as 0x18 0x01 instead of 0x01: after array head, code hash (34) and groups (6)
	ok := enc(base())
	if ok[41] != 0x01 {
		panic("unexpected layout of the record")
	}
	nonDet := append(append(append([]byte{}, ok[:41]...), 0x18, 0x01), ok[42:]...)
	if _, err := alligator.DecodeInviteRecord(nonDet); err == nil {
		panic("non-deterministic record accepted")
	}
	f.InvalidRecords = append(f.InvalidRecords, ivBadRecord{"not deterministic (uses in two bytes)", h(nonDet)})
	list := func(ps ...[]byte) []any {
		out := []any{}
		for _, p := range ps {
			out = append(out, p)
		}
		return out
	}
	bad("via without a device", append(base(), list()))
	bad("via with 17 devices", append(base(), list(devices...)))
	bad("via with an invalid peer ID", append(base(), list(devices[0], []byte{1, 2})))
	return f
}
