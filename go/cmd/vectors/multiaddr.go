package main

import (
	"encoding/hex"
	"strings"

	"alligator"
)

type maValid struct {
	Text string `json:"text"`
	Hex  string `json:"hex"`
	Dial string `json:"dial"` // network + " " + address, empty = not dialable
}

type maAlias struct {
	Text      string `json:"text"`
	Canonical string `json:"canonical"`
}

type maInvalidText struct {
	Text   string `json:"text"`
	Reason string `json:"reason"`
}

type maInvalidBytes struct {
	Hex    string `json:"hex"`
	Reason string `json:"reason"`
}

type multiaddrFile struct {
	Comment      []string         `json:"comment"`
	Valid        []maValid        `json:"valid"`
	Aliases      []maAlias        `json:"aliases"`
	InvalidTexts []maInvalidText  `json:"invalid_texts"`
	InvalidBytes []maInvalidBytes `json:"invalid_bytes"`
}

func multiaddrVectors(relay string) multiaddrFile {
	f := multiaddrFile{Comment: []string{
		"Alligator v2, SPEC section 2 (multiaddr). Generated with go/cmd/vectors.",
		"valid: text is canonical; ParseMultiaddr(text) = hex and MultiaddrText(hex) = text. dial: network and address to dial (tcp, tcp4, tcp6, unix), empty = not dialable.",
		"aliases: text is accepted and canonically yields canonical.",
		"invalid_texts and invalid_bytes MUST be rejected; reason is only a hint.",
	}}
	long := strings.Repeat("a", 63) + "." + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", 61)
	for _, t := range []string{
		"/ip4/127.0.0.1/tcp/4100",
		"/ip4/0.0.0.0/tcp/0",
		"/ip4/255.255.255.255/tcp/65535",
		"/ip6/::1/tcp/4100",
		"/ip6/2001:db8::7:1/tcp/443",
		"/ip6/fe80::1:2:3:4/tcp/1",
		"/ip6/::ffff:10.0.0.1/tcp/80",
		"/ip6/::/tcp/9",
		"/dns/example.org/tcp/4100",
		"/dns4/node-1.example.org/tcp/1",
		"/dns6/a-b.local/tcp/2",
		"/dns/LOCALHOST/tcp/4",
		"/dns/" + long + "/tcp/3",
		"/unix/tmp/alligator/node.sock",
		`/unix/\\.\pipe\alligator-x`,
		"/ip4/127.0.0.1",
		"/tcp/4100",
		"/ip4/1.2.3.4/tcp/5/ip4/6.7.8.9",
		"/ip4/192.0.2.1/tcp/4100/alg-relay/" + relay,
	} {
		b, err := alligator.ParseMultiaddr(t)
		must(err)
		back, err := alligator.MultiaddrText(b)
		must(err)
		if back != t {
			panic("non-canonical: " + t + " → " + back)
		}
		d := ""
		if n, a, err := alligator.DialTarget(b); err == nil {
			d = n + " " + a
		}
		f.Valid = append(f.Valid, maValid{t, hex.EncodeToString(b), d})
	}
	for _, a := range [][2]string{
		{"/ip6/0:0:0:0:0:0:0:1/tcp/4100", "/ip6/::1/tcp/4100"},
		{"/ip6/2001:DB8:0:0:0:0:7:1/tcp/443", "/ip6/2001:db8::7:1/tcp/443"},
		{"/ip6/::FFFF:A00:1/tcp/80", "/ip6/::ffff:10.0.0.1/tcp/80"},
		{"/ip6/::1.2.3.4/tcp/1", "/ip6/::102:304/tcp/1"},
		{"/ip6/2001:db8:0:0:1:0:0:1/tcp/1", "/ip6/2001:db8::1:0:0:1/tcp/1"},
		{"/ip6/2001:0db8::0001/tcp/1", "/ip6/2001:db8::1/tcp/1"},
		{"/ip6/1:0:0:2:0:0:0:3/tcp/1", "/ip6/1:0:0:2::3/tcp/1"},
		{"/ip6/1:0:2:3:4:5:6:7/tcp/1", "/ip6/1:0:2:3:4:5:6:7/tcp/1"},
		{"/alg-relay/" + strings.ToUpper(relay), "/alg-relay/" + relay},
	} {
		b, err := alligator.ParseMultiaddr(a[0])
		must(err)
		back, err := alligator.MultiaddrText(b)
		must(err)
		if back != a[1] {
			panic("Alias: " + a[0] + " → " + back)
		}
		f.Aliases = append(f.Aliases, maAlias{a[0], a[1]})
	}
	for _, x := range [][2]string{
		{"", "empty"},
		{"/", "only /"},
		{"ip4/1.2.3.4", "without / at the start"},
		{"/ip4/1.2.3.4/", "/ at the end"},
		{"/ip4", "value missing"},
		{"/ip4/1.2.3.4/tcp", "value missing"},
		{"/ip4//tcp/1", "empty value"},
		{"/udp/1", "unknown protocol"},
		{"/IP4/1.2.3.4", "upper case in the name"},
		{"/ip4/1.2.3", "three octets"},
		{"/ip4/1.2.3.4.5", "five octets"},
		{"/ip4/1.2.3.256", "octet too large"},
		{"/ip4/01.2.3.4", "leading zero"},
		{"/ip4/1.2.3.-4", "sign"},
		{"/ip4/::1", "ip6 in ip4"},
		{"/ip6/1.2.3.4", "ip4 in ip6"},
		{"/ip6/fe80::1%eth0", "Zone"},
		{"/ip6/1::2::3", "twice ::"},
		{"/ip6/12345::", "group too long"},
		{"/ip6/1:2:3:4:5:6:7:8:9", "nine groups"},
		{"/tcp/65536", "port too large"},
		{"/tcp/080", "leading zero"},
		{"/tcp/+80", "sign"},
		{"/tcp/8a", "not a number"},
		{"/dns/" + long + "a/tcp/1", "name too long"},
		{"/dns/a b/tcp/1", "space in the name"},
		{"/dns/x_y/tcp/1", "_ in the name"},
		{"/dns/-x.example/tcp/1", "- at the start of a label"},
		{"/dns/x-.example/tcp/1", "- at the end of a label"},
		{"/dns/a..b/tcp/1", "empty label"},
		{"/dns/example.org./tcp/1", "dot at the end"},
		{"/dns/" + strings.Repeat("a", 64) + "/tcp/1", "label longer than 63"},
		{"/dns/ä.example/tcp/1", "non-ASCII in the name"},
		{"/unix", "path missing"},
		{"/unix/", "path empty"},
		{"/alg-relay/bnotapeerid", "not a peer ID"},
	} {
		if _, err := alligator.ParseMultiaddr(x[0]); err == nil {
			panic("accepted: " + x[0])
		}
		f.InvalidTexts = append(f.InvalidTexts, maInvalidText{x[0], x[1]})
	}
	unix := "8003" // varint 0x0190
	for _, x := range [][2]string{
		{"", "empty"},
		{"04010203", "ip4 truncated"},
		{"06", "tcp without value"},
		{"0400000000ff", "rest without code"},
		{"8000", "varint not minimal"},
		{"84000100000001", "code 0x04 not minimal"},
		{"80", "varint truncated"},
		{"21", "unknown code 0x21 (udp)"},
		{"350568616c6c", "dns: length larger than rest"},
		{"3500", "dns: empty name"},
		{"350261 20", "dns: space"},
		{"35800100", "dns: length not minimal"},
		{unix + "0161", "unix: path without /"},
		{unix + "012f", "unix: only /"},
		{unix + "022fff", "unix: not UTF-8"},
		{unix + "032f6100", "unix: NUL in path"},
		{unix + "022f61" + "0406", "unix not at the end"},
		{"83807a" + "00", "alg-relay: empty peer ID"},
		{"0406" + strings.Repeat("0400000000", 103), "longer than 512 bytes"},
	} {
		b, err := hex.DecodeString(strings.ReplaceAll(x[0], " ", ""))
		must(err)
		if _, err := alligator.MultiaddrText(b); err == nil {
			panic("accepted: " + x[0])
		}
		f.InvalidBytes = append(f.InvalidBytes, maInvalidBytes{hex.EncodeToString(b), x[1]})
	}
	return f
}
