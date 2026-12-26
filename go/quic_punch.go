package alligator

// Hole punching over QUIC (SPEC 12.4, PLANUNG QU4i) and checks of the own QUIC address (12.2). With QUIC
// only one side dials: A, the initiator. B sends small packets to the candidates of A from the port it
// listens at, so that its router lets in what comes from there. Same in Rust (quic_punch.rs);
// TypeScript has no QUIC.

import (
	"context"
	"crypto/rand"
	"net"
	"net/netip"
	"slices"
	"time"
)

const (
	// PunchTCPAfter: when both sides punch over QUIC, TCP follows after this time (12.4).
	PunchTCPAfter = 250 * time.Millisecond
	// PunchOpenEvery: B repeats its packets to the candidates of A at this interval.
	PunchOpenEvery = 200 * time.Millisecond
	// PunchSeenFor: what others see of this node is asked again after this time (12.4).
	PunchSeenFor = time.Minute
	// punchOpenBytes is the length of these packets: shorter than any of the DHT, which throws them away.
	punchOpenBytes = 16
)

// punchAddrs are IP addresses with a port by transport: where a node listens, or its candidates.
type punchAddrs struct{ tcp, quic []netip.AddrPort }

// punchSeen is what others see of this node: its public IPs, and over QUIC the port, too. That one is
// right for hole punching as well, because a node dials from the port it listens at.
type punchSeen struct {
	ips  []netip.Addr
	quic []netip.AddrPort
	at   time.Time
}

// punchLoopback: the node itself listens only on loopback (P3).
func punchLoopback(l punchAddrs) bool {
	return loopbackOnly(slices.Concat(l.tcp, l.quic))
}

// punchOwn are the own candidates (P3), at most 8 for each transport; for QUIC those with the port that
// others see come first.
func punchOwn(listen punchAddrs, seen punchSeen, quic bool) punchAddrs {
	loopback := punchLoopback(listen)
	out := punchAddrs{tcp: punchCandidates(listen.tcp, nil, seen.ips, loopback)}
	if quic {
		out.quic = punchCandidates(listen.quic, seen.quic, seen.ips, loopback)
	}
	return out
}

// punchValue is the argument and the answer of node.nat.punch.
func punchValue(a punchAddrs) []any {
	out := make([]any, 0, len(a.quic)+len(a.tcp))
	for _, x := range a.quic {
		out = append(out, quicMultiaddr(x))
	}
	for _, x := range a.tcp {
		out = append(out, SocketMultiaddr(x))
	}
	return out
}

// quicListening gives the endpoint the node listens at from which to is dialed, nil if there is none.
func quicListening(p *quicPorts, to netip.AddrPort) *QUICEndpoint {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil
	}
	for _, e := range p.listen {
		if quicReaches(e, to) {
			return e
		}
	}
	return nil
}

// quicFromListener: does this connection run over QUIC from a port the node listens at?
func quicFromListener(listen []netip.AddrPort, c *RPCConn) bool {
	a, ok := c.SC.Conn.LocalAddr().(*net.UDPAddr)
	return ok && TransportOf(c) == "quic" && slices.ContainsFunc(listen, func(l netip.AddrPort) bool {
		return int(l.Port()) == a.Port && l.Addr().Is4() == a.AddrPort().Addr().Unmap().Is4()
	})
}

// punchDirect: is there a direct connection to peer already?
func punchDirect(n *RunningNode, peer PeerID) bool {
	return slices.ContainsFunc(NodeConns(n, peer), func(c *RPCConn) bool { return !Closed(c) && !RelayedConn(c) })
}

// punchOpen is what B does for QUIC: it sends to a candidate of A until ctx ends or there is a direct
// connection.
func punchOpen(ctx context.Context, n *RunningNode, peer PeerID, to netip.AddrPort) {
	t := time.NewTicker(PunchOpenEvery)
	defer t.Stop()
	for !punchDirect(n, peer) {
		e := quicListening(n.quic, to)
		if e == nil {
			return
		}
		b := make([]byte, punchOpenBytes)
		rand.Read(b)
		b[0] &= 0x3f                                      // not QUIC (3.2)
		WriteDHTPacket(e, b, net.UDPAddrFromAddrPort(to)) // may fail: no way to a candidate
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// quicTarget reads /ip4|ip6/…/udp/<port>/quic-v1.
func quicTarget(ma []byte) (netip.AddrPort, bool) {
	cs, err := MultiaddrComponents(ma)
	if err != nil || len(cs) != 3 || cs[1].Code != MaUDP || cs[2].Code != MaQUICV1 {
		return netip.AddrPort{}, false
	}
	return ipPortOf(cs)
}

// tcpTarget reads /ip4|ip6/…/tcp/<port>.
func tcpTarget(ma []byte) (netip.AddrPort, bool) {
	cs, err := MultiaddrComponents(ma)
	if err != nil || len(cs) != 2 || cs[1].Code != MaTCP {
		return netip.AddrPort{}, false
	}
	return ipPortOf(cs)
}

// ipPortOf: IP address (IPv4 in IPv6 as IPv4) and port of the first two components.
func ipPortOf(cs []MaComponent) (netip.AddrPort, bool) {
	if cs[0].Code != MaIP4 && cs[0].Code != MaIP6 {
		return netip.AddrPort{}, false
	}
	ip, ok := netip.AddrFromSlice(cs[0].Value)
	return unmapped(netip.AddrPortFrom(ip, uint16(cs[1].Value[0])<<8|uint16(cs[1].Value[1]))), ok
}

// dialbackQUIC tries a handshake from a port of its own: the router of the caller knows the usual one from
// the open connection and would let it in, although others do not get through.
func dialbackQUIC(ctx context.Context, to netip.AddrPort, cfg HandshakeConfig) bool {
	e, err := OpenQUIC(QUICOptions{Addr: netip.AddrPortFrom(quicAnyFor(to.Addr()), 0).String()})
	if err != nil {
		return false
	}
	defer CloseQUICEndpoint(e)
	c, err := DialQUIC(ctx, e, net.UDPAddrFromAddrPort(to), cfg, Hello{})
	if err != nil {
		return false
	}
	CloseQUIC(c)
	return true
}
