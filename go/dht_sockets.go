package alligator

// The UDP sockets of the own DHT (SPEC 2.3). Around a switch of the network key (2.6) a node has one
// service per key on the same port: what a packet opens with says whose it is. The last service
// closes the sockets. Part of dht_service.go.

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"sync"
	"time"
)

const (
	// dhtPortTries: attempts to find one free port for all addresses.
	dhtPortTries = 10
	// dhtReadBuffer: larger than any packet of the DHT; what is longer is cut and dropped.
	dhtReadBuffer = 2048
	// dhtReadErrors: so many errors in a row are single packets; beyond, reading pauses a little.
	dhtReadErrors = 100
)

// dhtSocket is a UDP port: an own one (net.UDPConn) or that of a QUIC endpoint (quicDHTSocket).
type dhtSocket interface {
	LocalAddr() net.Addr
	ReadFromUDPAddrPort(b []byte) (int, netip.AddrPort, error)
	WriteToUDPAddrPort(b []byte, to netip.AddrPort) (int, error)
	Close() error
}

// dhtBound is a socket on one address.
type dhtBound struct {
	conn dhtSocket
	ip   net.IP
}

// dhtSockets are the sockets of a node, one per address, and the services on them.
type dhtSockets struct {
	bound []dhtBound
	port  uint16
	// taken is the wanted port that was not available, if port is another one; 0 = none.
	taken   uint16
	stop    chan struct{}
	reading sync.WaitGroup

	mu sync.Mutex
	// services: one per network key; a new list with every change, so that readers may keep theirs.
	services []*DHTService
}

// DHTListenIPs returns the IPs for the DHT out of those the node listens on over TCP: each once
// (::ffff:a.b.c.d as IPv4), and without those that 0.0.0.0 or :: covers already.
func DHTListenIPs(ips []string) []string {
	var list []string
	for _, ip := range ips {
		if t := dhtCanonicalIP(net.ParseIP(ip)).String(); !slices.Contains(list, t) {
			list = append(list, t)
		}
	}
	out := []string{}
	for _, ip := range list {
		wildcard := "::"
		if net.ParseIP(ip).To4() != nil {
			wildcard = "0.0.0.0"
		}
		if ip == wildcard || !slices.Contains(list, wildcard) {
			out = append(out, ip)
		}
	}
	return out
}

// dhtShared is the endpoint of the node at this address and port, if there is one (3.2).
func dhtShared(quic []*QUICEndpoint, ip string, port uint16) *QUICEndpoint {
	at := dhtCanonicalIP(net.ParseIP(ip))
	for _, e := range quic {
		if port != 0 && e.Addr.Port == int(port) && dhtCanonicalIP(e.Addr.IP).Equal(at) {
			return e
		}
	}
	return nil
}

func dhtBind(ip string, port uint16) (*net.UDPConn, error) {
	network := "udp6" // IPv6 only, also on ::
	if net.ParseIP(ip).To4() != nil {
		network = "udp4"
	}
	c, err := net.ListenPacket(network, net.JoinHostPort(ip, strconv.Itoa(int(port))))
	if err != nil {
		return nil, err
	}
	return c.(*net.UDPConn), nil
}

func dhtPortOf(c dhtSocket) uint16 { return uint16(c.LocalAddr().(*net.UDPAddr).Port) }

// dhtEveryIP: every address, IPv6 only if this machine has it.
func dhtEveryIP() []string {
	if c, err := dhtBind("::", 0); err == nil {
		c.Close()
		return []string{"0.0.0.0", "::"}
	}
	return []string{"0.0.0.0"}
}

