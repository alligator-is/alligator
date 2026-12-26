package alligator

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Multiaddr (SPEC 2): binary a sequence of (varint code, value); as text /name/value/…
// Only the subset from Phase 4, the relay address (SPEC 12.3), WebSocket (SPEC 3.1), the start
// contacts of the own DHT and /udp/<port>/quic-v1, which is read but not dialed, are supported.

// Protocol codes (multicodec table; alg-relay and alg-dht from the range for private use).
const (
	MaIP4 = 0x04
	// MaTCP is tcp: a 2-byte port, big endian.
	MaTCP = 0x06
	// MaIP6 is ip6: a 16-byte IPv6 address without zone.
	MaIP6 = 0x29
	// MaDNS is dns: a host name for IPv4 or IPv6.
	MaDNS = 0x35
	// MaDNS4 is dns4: a host name for IPv4 only.
	MaDNS4 = 0x36
	// MaDNS6 is dns6: a host name for IPv6 only.
	MaDNS6 = 0x37
	// MaUnix is unix: the path of the local transport, a Unix socket or a named pipe; only as the
	// last part.
	MaUnix = 0x0190
	// MaAlgRelay is alg-relay: the peer ID of a relay reached at the address before it (SPEC 12.3).
	MaAlgRelay = 0x300003
	// MaTLS is tls, without a value; only directly before ws.
	MaTLS = 0x01c0
	// MaWS is ws, WebSocket without a value (SPEC 3.1).
	MaWS = 0x01dd
	// MaHTTPPath is http-path: the path of the WebSocket URL; only directly after ws.
	MaHTTPPath = 0x01e1
	// MaUDP is udp: a 2-byte port, big endian; for the start contacts of the DHT and before quic-v1.
	MaUDP = 0x0111
	// MaAlgDHT is alg-dht: the peer ID of a server of the DHT; only as the last part, directly
	// after udp.
	MaAlgDHT = 0x300004
	// MaQUICV1 is quic-v1, without a value; only directly after udp. Such an address is valid but
	// not dialed here (SPEC 2).
	MaQUICV1 = 0x01cd
)

// maxHTTPPathLen is the largest length of the path in http-path (SPEC 2).
const maxHTTPPathLen = 256

// MaxMultiaddrLen is the largest allowed binary multiaddr in bytes.
const MaxMultiaddrLen = 512

// maxDNSLen is the largest length of a name in dns, dns4 and dns6.
const maxDNSLen = 253

// ErrMultiaddr: a multiaddr that breaks the rules of SPEC 2, in binary or text form; the wrapped
// message names the reason.
var ErrMultiaddr = errors.New("alligator: invalid multiaddr")

func maErr(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrMultiaddr, fmt.Sprintf(format, a...))
}

type maProto struct {
	code uint64
	name string
	size int // fixed length in bytes, -1 = with length prefix
}

