package alligator

// QUIC in a running node (SPEC 3.2, 11.4, 12.1, PLANUNG QU4h, QU4n): the ports from "listen", the one to
// dial from, and the way of a connection. Same in Rust (quic_node.rs).

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	// TCPFirstFor: after TCP has won although QUIC had begun before, TCP begins with this peer for so
	// long, or until the network changes (12.1).
	TCPFirstFor = 30 * time.Minute
	// dialJoins: so many callers may add hints to a running dial before it takes them.
	dialJoins = 16
)

// TransportOf says what a connection runs over: "tcp", "ws", "quic", "local" (11.1) or "relay" (12.3).
func TransportOf(c *RPCConn) string {
	switch {
	case RelayedConn(c):
		return "relay"
	case LocalConn(c):
		return "local"
	case c.SC.Streams != nil:
		return "quic"
	}
	if m, ok := c.SC.Conn.(*messageConn); ok {
		if _, ok := m.link.(*wsLink); ok {
			return "ws"
		}
	}
	return "tcp"
}

// quicPorts are the UDP ports of a node for QUIC: those it listens on, and more to dial what these do
// not reach, each opened for the first connection that needs it.
type quicPorts struct {
	seed []byte

	mu     sync.Mutex
	listen []*QUICEndpoint
	dial   map[netip.Addr]*QUICEndpoint // by the address they are bound to
	closed bool
}

func newQUICPorts(seed []byte) *quicPorts {
	return &quicPorts{seed: seed, dial: map[netip.Addr]*QUICEndpoint{}}
}

// quicFrom gives the endpoint to dial to from.
func quicFrom(p *quicPorts, to netip.AddrPort) (*QUICEndpoint, error) {
	ip := to.Addr().Unmap()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, net.ErrClosed
	}
	for _, e := range p.listen {
		if quicReaches(e, to) {
			return e, nil
		}
	}
	at := quicAnyFor(ip)
	if e := p.dial[at]; e != nil {
		return e, nil
	}
	e, err := OpenQUIC(QUICOptions{Addr: netip.AddrPortFrom(at, 0).String(), Seed: p.seed})
	if err == nil {
		p.dial[at] = e
	}
	return e, err
}

// quicAnyFor is the address to bind to for dialing ip: everywhere, but for loopback only there.
func quicAnyFor(ip netip.Addr) netip.Addr {
	switch ip = ip.Unmap(); {
	case ip.IsLoopback():
		return ip
	case ip.Is4():
		return netip.IPv4Unspecified()
	}
	return netip.IPv6Unspecified()
}

// quicReaches: can this endpoint dial to? One that is bound to a single address only if the system
// would take that address too.
func quicReaches(e *QUICEndpoint, to netip.AddrPort) bool {
	bound, ip := e.Addr.AddrPort().Addr().Unmap(), to.Addr().Unmap()
	if bound.Is4() != ip.Is4() {
		return false
	}
	if bound.IsUnspecified() || bound == ip {
		return true
	}
	c, err := net.DialUDP("udp", nil, net.UDPAddrFromAddrPort(to)) // sends nothing
	if err != nil {
		return false
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap() == bound
}

// listenQUIC opens the QUIC addresses from "listen" and serves them with the limits of 9.2.
func listenQUIC(ctx context.Context, n *RunningNode) ([]netip.AddrPort, error) {
	var out []netip.AddrPort
	nc := n.nc
	nc.Heard = n.heard.addQUIC
	for _, addr := range n.Setup.QUICListen {
		e, err := OpenQUIC(QUICOptions{Addr: addr, Listen: true, Seed: n.quic.seed})
		if err != nil {
			return nil, fmt.Errorf("listen %s (UDP): %w", addr, err)
		}
		n.quic.mu.Lock()
		n.quic.listen = append(n.quic.listen, e)
		n.quic.mu.Unlock()
		n.serving.Go(func() { ServeQUIC(ctx, e, n.svc, nc) })
		n.QUIC = append(n.QUIC, e.Addr.String())
		out = append(out, unmapped(e.Addr.AddrPort()))
	}
	return out, nil
}

// stopQUICPorts takes no further connections.
func stopQUICPorts(p *quicPorts) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, e := range p.listen {
		StopQUIC(e)
	}
}

// closeQUICPorts closes the ports, as soon as the last bytes of their connections have arrived.
func closeQUICPorts(p *quicPorts) {
	p.mu.Lock()
	p.closed = true
	all := p.listen
	for _, e := range p.dial {
		all = append(all, e)
	}
	p.mu.Unlock()
	until := time.Now().Add(quicLinger + 100*time.Millisecond)
	for _, e := range all {
		waitQUIC(e, time.Until(until))
		CloseQUICEndpoint(e)
	}
}

// quicDialing is how the node dials peer over QUIC; nil with "connect": {"quic": false} and in level 2
// of 5.3.
func quicDialing(n *RunningNode, peer PeerID) *QUICDialing {
	if !n.dialsQUIC {
		return nil
	}
	return &QUICDialing{
		From:     func(to netip.AddrPort) (*QUICEndpoint, error) { return quicFrom(n.quic, to) },
		TCPFirst: managerTCPFirst(n.mgr, peer),
		Blocked:  func() { managerQUICBlocked(n.mgr, peer) },
	}
}

// quicDHTPacket is a packet at a shared port that is not QUIC.
type quicDHTPacket struct {
	b    []byte
	from netip.AddrPort
}

// quicDHTSocket is the own DHT at the port of an endpoint (3.2). quic-go keeps only 32 packets, so they
// are fetched at once.
type quicDHTSocket struct {
	e       *QUICEndpoint
	packets chan quicDHTPacket
	cancel  context.CancelFunc
}

// quicDHTQueue is how many packets may wait for the DHT; more are dropped, as at any UDP port.
const quicDHTQueue = 1024

func newQUICDHTSocket(e *QUICEndpoint) *quicDHTSocket {
	ctx, cancel := context.WithCancel(context.Background())
	s := &quicDHTSocket{e: e, packets: make(chan quicDHTPacket, quicDHTQueue), cancel: cancel}
	go func() {
		defer close(s.packets)
		b := make([]byte, dhtReadBuffer)
		for {
			n, from, err := ReadDHTPacket(ctx, e, b)
			if err != nil {
				return // closed, the DHT or the endpoint
			}
			if a, ok := from.(*net.UDPAddr); ok {
				select {
				case s.packets <- quicDHTPacket{append([]byte{}, b[:n]...), a.AddrPort()}:
				default:
				}
			}
		}
	}()
	return s
}

func (s *quicDHTSocket) LocalAddr() net.Addr { return s.e.Addr }

func (s *quicDHTSocket) ReadFromUDPAddrPort(b []byte) (int, netip.AddrPort, error) {
	p, ok := <-s.packets
	if !ok {
		return 0, netip.AddrPort{}, net.ErrClosed
	}
	return copy(b, p.b), p.from, nil
}

func (s *quicDHTSocket) WriteToUDPAddrPort(b []byte, to netip.AddrPort) (int, error) {
	return WriteDHTPacket(s.e, b, net.UDPAddrFromAddrPort(to))
}

// Close ends reading; the port stays with the endpoint.
func (s *quicDHTSocket) Close() error {
	s.cancel()
	return nil
}
