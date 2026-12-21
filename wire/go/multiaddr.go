package wire

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Multiaddr (SPEC 2): binär eine Folge von (varint Code, Wert); im Text /name/wert/…
// Unterstützt wird nur die Teilmenge aus Phase 4 und die Relay-Adresse (SPEC 10).

// Protokollcodes (Multicodec-Tabelle; alg-relay aus dem Bereich für private Nutzung).
const (
	MaIP4      = 0x04
	MaTCP      = 0x06
	MaIP6      = 0x29
	MaDNS      = 0x35
	MaDNS4     = 0x36
	MaDNS6     = 0x37
	MaUnix     = 0x0190
	MaAlgRelay = 0x300003
)

// MaxMultiaddrLen ist die größte erlaubte binäre Multiaddr in Byte.
const MaxMultiaddrLen = 512

// maxDNSLen ist die größte Länge eines Namens in dns, dns4 und dns6.
const maxDNSLen = 253

var ErrMultiaddr = errors.New("wire: ungültige Multiaddr")

func maErr(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrMultiaddr, fmt.Sprintf(format, a...))
}

type maProto struct {
	code uint64
	name string
	size int // feste Länge in Byte, -1 = mit Längenpräfix
}

var maProtos = []maProto{
	{MaIP4, "ip4", 4}, {MaTCP, "tcp", 2}, {MaIP6, "ip6", 16},
	{MaDNS, "dns", -1}, {MaDNS4, "dns4", -1}, {MaDNS6, "dns6", -1},
	{MaUnix, "unix", -1}, {MaAlgRelay, "alg-relay", -1},
}

func maByCode(c uint64) *maProto {
	for i := range maProtos {
		if maProtos[i].code == c {
			return &maProtos[i]
		}
	}
	return nil
}

func maByName(n string) *maProto {
	for i := range maProtos {
		if maProtos[i].name == n {
			return &maProtos[i]
		}
	}
	return nil
}

// MaComponent ist ein Teil einer Multiaddr: Code und roher Wert.
type MaComponent struct {
	Code  uint64
	Value []byte
}

// readUvarint liest ein minimal kodiertes unsigned varint (höchstens 9 Byte).
func readUvarint(b []byte) (uint64, int, error) {
	var v uint64
	for i := 0; i < len(b) && i < 9; i++ {
		v |= uint64(b[i]&0x7f) << (7 * i)
		if b[i]&0x80 == 0 {
			if i > 0 && b[i] == 0 {
				return 0, 0, maErr("varint nicht minimal")
			}
			return v, i + 1, nil
		}
	}
	return 0, 0, maErr("varint abgeschnitten")
}

// MultiaddrComponents zerlegt und prüft eine binäre Multiaddr.
func MultiaddrComponents(b []byte) ([]MaComponent, error) {
	if len(b) == 0 {
		return nil, maErr("leer")
	}
	if len(b) > MaxMultiaddrLen {
		return nil, maErr("länger als %d Byte", MaxMultiaddrLen)
	}
	var out []MaComponent
	for i := 0; i < len(b); {
		code, n, err := readUvarint(b[i:])
		if err != nil {
			return nil, err
		}
		i += n
		p := maByCode(code)
		if p == nil {
			return nil, maErr("unbekannter Code 0x%x", code)
		}
		size := p.size
		if size < 0 {
			l, n, err := readUvarint(b[i:])
			if err != nil {
				return nil, err
			}
			i += n
			if l > uint64(len(b)-i) {
				return nil, maErr("%s: Wert abgeschnitten", p.name)
			}
			size = int(l)
		} else if size > len(b)-i {
			return nil, maErr("%s: Wert abgeschnitten", p.name)
		}
		v := b[i : i+size]
		i += size
		if err := checkMaValue(p, v); err != nil {
			return nil, err
		}
		if len(out) > 0 && out[len(out)-1].Code == MaUnix {
			return nil, maErr("unix muss am Ende stehen")
		}
		out = append(out, MaComponent{code, v})
	}
	return out, nil
}