var maProtos = []maProto{
	{MaIP4, "ip4", 4}, {MaTCP, "tcp", 2}, {MaIP6, "ip6", 16},
	{MaDNS, "dns", -1}, {MaDNS4, "dns4", -1}, {MaDNS6, "dns6", -1},
	{MaUnix, "unix", -1}, {MaAlgRelay, "alg-relay", -1},
	{MaTLS, "tls", 0}, {MaWS, "ws", 0}, {MaHTTPPath, "http-path", -1},
	{MaUDP, "udp", 2}, {MaAlgDHT, "alg-dht", -1}, {MaQUICV1, "quic-v1", 0},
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

// MaComponent is a part of a multiaddr: code and raw value.
type MaComponent struct {
	Code  uint64
	Value []byte
}

// readUvarint reads a minimally encoded unsigned varint (at most 9 bytes).
func readUvarint(b []byte) (uint64, int, error) {
	var v uint64
	for i := 0; i < len(b) && i < 9; i++ {
		v |= uint64(b[i]&0x7f) << (7 * i)
		if b[i]&0x80 == 0 {
			if i > 0 && b[i] == 0 {
				return 0, 0, maErr("varint not minimal")
			}
			return v, i + 1, nil
		}
	}
	return 0, 0, maErr("varint truncated")
}

// MultiaddrComponents splits and checks a binary multiaddr.
func MultiaddrComponents(b []byte) ([]MaComponent, error) {
	if len(b) == 0 {
		return nil, maErr("empty")
	}
	if len(b) > MaxMultiaddrLen {
		return nil, maErr("longer than %d bytes", MaxMultiaddrLen)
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
			return nil, maErr("unknown code 0x%x", code)
		}
		size := p.size
		if size < 0 {
			l, n, err := readUvarint(b[i:])
			if err != nil {
				return nil, err
			}
			i += n
			if l > uint64(len(b)-i) {
				return nil, maErr("%s: value truncated", p.name)
			}
			size = int(l)
		} else if size > len(b)-i {
			return nil, maErr("%s: value truncated", p.name)
		}
		v := b[i : i+size]
		i += size
		if err := checkMaValue(p, v); err != nil {
			return nil, err
		}
		if len(out) > 0 && out[len(out)-1].Code == MaUnix {
			return nil, maErr("unix must be at the end")
		}
		if err := checkMaOrder(out, code); err != nil {
			return nil, err
		}
		out = append(out, MaComponent{code, v})
	}
	if out[len(out)-1].Code == MaTLS {
		return nil, maErr("tls only directly before ws")
	}
	return out, nil
}

// CheckPeerAddr checks an address under which a peer names itself, in records, tickets and
// invitations: a multiaddr without alg-dht and with udp only directly before quic-v1; the others
// only name start contacts of the DHT.
func CheckPeerAddr(b []byte) error {
	cs, err := MultiaddrComponents(b)
	if err != nil {
		return err
	}
	for i, c := range cs {
		quic := i+1 < len(cs) && cs[i+1].Code == MaQUICV1
		if c.Code == MaAlgDHT || c.Code == MaUDP && !quic {
			return maErr("%s is not an address of a peer", maByCode(c.Code).name)
		}
	}
	return nil
}

// isQUICAddr: a multiaddr that names quic-v1, valid for others (SPEC 2); this library cannot listen
// there.
func isQUICAddr(b []byte) bool {
	cs, err := MultiaddrComponents(b)
	return err == nil && slices.ContainsFunc(cs, func(c MaComponent) bool { return c.Code == MaQUICV1 })
}

// checkMaOrder: tls only directly after tcp and before ws, ws only directly after tcp or
// tls, http-path only directly after ws, each at most once; alg-dht only directly after udp and
// at the end; quic-v1 only directly after udp, and after it at most one alg-relay (SPEC 2).
func checkMaOrder(before []MaComponent, code uint64) error {
	prev := uint64(0)
	if len(before) > 0 {
		prev = before[len(before)-1].Code
	}
	if prev == MaTLS && code != MaWS {
		return maErr("tls only directly before ws")
	}
	if prev == MaAlgDHT {
		return maErr("alg-dht must be at the end")
	}
	switch code {
	case MaTLS, MaWS, MaHTTPPath:
		for _, c := range before {
			if c.Code == code {
				return maErr("%s twice", maByCode(code).name)
			}
		}
	}
	switch {
	case code == MaTLS && prev != MaTCP:
		return maErr("tls only directly after tcp")
	case code == MaWS && prev != MaTCP && prev != MaTLS:
		return maErr("ws only directly after tcp or tls")
	case code == MaHTTPPath && prev != MaWS:
		return maErr("http-path only directly after ws")
	case (code == MaAlgDHT || code == MaQUICV1) && prev != MaUDP:
		return maErr("%s only directly after udp", maByCode(code).name)
	}
	quic := slices.ContainsFunc(before, func(c MaComponent) bool { return c.Code == MaQUICV1 })
	if quic && !(prev == MaQUICV1 && code == MaAlgRelay) {
		return maErr("after quic-v1 only alg-relay")
	}
	return nil
}

