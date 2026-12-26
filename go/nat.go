package alligator

// Reachability help for other nodes (SPEC 12.2, PLANUNG 67 step 4b.1, N1–N5):
// node.nat.observed returns the address a caller comes from, node.nat.dialback dials the
// caller back and reports whether the handshake succeeds.

import (
	"context"
	"maps"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"sync"
	"time"
)

// NatIDs are the default IDs (SPEC 7.1: the caller takes them from the manifest).
var NatIDs = struct{ Observed, Dialback uint64 }{59, 60}

const (
	// DialbackGap: window for the dialbacks of a caller (SPEC 9.2, E6).
	DialbackGap = time.Minute
	// DialbackPerCaller: at most this many per caller and minute, each address once (E6).
	DialbackPerCaller = 8
	// DialbackParallel: at most this many dialbacks at the same time in a node (N5).
	DialbackParallel = 4
	// DialbackTimeout: deadline for the handshake of a dialback (N4).
	DialbackTimeout = 5 * time.Second
)

// IsNatMethod: methods any admitted peer may call without a right (12.2).
func IsNatMethod(name string) bool {
	switch name {
	case "node.nat.observed", "node.nat.dialback", "node.nat.punch", "node.nat.sync":
		return true
	}
	return false
}

// SocketMultiaddr is the multiaddr of a TCP address (IPv4 in IPv6 as ip4).
func SocketMultiaddr(a netip.AddrPort) []byte {
	ip := a.Addr().Unmap()
	proto := "ip4"
	if ip.Is6() {
		proto = "ip6"
	}
	b, err := ParseMultiaddr("/" + proto + "/" + ip.WithZone("").String() + "/tcp/" + strconv.Itoa(int(a.Port())))
	if err != nil {
		panic(err)
	}
	return b
}

// directRemote is the address of the other side over TCP or QUIC, false over the local transport and
// a relay.
func directRemote(c *RPCConn) (netip.AddrPort, bool) {
	switch a := c.SC.Conn.RemoteAddr().(type) {
	case *net.TCPAddr:
		return a.AddrPort(), !isLocalAddr(a)
	case *net.UDPAddr:
		return a.AddrPort(), true
	}
	return netip.AddrPort{}, false
}

// remoteMultiaddr is directRemote as a multiaddr.
func remoteMultiaddr(c *RPCConn) ([]byte, bool) {
	a, ok := directRemote(c)
	switch {
	case !ok:
		return nil, false
	case TransportOf(c) == "quic":
		return quicMultiaddr(a), true
	}
	return SocketMultiaddr(a), true
}

var natDescribe = map[string]map[string]any{
	"node.nat.observed": {"desc": "the address the caller comes from, as this node sees it (12.2)",
		"args": map[string]any{"t": "tuple", "elems": []any{}}, "result": map[string]any{"t": "any", "desc": "multiaddr, null over the local transport"}},
	"node.nat.dialback": {"desc": "dials the caller back at this address of its own and reports whether the handshake succeeds (12.2)",
		"args":   map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "bytes", "max": uint64(64)}}},
		"result": map[string]any{"t": "bool"}, "timeoutS": uint64(10)},
}

// dialbacks of a node: per caller the targets of the last minute, and how many run.
type dialbacks struct {
	mu      sync.Mutex
	last    map[PeerID][]dialed
	running int
}

type dialed struct {
	address string
	at      time.Time
}

func newDialbacks() *dialbacks { return &dialbacks{last: map[PeerID][]dialed{}} }

// sweepDialbacks removes the dialbacks that limit nothing any more, because they are over a
// minute old (13.3).
func sweepDialbacks(d *dialbacks, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	dropDialbacks(d, now)
}

// dropDialbacks is sweepDialbacks under d.mu.
func dropDialbacks(d *dialbacks, now time.Time) {
	for p, v := range d.last {
		d.last[p] = slices.DeleteFunc(v, func(x dialed) bool { return now.Sub(x.at) >= DialbackGap })
	}
	maps.DeleteFunc(d.last, func(_ PeerID, v []dialed) bool { return len(v) == 0 })
}

// NatMethods: node.nat.observed and node.nat.dialback with the own identity of the node
// (hs.Remote is set per call).
func NatMethods(hs HandshakeConfig) []ServiceMethod { return natMethods(hs, newDialbacks(), true) }

// natMethods is NatMethods for a node that removes from d what is over (13.3); quic: it dials over QUIC,
// too.
func natMethods(hs HandshakeConfig, d *dialbacks, quic bool) []ServiceMethod {
	// admit checks a dialback (N4, N5) and returns the target.
	admit := func(r Request) (to netip.AddrPort, overQUIC bool, err error) {
		ma, ok := r.Args[0].([]byte)
		if !ok {
			return to, false, NewCallError(CodeBadRequest, "one multiaddr")
		}
		if to, ok = tcpTarget(ma); !ok && quic {
			to, overQUIC = quicTarget(ma)
			ok = overQUIC
		}
		if !ok {
			return to, false, NewCallError(CodeBadRequest, "only ip4 or ip6 with tcp")
		}
		if from, ok := directRemote(r.Conn); !ok || from.Addr().Unmap() != to.Addr() {
			return to, false, NewCallError(CodeForbidden, "not the address of the caller")
		}
		address := string(ma)
		d.mu.Lock()
		defer d.mu.Unlock()
		now := time.Now()
		dropDialbacks(d, now)
		mine := d.last[r.Peer]
		seen := slices.ContainsFunc(mine, func(x dialed) bool { return x.address == address })
		if seen || len(mine) >= DialbackPerCaller || d.running >= DialbackParallel {
			return to, false, NewCallError(CodeTooMany, "dialback")
		}
		d.last[r.Peer] = append(mine, dialed{address, now})
		d.running++
		return to, overQUIC, nil
	}
	return []ServiceMethod{
		{Name: "node.nat.observed", ID: NatIDs.Observed, Describe: natDescribe["node.nat.observed"], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 0 {
				return nil, NewCallError(CodeBadRequest, "no arguments")
			}
			if a, ok := remoteMultiaddr(r.Conn); ok {
				return a, nil
			}
			return nil, nil
		}},
		{Name: "node.nat.dialback", ID: NatIDs.Dialback, Describe: natDescribe["node.nat.dialback"], Handler: func(ctx context.Context, r Request) (any, error) {
			if len(r.Args) != 1 {
				return nil, NewCallError(CodeBadRequest, "one multiaddr")
			}
			to, overQUIC, err := admit(r)
			if err != nil {
				return nil, err
			}
			defer func() { d.mu.Lock(); d.running--; d.mu.Unlock() }()
			cfg := hs
			cfg.Remote = r.Peer
			ctx, cancel := context.WithTimeout(ctx, DialbackTimeout)
			defer cancel()
			// the probe calls nothing; it is closed at once
			if overQUIC {
				return dialbackQUIC(ctx, to, cfg), nil
			}
			sc, err := DialHello(ctx, "tcp", to.String(), cfg, Hello{})
			if err != nil {
				return false, nil
			}
			sc.Conn.Close()
			return true, nil
		}},
	}
}
