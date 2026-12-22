package alligator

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

// Multiaddr (SPEC 2): binary a sequence of (varint code, value); as text /name/value/…
// Only the subset from Phase 4 and the relay address (SPEC 10) are supported.

// Protocol codes (multicodec table; alg-relay from the range for private use).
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

// MaxMultiaddrLen is the largest allowed binary multiaddr in bytes.
const MaxMultiaddrLen = 512

// maxDNSLen is the largest length of a name in dns, dns4 and dns6.
const maxDNSLen = 253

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
		out = append(out, MaComponent{code, v})
	}
	return out, nil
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
	case MaAlgRelay:
		if _, err := ParsePeerID(v); err != nil {
			return maErr("alg-relay: %v", err)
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
		case MaTCP:
			sb.WriteString("/" + strconv.Itoa(int(binary.BigEndian.Uint16(c.Value))))
		case MaUnix:
			sb.Write(c.Value) // starts with "/"
		case MaAlgRelay:
			sb.WriteString("/" + PeerIDText(PeerID(c.Value)))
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
		p := maByName(parts[i])
		if p == nil {
			return nil, maErr("unknown protocol %q", parts[i])
		}
		var v []byte
		if p.code == MaUnix {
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
	case MaTCP:
		n, ok := decimal(s, 65535)
		if !ok {
			return nil, maErr("tcp: port %q", s)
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

// HappyEyeballsDelay is the offset between two connection attempts (SPEC 2).
const HappyEyeballsDelay = 250 * time.Millisecond

// RelayBase splits a relay address (13.3) into the address of the relay and its peer ID;
// ok is false for any other multiaddr or a relay that is not reached over tcp.
func RelayBase(b []byte) (base []byte, relay PeerID, ok bool) {
	cs, err := MultiaddrComponents(b)
	if err != nil || len(cs) != 3 || cs[2].Code != MaAlgRelay {
		return nil, "", false
	}
	for _, c := range cs[:2] {
		base = append(base, componentBytes(c)...)
	}
	if n, _, err := DialTarget(base); err != nil || n == "unix" {
		return nil, "", false
	}
	id, err := ParsePeerID(cs[2].Value)
	if err != nil {
		return nil, "", false
	}
	return base, id, true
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
	// Tokens presented to a relay (node.relay.connect, 13.3); without them the token refs
	// of the HELLO.
	Tokens []TokenBundle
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

// dialRelay connects over a relay: own connection to it with the tokens for it, then
// node.relay.connect and the inner handshake.
func dialRelay(ctx context.Context, base []byte, relay PeerID, cfg HandshakeConfig, local Hello, tokens []TokenBundle) (*SecureConn, error) {
	network, address, _ := DialTarget(base)
	toRelay := cfg
	toRelay.Remote = relay
	hello := Hello{Features: local.Features, TokenRefs: local.TokenRefs}
	if len(tokens) > 0 {
		hello.TokenRefs = TokenRefsOf(tokens)
	}
	sc, err := DialHello(ctx, network, address, toRelay, hello)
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

// DialAddrsWith is DialAddrs with settings, e.g. the tokens for relays.
func DialAddrsWith(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello, opts DialOptions) (*SecureConn, error) {
	delay := opts.Delay
	if delay == 0 {
		delay = HappyEyeballsDelay
	}
	type target struct {
		network, address string
		base             []byte
		relay            PeerID
	}
	var ts, relayed []target
	var firstErr error
	for _, a := range addrs {
		if base, relay, ok := RelayBase(a); ok {
			relayed = append(relayed, target{network: "relay", base: base, relay: relay})
			continue
		}
		n, ad, err := DialTarget(a)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		ts = append(ts, target{network: n, address: ad})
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
	start := func(t target) {
		go func() {
			var sc *SecureConn
			var err error
			if t.network == "relay" && opts.Relay != nil {
				sc, err = dialRelayVia(ctx, opts.Relay, t.base, t.relay, cfg, local)
			} else if t.network == "relay" {
				sc, err = dialRelay(ctx, t.base, t.relay, cfg, local, opts.Tokens)
			} else if t.network == "unix" {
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