// isHTTPPath: 1 to 256 bytes of A–Z a–z 0–9 - . _ ~ /, no / at the start or end, no //, no
// segments . and .. (SPEC 2).
func isHTTPPath(v []byte) bool {
	if len(v) == 0 || len(v) > maxHTTPPathLen {
		return false
	}
	for _, c := range v {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-._~/", c) >= 0) {
			return false
		}
	}
	for _, seg := range strings.Split(string(v), "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

func checkMaValue(p *maProto, v []byte) error {
	switch p.code {
	case MaDNS, MaDNS4, MaDNS6:
		if !isDNSName(v) {
			return maErr("%s: not a DNS name (labels of letters, digits and -, at most %d characters)", p.name, maxDNSLen)
		}
	case MaUnix:
		if len(v) < 2 || v[0] != '/' || !utf8.Valid(v) || strings.IndexByte(string(v), 0) >= 0 {
			return maErr("unix: invalid path")
		}
	case MaAlgRelay, MaAlgDHT:
		if _, err := ParsePeerID(v); err != nil {
			return maErr("%s: %v", p.name, err)
		}
	case MaHTTPPath:
		if !isHTTPPath(v) {
			return maErr("http-path: invalid path")
		}
	}
	return nil
}

// isDNSName: 1 to 253 characters, labels with 1 to 63 characters of letters, digits and
// "-", not at the start or end of a label (LDH, RFC 1123).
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

// MultiaddrText returns the canonical text form of a binary multiaddr.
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
		case MaTCP, MaUDP:
			sb.WriteString("/" + strconv.Itoa(int(binary.BigEndian.Uint16(c.Value))))
		case MaUnix:
			sb.Write(c.Value) // starts with "/"
		case MaAlgRelay, MaAlgDHT:
			sb.WriteString("/" + PeerIDText(PeerID(c.Value)))
		case MaTLS, MaWS, MaQUICV1:
			// no value
		case MaHTTPPath:
			sb.WriteString("/" + strings.ReplaceAll(string(c.Value), "/", "%2F"))
		default:
			sb.WriteString("/")
			sb.Write(c.Value)
		}
	}
	return sb.String(), nil
}