func checkMaValue(p *maProto, v []byte) error {
	switch p.code {
	case MaDNS, MaDNS4, MaDNS6:
		if !isDNSName(v) {
			return maErr("%s: kein DNS-Name (Labels aus Buchstaben, Ziffern und -, höchstens %d Zeichen)", p.name, maxDNSLen)
		}
	case MaUnix:
		if len(v) < 2 || v[0] != '/' || !utf8.Valid(v) || strings.IndexByte(string(v), 0) >= 0 {
			return maErr("unix: Pfad ungültig")
		}
	case MaAlgRelay:
		if _, err := ParsePeerID(v); err != nil {
			return maErr("alg-relay: %v", err)
		}
	}
	return nil
}

// isDNSName: 1 bis 253 Zeichen, Labels mit 1 bis 63 Zeichen aus Buchstaben, Ziffern und
// "-", nicht am Anfang oder Ende eines Labels (LDH, RFC 1123).
func isDNSName(v []byte) bool {
	if len(v) == 0 || len(v) > maxDNSLen {
		return false
	}
	for _, l := range strings.Split(string(v), ".") {
		if len(l) == 0 || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
			return false
		}
		for _, c := range []byte(l) {
			if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-') {
				return false
			}
		}
	}
	return true
}

// MultiaddrText gibt die kanonische Textform einer binären Multiaddr.
func MultiaddrText(b []byte) (string, error) {
	cs, err := MultiaddrComponents(b)
	if err != nil {
		return "", err
	}
	var sb strings.Builder
	for _, c := range cs {
		p := maByCode(c.Code)
		sb.WriteString("/" + p.name)
		switch c.Code {
		case MaIP4, MaIP6:
			a, _ := netip.AddrFromSlice(c.Value)
			sb.WriteString("/" + a.String())
		case MaTCP:
			sb.WriteString("/" + strconv.Itoa(int(binary.BigEndian.Uint16(c.Value))))
		case MaUnix:
			sb.Write(c.Value) // beginnt mit "/"
		case MaAlgRelay:
			sb.WriteString("/" + PeerIDText(PeerID(c.Value)))
		default:
			sb.WriteString("/")
			sb.Write(c.Value)
		}
	}
	return sb.String(), nil
}

// ParseMultiaddr liest die Textform und gibt die binäre Form.
func ParseMultiaddr(s string) ([]byte, error) {
	if !strings.HasPrefix(s, "/") {
		return nil, maErr("muss mit / beginnen")
	}
	parts := strings.Split(s[1:], "/")
	var out []byte
	for i := 0; i < len(parts); i++ {
		p := maByName(parts[i])
		if p == nil {
			return nil, maErr("unbekanntes Protokoll %q", parts[i])
		}
		var v []byte
		if p.code == MaUnix {
			v = []byte("/" + strings.Join(parts[i+1:], "/"))
			i = len(parts)
		} else {
			if i+1 >= len(parts) {
				return nil, maErr("%s: Wert fehlt", p.name)
			}
			i++
			var err error
			if v, err = maTextValue(p, parts[i]); err != nil {
				return nil, err
			}
		}
		out = binary.AppendUvarint(out, p.code)
		if p.size < 0 {
			out = binary.AppendUvarint(out, uint64(len(v)))
		}
		out = append(out, v...)
	}
	if _, err := MultiaddrComponents(out); err != nil {
		return nil, err
	}
	return out, nil
}

func maTextValue(p *maProto, s string) ([]byte, error) {
	switch p.code {
	case MaIP4:
		f := strings.Split(s, ".")
		if len(f) != 4 {
			return nil, maErr("ip4: %q", s)
		}
		v := make([]byte, 4)
		for i, x := range f {
			n, ok := decimal(x, 255)
			if !ok {
				return nil, maErr("ip4: %q", s)
			}
			v[i] = byte(n)
		}
		return v, nil
	case MaIP6:
		a, err := netip.ParseAddr(s)
		if err != nil || !a.Is6() || a.Zone() != "" {
			return nil, maErr("ip6: %q", s)
		}
		v := a.As16()
		return v[:], nil
	case MaTCP:
		n, ok := decimal(s, 65535)
		if !ok {
			return nil, maErr("tcp: Port %q", s)
		}
		return binary.BigEndian.AppendUint16(nil, uint16(n)), nil
	case MaAlgRelay:
		id, err := ParsePeerIDText(s)
		if err != nil {
			return nil, maErr("alg-relay: %v", err)
		}
		return []byte(id), nil
	}
	return []byte(s), nil
}

