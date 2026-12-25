package main

import (
	"encoding/hex"
	"strings"

	alligator "alligator.is/go"
)

type maValid struct {
	Text string `json:"text"`
	Hex  string `json:"hex"`
	Dial string `json:"dial"`         // network + " " + address, empty = not dialable
	WS   string `json:"ws,omitempty"` // WebSocket: network + " " + URL (SPEC 3.1)
	Peer bool   `json:"peer"`         // may stand in records, tickets and invitations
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
		"peer: whether a record, a ticket or an invitation may name this address; also some that nobody dials so far (quic-v1).",
		"ws (WebSocket addresses only, SPEC 3.1): network of the TCP connection (tcp, tcp4, tcp6) and the URL.",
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
		"/ip4/127.0.0.1/tcp/4101/ws",
		"/ip6/::1/tcp/8080/ws",
		"/dns/example.org/tcp/443/tls/ws",
		"/dns4/example.org/tcp/443/tls/ws/http-path/alligator",
		"/dns6/example.org/tcp/80/ws/http-path/a%2Fb-c.d_e~f",
		"/ip4/192.0.2.7/tcp/443/tls/ws/http-path/v2",
		"/dns/example.org/tcp/443/tls/ws/http-path/" + strings.Repeat("p", 256),
		"/dns/relay.example.org/tcp/443/tls/ws/alg-relay/" + relay,
		"/ip4/192.0.2.1/tcp/80/ws/http-path/relay/alg-relay/" + relay,
		"/unix/tmp/x/ws",
		"/ip4/203.0.113.7/udp/4100",
		"/ip6/2001:db8::7/udp/65535",
		"/dns/dht.example.org/udp/4100/alg-dht/" + relay,
		"/ip4/203.0.113.7/udp/4100/alg-dht/" + relay,
		"/ip4/203.0.113.7/udp/4239/quic-v1",
		"/ip6/2001:db8::7/udp/4239/quic-v1",
		"/dns/example.org/udp/443/quic-v1",
		"/dns/relay.example.org/udp/443/quic-v1/alg-relay/" + relay,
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
		w := ""
		if x, err := alligator.WebSocketTarget(b); err == nil {
			w = x.Network + " " + x.URL
		}
		f.Valid = append(f.Valid, maValid{t, hex.EncodeToString(b), d, w, alligator.CheckPeerAddr(b) == nil})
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
		{"/dns/example.org/tcp/443/wss", "/dns/example.org/tcp/443/tls/ws"},
		{"/dns/example.org/tcp/443/wss/http-path/a%2fb", "/dns/example.org/tcp/443/tls/ws/http-path/a%2Fb"},
		{"/ip4/192.0.2.1/tcp/443/wss/alg-relay/" + relay, "/ip4/192.0.2.1/tcp/443/tls/ws/alg-relay/" + relay},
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
		{"/sctp/1", "unknown protocol"},
		{"/ip4/1.2.3.4/udp", "value missing"},
		{"/udp/65536", "port too large"},
		{"/udp/080", "leading zero"},
		{"/ip4/1.2.3.4/udp/1/ws", "ws not after tcp or tls"},
		{"/ip4/1.2.3.4/udp/1/tls/ws", "tls not after tcp"},
		{"/alg-dht/" + relay, "alg-dht alone"},
		{"/ip4/1.2.3.4/alg-dht/" + relay, "alg-dht not after udp"},
		{"/ip4/1.2.3.4/tcp/1/alg-dht/" + relay, "alg-dht not after udp"},
		{"/ip4/1.2.3.4/udp/1/alg-dht", "alg-dht without value"},
		{"/ip4/1.2.3.4/udp/1/alg-dht/bnotapeerid", "not a peer ID"},
		{"/ip4/1.2.3.4/udp/1/alg-dht/" + relay + "/udp/2", "alg-dht not at the end"},
		{"/ip4/1.2.3.4/udp/1/alg-dht/" + relay + "/alg-dht/" + relay, "alg-dht twice"},
		{"/quic-v1", "quic-v1 alone"},
		{"/ip4/1.2.3.4/quic-v1", "quic-v1 not after udp"},
		{"/ip4/1.2.3.4/tcp/1/quic-v1", "quic-v1 not after udp"},
		{"/ip4/1.2.3.4/udp/1/quic-v1/quic-v1", "quic-v1 twice"},
		{"/ip4/1.2.3.4/udp/1/quic-v1/udp/2/quic-v1", "udp after quic-v1"},
		{"/ip4/1.2.3.4/udp/1/quic-v1/tcp/2", "tcp after quic-v1"},
		{"/ip4/1.2.3.4/udp/1/quic-v1/ws", "ws after quic-v1"},
		{"/ip4/1.2.3.4/udp/1/quic-v1/tls/ws", "tls after quic-v1"},
		{"/ip4/1.2.3.4/udp/1/quic-v1/alg-dht/" + relay, "alg-dht after quic-v1"},
		{"/ip4/1.2.3.4/udp/1/alg-dht/" + relay + "/quic-v1", "alg-dht not at the end"},
		{"/ip4/1.2.3.4/udp/1/quic-v1/alg-relay/" + relay + "/tcp/2", "something after alg-relay"},
		{"/ip4/1.2.3.4/udp/1/quic-v1/alg-relay/" + relay + "/alg-relay/" + relay, "alg-relay twice after quic-v1"},
		{"/ip4/1.2.3.4/udp/1/quic", "unknown protocol"},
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
		{"/ip4/127.0.0.1/tcp/4101/tls", "tls without ws"},
		{"/ip4/127.0.0.1/tcp/4101/tls/tls/ws", "tls twice"},
		{"/ip4/127.0.0.1/tcp/4101/ws/ws", "ws twice"},
		{"/ip4/127.0.0.1/tls/ws", "tls not after tcp"},
		{"/ip4/127.0.0.1/ws", "ws not after tcp or tls"},
		{"/ws", "ws alone"},
		{"/ip4/127.0.0.1/tcp/1/ws/tls", "tls after ws"},
		{"/ip4/127.0.0.1/tcp/1/http-path/a", "http-path without ws"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/a/http-path/b", "http-path twice"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path", "http-path without value"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/", "http-path empty"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/%2Fa", "http-path with / at the start"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/a%2F", "http-path with / at the end"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/a%2F%2Fb", "http-path with //"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/a%2F..%2Fb", "http-path with .."},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/.", "http-path ."},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/a%20b", "http-path with another escape"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/a?b", "http-path with ?"},
		{"/ip4/127.0.0.1/tcp/1/ws/http-path/" + strings.Repeat("p", 257), "http-path longer than 256"},
		{"/ip4/127.0.0.1/tcp/1/WS", "upper case WS"},
		{"/ip4/127.0.0.1/tcp/1/wss/ws", "ws twice after wss"},
	} {
		if _, err := alligator.ParseMultiaddr(x[0]); err == nil {
			panic("accepted: " + x[0])
		}
		f.InvalidTexts = append(f.InvalidTexts, maInvalidText{x[0], x[1]})
	}
	unix := "8003" // varint 0x0190
	classicID := hex.EncodeToString([]byte(dhtIdentity(2, alligator.ProfileClassic).PeerID))
	for _, x := range [][2]string{
		{"", "empty"},
		{"04010203", "ip4 truncated"},
		{"06", "tcp without value"},
		{"0400000000ff", "rest without code"},
		{"8000", "varint not minimal"},
		{"84000100000001", "code 0x04 not minimal"},
		{"80", "varint truncated"},
		{"21", "unknown code 0x21"},
		{"350568616c6c", "dns: length larger than rest"},
		{"3500", "dns: empty name"},
		{"350261 20", "dns: space"},
		{"35800100", "dns: length not minimal"},
		{unix + "0161", "unix: path without /"},
		{unix + "012f", "unix: only /"},
		{unix + "022fff", "unix: not UTF-8"},
		{unix + "032f6100", "unix: NUL in path"},
		{unix + "022f61" + "0406", "unix not at the end"},
		{"83807a" + "00", "unknown code 0x1e8003"},
		{"8380c001" + "00", "alg-relay: empty peer ID"},
		{"9102" + "10", "udp truncated"},
		{"047f000001" + "91020fa5" + "8480c001" + "00", "alg-dht: empty peer ID"},
		{"047f000001" + "8480c001" + "22" + classicID, "alg-dht not after udp"},
		{"047f000001" + "91020fa5" + "8480c001" + "22" + classicID + "91020fa5", "alg-dht not at the end"},
		{"047f000001" + "060fa5" + "cd03", "quic-v1 not after udp"},
		{"047f000001" + "91020fa5" + "cd03cd03", "quic-v1 twice"},
		{"047f000001" + "91020fa5" + "cd03dd03", "ws after quic-v1"},
		{"047f000001" + "91020fa5" + "cd03" + "8480c001" + "22" + classicID, "alg-dht after quic-v1"},
		{"047f000001" + "91020fa5" + "cc03", "quic (0x01cc) is unknown"},
		{"0406" + strings.Repeat("0400000000", 103), "longer than 512 bytes"},
		{"047f000001060fa5" + "de03", "wss (0x01de) is unknown in binary"},
		{"047f000001060fa5" + "c003", "tls without ws"},
		{"047f000001060fa5" + "dd03dd03", "ws twice"},
		{"047f000001" + "c003dd03", "tls not after tcp"},
		{"047f000001060fa5" + "dd03e10300", "http-path empty"},
		{"047f000001060fa5" + "dd03e103022f61", "http-path with / at the start"},
		{"047f000001060fa5" + "dd03e103026125", "http-path with %"},
		{"047f000001060fa5" + "e1030161", "http-path without ws"},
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
