package alligator

// Dialing over QUIC (SPEC 2, 3.2, 12.1, PLANUNG QU4k, QU4l): the addresses, the order against TCP on the
// same IP address, and an attempt. Same behaviour as rust/src/quic_dial.rs; TypeScript skips these
// addresses.

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strconv"
)

// QUICDialing is what it takes to dial over QUIC.
type QUICDialing struct {
	// From gives the endpoint to dial an IP address from.
	From func(to netip.AddrPort) (*QUICEndpoint, error)
	// TCPFirst: on the same IP address TCP and WebSocket begin and QUIC follows, because it did not get
	// through to this peer lately.
	TCPFirst bool
	// Blocked, if set, is told when TCP or WebSocket has won although QUIC had begun before on the same
	// IP address.
	Blocked func()
}

// QUICTarget says how <ip4|ip6|dns|dns4|dns6>/udp/<port>/quic-v1 is dialed: network is "udp", "udp4" or
// "udp6", address is "host:port"; an error for any other multiaddr.
func QUICTarget(b []byte) (network, address string, err error) {
	cs, err := MultiaddrComponents(b)
	if err != nil {
		return "", "", err
	}
	if len(cs) != 3 || cs[1].Code != MaUDP || cs[2].Code != MaQUICV1 {
		return "", "", maErr("not a QUIC address")
	}
	port := strconv.Itoa(int(cs[1].Value[0])<<8 | int(cs[1].Value[1]))
	switch cs[0].Code {
	case MaIP4, MaIP6:
		a, _ := netip.AddrFromSlice(cs[0].Value)
		return "udp", net.JoinHostPort(a.String(), port), nil
	case MaDNS:
		return "udp", net.JoinHostPort(string(cs[0].Value), port), nil
	case MaDNS4:
		return "udp4", net.JoinHostPort(string(cs[0].Value), port), nil
	case MaDNS6:
		return "udp6", net.JoinHostPort(string(cs[0].Value), port), nil
	}
	return "", "", maErr("not a QUIC address")
}

// quicMultiaddr is the multiaddr of a UDP address (IPv4 in IPv6 as ip4).
func quicMultiaddr(a netip.AddrPort) []byte {
	ip := a.Addr().Unmap()
	proto := "ip4"
	if ip.Is6() {
		proto = "ip6"
	}
	b, err := ParseMultiaddr(fmt.Sprintf("/%s/%s/udp/%d/quic-v1", proto, ip.WithZone(""), a.Port()))
	if err != nil {
		panic(err)
	}
	return b
}

// quicFault: why address ("host:port") cannot be dialed over QUIC with opts; nil if it can. A proxy
// (3.1) only takes TCP, and going past it would show the target what it is there to hide.
func quicFault(address string, opts DialOptions) error {
	if opts.QUIC == nil {
		return maErr("not dialable without QUIC")
	}
	host, p, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	port, _ := strconv.Atoi(p)
	if ProxyFor(opts.Proxy, host, port, false) != "" {
		return maErr("QUIC does not go through a proxy")
	}
	return nil
}

// sameHost: do two multiaddrs begin with the same IP address or name?
func sameHost(a, b []byte) bool {
	x, err1 := MultiaddrComponents(a)
	y, err2 := MultiaddrComponents(b)
	return err1 == nil && err2 == nil && len(x) > 0 && len(y) > 0 && x[0].Code == y[0].Code && bytes.Equal(x[0].Value, y[0].Value)
}

// placeAddr puts a behind the others; only on the same IP address or name QUIC comes before TCP and
// WebSocket, or after them with TCPFirst (12.1).
func placeAddr(list [][]byte, a []byte, q *QUICDialing) [][]byte {
	tcpFirst := q != nil && q.TCPFirst
	if isQUICAddr(a) != tcpFirst { // of the kind that begins
		i := slices.IndexFunc(list, func(x []byte) bool { return isQUICAddr(x) == tcpFirst && sameHost(a, x) })
		if i >= 0 {
			return slices.Insert(list, i, a)
		}
	}
	return append(list, a)
}

// quicWon looks at the end of a race: did TCP or WebSocket win at winner although QUIC had begun before
// on the same IP address? Over a relay the connection to the relay finds that out itself.
func quicWon(q *QUICDialing, before [][]byte, winner []byte) {
	if q == nil || q.Blocked == nil || isQUICAddr(winner) {
		return
	}
	if _, _, relay := RelayBase(winner); relay {
		return
	}
	if slices.ContainsFunc(before, func(x []byte) bool {
		_, _, err := QUICTarget(x)
		return err == nil && sameHost(x, winner)
	}) {
		q.Blocked()
	}
}

// dialQUICAddr dials "host:port" up to the HELLO. A name may stand for several addresses: they race
// like those of a peer, IPv6 and IPv4 in turn.
func dialQUICAddr(ctx context.Context, q *QUICDialing, network, address string, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	host, p, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, err := strconv.ParseUint(p, 10, 16)
	if err != nil {
		return nil, err
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip"+network[len("udp"):], host)
	if err != nil {
		return nil, err
	}
	var ts []attempt
	for _, ip := range familiesInTurn(ips) {
		to := netip.AddrPortFrom(ip, uint16(port))
		ts = append(ts, func(ctx context.Context) (*SecureConn, error) {
			e, err := q.From(to)
			if err != nil {
				return nil, err
			}
			c, err := DialQUIC(ctx, e, net.UDPAddrFromAddrPort(to), cfg, local)
			if err != nil {
				return nil, err
			}
			return c.Control, nil
		})
	}
	if len(ts) == 0 {
		return nil, maErr("no address")
	}
	sc, _, err := raceAttempts(ctx, ts, HappyEyeballsDelay)
	return sc, err
}

// familiesInTurn orders the addresses of a name: IPv6 and IPv4 in turn, IPv6 first (RFC 8305).
func familiesInTurn(ips []netip.Addr) []netip.Addr {
	var v6, v4, out []netip.Addr
	for _, ip := range ips {
		if ip = ip.Unmap(); ip.Is4() {
			v4 = append(v4, ip)
		} else {
			v6 = append(v6, ip)
		}
	}
	for i := range max(len(v6), len(v4)) {
		if i < len(v6) {
			out = append(out, v6[i])
		}
		if i < len(v4) {
			out = append(out, v4[i])
		}
	}
	return out
}