// ParseMultiaddr reads the text form and returns the binary form.
func ParseMultiaddr(s string) ([]byte, error) {
	if !strings.HasPrefix(s, "/") {
		return nil, maErr("must start with /")
	}
	parts := strings.Split(s[1:], "/")
	var out []byte
	for i := 0; i < len(parts); i++ {
		if parts[i] == "wss" { // short form of /tls/ws (SPEC 2)
			out = binary.AppendUvarint(out, MaTLS)
			out = binary.AppendUvarint(out, MaWS)
			continue
		}
		p := maByName(parts[i])
		if p == nil {
			return nil, maErr("unknown protocol %q", parts[i])
		}
		var v []byte
		if p.size == 0 {
			// no value
		} else if p.code == MaUnix {
			v = []byte("/" + strings.Join(parts[i+1:], "/"))
			i = len(parts)
		} else {
			if i+1 >= len(parts) {
				return nil, maErr("%s: value missing", p.name)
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
	case MaTCP, MaUDP:
		n, ok := decimal(s, 65535)
		if !ok {
			return nil, maErr("%s: port %q", p.name, s)
		}
		return binary.BigEndian.AppendUint16(nil, uint16(n)), nil
	case MaAlgRelay, MaAlgDHT:
		id, err := ParsePeerIDText(s)
		if err != nil {
			return nil, maErr("%s: %v", p.name, err)
		}
		return []byte(id), nil
	case MaHTTPPath:
		// "/" is written as %2F (also %2f); no other escape
		v := strings.ReplaceAll(strings.ReplaceAll(s, "%2F", "/"), "%2f", "/")
		if strings.Contains(v, "%") {
			return nil, maErr("http-path: only %%2F is allowed as escape")
		}
		return []byte(v), nil
	}
	return []byte(s), nil
}

// decimal reads a decimal number without sign and without leading zeros.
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

// isPipePath: is this a named pipe of this machine, \\.\pipe\<name>? Any other path that begins with two
// slashes leads to another machine, and Windows signs in there with the account of the user.
func isPipePath(p string) bool {
	const pre = `\\.\pipe\`
	return len(p) > len(pre) && strings.EqualFold(p[:len(pre)], pre) && !strings.ContainsAny(p[len(pre):], `\/`)
}

// DialTarget says how a multiaddr is dialed: network is "tcp", "tcp4", "tcp6"
// or "unix" (local transport); address is "host:port" or the path. Dialable in
// Phase 4 are only <ip4|ip6|dns|dns4|dns6>/tcp and unix.
func DialTarget(b []byte) (network, address string, err error) {
	cs, err := MultiaddrComponents(b)
	if err != nil {
		return "", "", err
	}
	if len(cs) == 1 && cs[0].Code == MaUnix {
		p := string(cs[0].Value)
		if strings.HasPrefix(p, `/\\`) {
			p = p[1:] // named pipe on Windows: /\\.\pipe\…
		}
		if len(p) > 1 && strings.Trim(p[:2], `\/`) == "" && !isPipePath(p) {
			return "", "", maErr("not dialable")
		}
		return "unix", p, nil
	}
	if len(cs) != 2 || cs[1].Code != MaTCP {
		return "", "", maErr("not dialable")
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
	return "", "", maErr("not dialable")
}

// WSTarget is a WebSocket address (SPEC 3.1): where the TCP connection goes and the URL
// for the upgrade.
type WSTarget struct {
	// Network is "tcp", "tcp4" or "tcp6" (dns4 and dns6 resolve one family only).
	Network string
	// Address is "host:port" for the TCP connection.
	Address string
	// TLS: /tls/ws (wss), otherwise /ws.
	TLS bool
	// Host is the name or IP for Host and SNI (IPv6 without brackets).
	Host string
	// Path starts with "/".
	Path string
	// URL is ws://… or wss://…, port always written out.
	URL string
}

// WebSocketTarget says how a WebSocket address <ip4|ip6|dns|dns4|dns6>/tcp/<port>/[tls/]ws[/http-path/<p>]
// is dialed (SPEC 2, 3.1); an error for any other multiaddr.
func WebSocketTarget(b []byte) (WSTarget, error) {
	cs, err := MultiaddrComponents(b)
	if err != nil {
		return WSTarget{}, err
	}
	var t WSTarget
	i := 2
	if len(cs) < 3 || cs[1].Code != MaTCP {
		return t, maErr("not a WebSocket address")
	}
	if cs[i].Code == MaTLS {
		t.TLS = true
		i++
	}
	if i >= len(cs) || cs[i].Code != MaWS {
		return t, maErr("not a WebSocket address")
	}
	i++
	t.Path = "/"
	if i < len(cs) && cs[i].Code == MaHTTPPath {
		t.Path = "/" + string(cs[i].Value)
		i++
	}
	if i != len(cs) {
		return t, maErr("not a WebSocket address")
	}
	port := strconv.Itoa(int(binary.BigEndian.Uint16(cs[1].Value)))
	urlHost := ""
	switch cs[0].Code {
	case MaIP4, MaIP6:
		a, _ := netip.AddrFromSlice(cs[0].Value)
		t.Network, t.Host = "tcp", a.String()
	case MaDNS:
		t.Network, t.Host = "tcp", string(cs[0].Value)
	case MaDNS4:
		t.Network, t.Host = "tcp4", string(cs[0].Value)
	case MaDNS6:
		t.Network, t.Host = "tcp6", string(cs[0].Value)
	default:
		return WSTarget{}, maErr("not a WebSocket address")
	}
	t.Address = net.JoinHostPort(t.Host, port)
	urlHost = t.Address
	scheme := "ws"
	if t.TLS {
		scheme = "wss"
	}
	t.URL = scheme + "://" + urlHost + t.Path
	return t, nil
}

// HappyEyeballsDelay is the offset between two connection attempts (SPEC 2).
const HappyEyeballsDelay = 250 * time.Millisecond

// RelayBase splits a relay address (12.3) into the address of the relay and its peer ID;
// ok is false for any other multiaddr or a relay that is not reached over tcp or WebSocket.
func RelayBase(b []byte) (base []byte, relay PeerID, ok bool) {
	cs, err := MultiaddrComponents(b)
	if err != nil || len(cs) < 3 || cs[len(cs)-1].Code != MaAlgRelay {
		return nil, "", false
	}
	last := cs[len(cs)-1]
	for _, c := range cs[:len(cs)-1] {
		base = append(base, componentBytes(c)...)
	}
	if n, _, err := DialTarget(base); err != nil || n == "unix" {
		if _, err := WebSocketTarget(base); err != nil {
			return nil, "", false
		}
	}
	id, err := ParsePeerID(last.Value)
	if err != nil {
		return nil, "", false
	}
	return base, id, true
}

// dialFault: why an address cannot be dialed, neither directly nor over a relay; nil if it can.
func dialFault(b []byte) error {
	if _, _, ok := RelayBase(b); ok {
		return nil
	}
	_, err := addrDialer(b)
	return err
}

func componentBytes(c MaComponent) []byte {
	out := binary.AppendUvarint(nil, c.Code)
	if p := maByCode(c.Code); p != nil && p.size < 0 {
		out = binary.AppendUvarint(out, uint64(len(c.Value)))
	}
	return append(out, c.Value...)
}

// DialOptions are settings for DialAddrsWith.
type DialOptions struct {
	// Delay between two attempts (Happy Eyeballs); 0 means HappyEyeballsDelay.
	Delay time.Duration
	// Tokens presented to a relay (node.relay.connect, 12.3); without them the token refs
	// of the HELLO.
	Tokens []TokenBundle
	// TokensFor, if set, gives the tokens for the relay by its peer ID and replaces Tokens:
	// the relay gets its own choice, not that for the target (SPEC 8.7, PLANUNG EL26).
	TokensFor func(PeerID) []TokenBundle
	// Proxy as `proxy` in node.json (3.1): nil = from the environment, false = none, a
	// string = that URL.
	Proxy any
	// Relay gives a connection to a relay for an address over it (PLANUNG VM6c), e.g. an
	// open one of the node; release runs when the inner connection ends or the attempt
	// fails. Without it every attempt opens its own connection to the relay.
	Relay func(ctx context.Context, base []byte, relay PeerID) (conn *RPCConn, release func(), err error)
}

// DialAddrs connects to cfg.Remote over a list of multiaddrs: attempt i starts
// 250 ms after attempt i−1, or immediately if all earlier ones have failed.
// The first complete handshake (with HELLO) wins, the others are closed.
// Non-dialable addresses are skipped; addresses over a relay come after the direct ones
// (PLANUNG U7).
func DialAddrs(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return DialAddrsWith(ctx, addrs, cfg, local, DialOptions{})
}

func dialAddrs(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello, delay time.Duration) (*SecureConn, error) {
	return DialAddrsWith(ctx, addrs, cfg, local, DialOptions{Delay: delay})
}

// addrDialer says how a direct multiaddr is opened: TCP, the local transport or
// WebSocket (SPEC 2, 3.1); an error if it is not dialable.
func addrDialer(b []byte) (dialFunc, error) {
	return addrDialerVia(b, nil)
}

// addrDialerVia is addrDialer with a proxy setting for TCP and WebSocket (3.1).
func addrDialerVia(b []byte, proxy any) (dialFunc, error) {
	if t, err := WebSocketTarget(b); err == nil {
		return func(ctx context.Context) (net.Conn, error) { return DialWS(ctx, t, WSDialOptions{Proxy: proxy}) }, nil
	}
	network, address, err := DialTarget(b)
	if err != nil {
		return nil, err
	}
	if network == "unix" {
		return func(ctx context.Context) (net.Conn, error) { return DialLocal(ctx, address) }, nil
	}
	return func(ctx context.Context) (net.Conn, error) {
		return dialTCPVia(ctx, proxy, network, address, false)
	}, nil
}

// DialHelloAddr is DialHello to a direct multiaddr: TCP, local transport or WebSocket.
func DialHelloAddr(ctx context.Context, b []byte, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return DialHelloAddrVia(ctx, b, cfg, local, nil)
}

// DialHelloAddrVia is DialHelloAddr with a proxy setting as in DialOptions.
func DialHelloAddrVia(ctx context.Context, b []byte, cfg HandshakeConfig, local Hello, proxy any) (*SecureConn, error) {
	dial, err := addrDialerVia(b, proxy)
	if err != nil {
		return nil, err
	}
	return dialHelloWith(ctx, dial, cfg, local)
}

// dialRelay connects over a relay: own connection to it with the tokens for it, then
// node.relay.connect and the inner handshake.
func dialRelay(ctx context.Context, base []byte, relay PeerID, cfg HandshakeConfig, local Hello, opts DialOptions) (*SecureConn, error) {
	toRelay := cfg
	toRelay.Remote = relay
	tokens := opts.Tokens
	hello := Hello{Features: local.Features, TokenRefs: local.TokenRefs}
	if opts.TokensFor != nil {
		// the own tokens for the relay, also when there are none (PLANUNG EL26)
		tokens = opts.TokensFor(relay)
		hello.TokenRefs = TokenRefsOf(tokens)
	} else if len(tokens) > 0 {
		hello.TokenRefs = TokenRefsOf(tokens)
	}
	sc, err := DialHelloAddrVia(ctx, base, toRelay, hello, opts.Proxy)
	if err != nil {
		return nil, err
	}
	return RelayConnectOwned(ctx, ServeRPC(sc, nil, RPCConfig{Tokens: tokens}), cfg, local)
}

// dialRelayVia: over a connection to the relay that get gives (VM6c); it stays when the inner
// one ends.
func dialRelayVia(ctx context.Context, get func(context.Context, []byte, PeerID) (*RPCConn, func(), error), base []byte, relay PeerID, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	conn, release, err := get(ctx, base, relay)
	if err != nil {
		return nil, err
	}
	return relayConnectThen(ctx, conn, cfg, local, release)
}

// dialAttempt is one attempt for an address: direct up to the handshake with HELLO, or over
// a relay (with opts.Relay over a connection the node gives). An error for an address that
// cannot be dialed.
func dialAttempt(a []byte, cfg HandshakeConfig, local Hello, opts DialOptions) (func(context.Context) (*SecureConn, error), error) {
	if base, relay, ok := RelayBase(a); ok {
		if opts.Relay != nil {
			return func(ctx context.Context) (*SecureConn, error) {
				return dialRelayVia(ctx, opts.Relay, base, relay, cfg, local)
			}, nil
		}
		return func(ctx context.Context) (*SecureConn, error) {
			return dialRelay(ctx, base, relay, cfg, local, opts)
		}, nil
	}
	if _, err := addrDialer(a); err != nil {
		return nil, err
	}
	return func(ctx context.Context) (*SecureConn, error) {
		return DialHelloAddrVia(ctx, a, cfg, local, opts.Proxy)
	}, nil
}

// DialAddrsWith is DialAddrs with settings, e.g. the tokens for relays.
func DialAddrsWith(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello, opts DialOptions) (*SecureConn, error) {
	delay := opts.Delay
	if delay == 0 {
		delay = HappyEyeballsDelay
	}
	type attempt = func(context.Context) (*SecureConn, error)
	var ts, relayed []attempt
	var firstErr error
	for _, a := range addrs {
		at, err := dialAttempt(a, cfg, local, opts)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if _, _, ok := RelayBase(a); ok {
			relayed = append(relayed, at)
		} else {
			ts = append(ts, at)
		}
	}
	ts = append(ts, relayed...) // direct addresses first
	if len(ts) == 0 {
		if firstErr == nil {
			firstErr = maErr("no address")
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
	start := func(at attempt) {
		go func() {
			sc, err := at(ctx)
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
				// close later winners
				go func(n int) {
					for range n {
						if x := <-results; x.err == nil {
							x.sc.Conn.Close()
						}
					}
				}(running)
				return r.sc, nil
			}
			lastErr = tellingError(lastErr, r.err)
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