// decimal liest eine Dezimalzahl ohne Vorzeichen und ohne führende Nullen.
func decimal(s string, max int) (int, bool) {
	if s == "" || len(s) > 5 || (len(s) > 1 && s[0] == '0') {
		return 0, false
	}
	n := 0
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int(c-'0')
	}
	return n, n <= max
}

// DialTarget sagt, wie eine Multiaddr gewählt wird: network ist "tcp", "tcp4", "tcp6"
// oder "unix" (lokaler Transport); address ist "host:port" bzw. der Pfad. Wählbar sind
// in Phase 4 nur <ip4|ip6|dns|dns4|dns6>/tcp und unix.
func DialTarget(b []byte) (network, address string, err error) {
	cs, err := MultiaddrComponents(b)
	if err != nil {
		return "", "", err
	}
	if len(cs) == 1 && cs[0].Code == MaUnix {
		p := string(cs[0].Value)
		if strings.HasPrefix(p, `/\\`) {
			p = p[1:] // Named Pipe unter Windows: /\\.\pipe\…
		}
		return "unix", p, nil
	}
	if len(cs) != 2 || cs[1].Code != MaTCP {
		return "", "", maErr("nicht wählbar")
	}
	port := strconv.Itoa(int(binary.BigEndian.Uint16(cs[1].Value)))
	switch cs[0].Code {
	case MaIP4, MaIP6:
		a, _ := netip.AddrFromSlice(cs[0].Value)
		return "tcp", net.JoinHostPort(a.String(), port), nil
	case MaDNS:
		return "tcp", net.JoinHostPort(string(cs[0].Value), port), nil
	case MaDNS4:
		return "tcp4", net.JoinHostPort(string(cs[0].Value), port), nil
	case MaDNS6:
		return "tcp6", net.JoinHostPort(string(cs[0].Value), port), nil
	}
	return "", "", maErr("nicht wählbar")
}

// HappyEyeballsDelay ist der Versatz zwischen zwei Verbindungsversuchen (SPEC 2).
const HappyEyeballsDelay = 250 * time.Millisecond

// DialAddrs verbindet sich mit cfg.Remote über eine Liste von Multiaddrs: Versuch i
// beginnt 250 ms nach Versuch i−1 oder sofort, wenn alle früheren gescheitert sind.
// Der erste vollständige Handshake (mit HELLO) gewinnt, die anderen werden geschlossen.
// Nicht wählbare Adressen werden übersprungen.
func DialAddrs(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return dialAddrs(ctx, addrs, cfg, local, HappyEyeballsDelay)
}

func dialAddrs(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello, delay time.Duration) (*SecureConn, error) {
	type target struct{ network, address string }
	var ts []target
	var firstErr error
	for _, a := range addrs {
		n, ad, err := DialTarget(a)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		ts = append(ts, target{n, ad})
	}
	if len(ts) == 0 {
		if firstErr == nil {
			firstErr = maErr("keine Adresse")
		}
		return nil, firstErr
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		sc  *SecureConn
		err error
	}
	results := make(chan result, len(ts))
	start := func(t target) {
		go func() {
			var sc *SecureConn
			var err error
			if t.network == "unix" {
				sc, err = DialHelloLocal(ctx, t.address, cfg, local)
			} else {
				sc, err = DialHello(ctx, t.network, t.address, cfg, local)
			}
			results <- result{sc, err}
		}()
	}
	next, running := 0, 0
	timer := time.NewTimer(0)
	defer timer.Stop()
	var lastErr error
	for {
		select {
		case <-timer.C:
			if next < len(ts) {
				start(ts[next])
				next++
				running++
				timer.Reset(delay)
			}
		case r := <-results:
			running--
			if r.err == nil {
				cancel()
				// spätere Gewinner schließen
				go func(n int) {
					for range n {
						if x := <-results; x.err == nil {
							x.sc.Conn.Close()
						}
					}
				}(running)
				return r.sc, nil
			}
			lastErr = r.err
			if next < len(ts) {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(0)
			} else if running == 0 {
				return nil, lastErr
			}
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}
