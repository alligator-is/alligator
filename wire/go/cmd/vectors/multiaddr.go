package main

import (
	"encoding/hex"
	"strings"

	wire "alligator-wire"
)

type maValid struct {
	Text string `json:"text"`
	Hex  string `json:"hex"`
	Dial string `json:"dial"` // network + " " + address, leer = nicht wählbar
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
		"Alligator Wire v2, SPEC Abschnitt 2 (Multiaddr). Erzeugt mit go/cmd/vectors.",
		"valid: text ist kanonisch; ParseMultiaddr(text) = hex und MultiaddrText(hex) = text. dial: Netz und Adresse zum Wählen (tcp, tcp4, tcp6, unix), leer = nicht wählbar.",
		"aliases: text wird angenommen und ergibt kanonisch canonical.",
		"invalid_texts und invalid_bytes MÜSSEN abgelehnt werden; reason ist nur ein Hinweis.",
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
		`/unix/\\.\pipe\alligator-wire-x`,
		"/ip4/127.0.0.1",
		"/tcp/4100",
		"/ip4/1.2.3.4/tcp/5/ip4/6.7.8.9",
		"/ip4/192.0.2.1/tcp/4100/alg-relay/" + relay,
	} {
		b, err := wire.ParseMultiaddr(t)
		must(err)
		back, err := wire.MultiaddrText(b)
		must(err)
		if back != t {
			panic("nicht kanonisch: " + t + " → " + back)
		}
		d := ""
		if n, a, err := wire.DialTarget(b); err == nil {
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
		b, err := wire.ParseMultiaddr(a[0])
		must(err)
		back, err := wire.MultiaddrText(b)
		must(err)
		if back != a[1] {
			panic("Alias: " + a[0] + " → " + back)
		}
		f.Aliases = append(f.Aliases, maAlias{a[0], a[1]})
	}
	for _, x := range [][2]string{
		{"", "leer"},
		{"/", "nur /"},
		{"ip4/1.2.3.4", "ohne / am Anfang"},
		{"/ip4/1.2.3.4/", "/ am Ende"},
		{"/ip4", "Wert fehlt"},
		{"/ip4/1.2.3.4/tcp", "Wert fehlt"},
		{"/ip4//tcp/1", "leerer Wert"},
		{"/udp/1", "unbekanntes Protokoll"},
		{"/IP4/1.2.3.4", "Großschreibung im Namen"},
		{"/ip4/1.2.3", "drei Oktette"},
		{"/ip4/1.2.3.4.5", "fünf Oktette"},
		{"/ip4/1.2.3.256", "Oktett zu groß"},
		{"/ip4/01.2.3.4", "führende Null"},
		{"/ip4/1.2.3.-4", "Vorzeichen"},
		{"/ip4/::1", "ip6 in ip4"},
		{"/ip6/1.2.3.4", "ip4 in ip6"},
		{"/ip6/fe80::1%eth0", "Zone"},
		{"/ip6/1::2::3", "zweimal ::"},
		{"/ip6/12345::", "Gruppe zu lang"},
		{"/ip6/1:2:3:4:5:6:7:8:9", "neun Gruppen"},
		{"/tcp/65536", "Port zu groß"},
		{"/tcp/080", "führende Null"},
		{"/tcp/+80", "Vorzeichen"},
		{"/tcp/8a", "keine Zahl"},
		{"/dns/" + long + "a/tcp/1", "Name zu lang"},
		{"/dns/a b/tcp/1", "Leerzeichen im Namen"},
		{"/dns/x_y/tcp/1", "_ im Namen"},
		{"/dns/-x.example/tcp/1", "- am Anfang eines Labels"},
		{"/dns/x-.example/tcp/1", "- am Ende eines Labels"},
		{"/dns/a..b/tcp/1", "leeres Label"},
		{"/dns/example.org./tcp/1", "Punkt am Ende"},
		{"/dns/" + strings.Repeat("a", 64) + "/tcp/1", "Label länger als 63"},
		{"/dns/ä.example/tcp/1", "Nicht-ASCII im Namen"},
		{"/unix", "Pfad fehlt"},
		{"/unix/", "Pfad leer"},
		{"/alg-relay/bnotapeerid", "keine Peer-ID"},
	} {
		if _, err := wire.ParseMultiaddr(x[0]); err == nil {
			panic("angenommen: " + x[0])
		}
		f.InvalidTexts = append(f.InvalidTexts, maInvalidText{x[0], x[1]})
	}
	unix := "8003" // varint 0x0190
	for _, x := range [][2]string{
		{"", "leer"},
		{"04010203", "ip4 abgeschnitten"},
		{"06", "tcp ohne Wert"},
		{"0400000000ff", "Rest ohne Code"},
		{"8000", "varint nicht minimal"},
		{"84000100000001", "Code 0x04 nicht minimal"},
		{"80", "varint abgeschnitten"},
		{"21", "unbekannter Code 0x21 (udp)"},
		{"350568616c6c", "dns: Länge größer als Rest"},
		{"3500", "dns: leerer Name"},
		{"350261 20", "dns: Leerzeichen"},
		{"35800100", "dns: Länge nicht minimal"},
		{unix + "0161", "unix: Pfad ohne /"},
		{unix + "012f", "unix: nur /"},
		{unix + "022fff", "unix: kein UTF-8"},
		{unix + "032f6100", "unix: NUL im Pfad"},
		{unix + "022f61" + "0406", "unix nicht am Ende"},
		{"83807a" + "00", "alg-relay: leere Peer-ID"},
		{"0406" + strings.Repeat("0400000000", 103), "länger als 512 Byte"},
	} {
		b, err := hex.DecodeString(strings.ReplaceAll(x[0], " ", ""))
		must(err)
		if _, err := wire.MultiaddrText(b); err == nil {
			panic("angenommen: " + x[0])
		}
		f.InvalidBytes = append(f.InvalidBytes, maInvalidBytes{hex.EncodeToString(b), x[1]})
	}
	return f
}