// dhtBindAll opens one socket per IP, all with the same port; with 0 the first one gets any. Where
// one of quic is bound already, the DHT shares its port.
func dhtBindAll(ips []string, port uint16, quic []*QUICEndpoint) ([]dhtBound, error) {
	var out []dhtBound
	for _, ip := range ips {
		at := port
		if port == 0 && len(out) > 0 {
			at = dhtPortOf(out[0].conn)
		}
		if e := dhtShared(quic, ip, at); e != nil {
			out = append(out, dhtBound{newQUICDHTSocket(e), dhtCanonicalIP(net.ParseIP(ip))})
			continue
		}
		c, err := dhtBind(ip, at)
		if err != nil {
			for _, b := range out {
				b.conn.Close()
			}
			return nil, err
		}
		out = append(out, dhtBound{c, dhtCanonicalIP(net.ParseIP(ip))})
	}
	return out, nil
}

// openDHTSockets opens the sockets for a service; dhtStartReading starts them.
func openDHTSockets(o DHTServiceOptions) (*dhtSockets, error) {
	ips := o.IPs
	if len(ips) == 0 {
		ips = dhtEveryIP()
	}
	for i := 0; ; i++ {
		port := o.Port
		if i > 0 {
			port = 0
		}
		bound, err := dhtBindAll(ips, port, o.QUIC)
		if err != nil {
			if (o.Port != 0 && !o.OrAnyPort) || i >= dhtPortTries {
				return nil, fmt.Errorf("DHT: UDP port %d is not available: %w", o.Port, err)
			}
			continue
		}
		k := &dhtSockets{bound: bound, port: dhtPortOf(bound[0].conn), stop: make(chan struct{})}
		if o.Port != 0 && k.port != o.Port {
			k.taken = o.Port
		}
		return k, nil
	}
}

func dhtStartReading(k *dhtSockets) {
	for _, b := range k.bound {
		k.reading.Go(func() { dhtRead(k, b) })
	}
}

// dhtShare puts s on the sockets. With beside, that one must still be there: whoever has left them
// may have closed them.
func dhtShare(k *dhtSockets, s, beside *DHTService) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	if beside != nil && !slices.Contains(k.services, beside) {
		return false
	}
	k.services = append(slices.Clone(k.services), s)
	return true
}

// dhtLeave takes s from the sockets; the last one closes them.
func dhtLeave(k *dhtSockets, s *DHTService) {
	k.mu.Lock()
	i := slices.Index(k.services, s)
	if i < 0 { // it never got onto them (StartDHTBeside)
		k.mu.Unlock()
		return
	}
	k.services = slices.Delete(slices.Clone(k.services), i, i+1)
	last := len(k.services) == 0
	k.mu.Unlock()
	if !last {
		return
	}
	close(k.stop)
	for _, b := range k.bound {
		b.conn.Close()
	}
	k.reading.Wait()
}

// dhtRead reads until the socket is closed. Errors belong to single packets: Windows reports
// that an earlier packet found a closed port or that one was longer than the buffer.
func dhtRead(k *dhtSockets, at dhtBound) {
	b := make([]byte, dhtReadBuffer)
	for errs := 0; ; {
		n, from, err := at.conn.ReadFromUDPAddrPort(b)
		if err == nil {
			errs = 0
			dhtDeliver(k, at, b[:n], from)
			continue
		}
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if errs++; errs > dhtReadErrors {
			select {
			case <-k.stop:
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
}

// dhtDeliver gives a packet to the first service it is for.
func dhtDeliver(k *dhtSockets, at dhtBound, packet []byte, from netip.AddrPort) {
	k.mu.Lock()
	services := k.services
	k.mu.Unlock()
	for _, s := range services {
		if dhtReceive(s, at, packet, from) {
			return
		}
	}
}

// dhtSocketFor returns the socket that reaches ip: same family, and loopback only from loopback.
func dhtSocketFor(s *DHTService, ip net.IP) dhtSocket {
	if len(ip) != net.IPv4len && len(ip) != net.IPv6len {
		return nil
	}
	loopback := ipScope(ip) == ScopeLoopback
	for _, b := range s.at.bound {
		if len(b.ip) == len(ip) && (b.ip.IsUnspecified() || (ipScope(b.ip) == ScopeLoopback) == loopback) {
			return b.conn
		}
	}
	return nil
}
