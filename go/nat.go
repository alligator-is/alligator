package alligator

// Reachability help for other nodes (SPEC 13.2, PLANUNG 67 step 4b.1, N1–N5):
// node.nat.observed returns the address a caller comes from, node.nat.dialback dials the
// caller back and reports whether the handshake succeeds.

import (
	"context"
	"net"
	"net/netip"
	"strconv"
	"sync"
	"time"
)

// NatIDs are the default IDs (SPEC 7.1: the caller takes them from the manifest).
var NatIDs = struct{ Observed, Dialback uint64 }{59, 60}

const (
	// DialbackGap: one dialback per caller and minute (SPEC 9.2).
	DialbackGap = time.Minute
	// DialbackParallel: at most this many dialbacks at the same time in a node (N5).
	DialbackParallel = 4
	// DialbackTimeout: deadline for the handshake of a dialback (N4).
	DialbackTimeout = 5 * time.Second
)

// IsNatMethod: methods any admitted peer may call without a right (13.2).
func IsNatMethod(name string) bool { return name == "node.nat.observed" || name == "node.nat.dialback" }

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

// tcpRemote is the address of the other side, false over the local transport.
func tcpRemote(c *RPCConn) (netip.AddrPort, bool) {
	t, ok := c.SC.Conn.RemoteAddr().(*net.TCPAddr)
	if !ok || isLocalAddr(t) {
		return netip.AddrPort{}, false
	}
	return t.AddrPort(), true
}

var natDescribe = map[string]map[string]any{
	"node.nat.observed": {"desc": "the address the caller comes from, as this node sees it (13.2)",
		"args": map[string]any{"t": "tuple", "elems": []any{}}, "result": map[string]any{"t": "any", "desc": "multiaddr, null over the local transport"}},
	"node.nat.dialback": {"desc": "dials the caller back at this address of its own and reports whether the handshake succeeds (13.2)",
		"args":   map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "bytes", "max": uint64(64)}}},
		"result": map[string]any{"t": "bool"}, "timeoutS": uint64(10)},
}

// NatMethods: node.nat.observed and node.nat.dialback with the own identity of the node
// (hs.Remote is set per call).
func NatMethods(hs HandshakeConfig) []ServiceMethod {
	var mu sync.Mutex
	last := map[PeerID]time.Time{}
	running := 0
	// admit checks a dialback (N4, N5) and returns the target.
	admit := func(r Request) (string, error) {
		ma, ok := r.Args[0].([]byte)
		if !ok {
			return "", NewCallError(CodeBadRequest, "one multiaddr")
		}
		cs, err := MultiaddrComponents(ma)
		if err != nil || len(cs) != 2 || cs[1].Code != MaTCP || cs[0].Code != MaIP4 && cs[0].Code != MaIP6 {
			return "", NewCallError(CodeBadRequest, "only ip4 or ip6 with tcp")
		}
		ip, _ := netip.AddrFromSlice(cs[0].Value)
		from, ok := tcpRemote(r.Conn)
		if !ok || from.Addr().Unmap() != ip.Unmap() {
			return "", NewCallError(CodeForbidden, "not the address of the caller")
		}
		_, address, _ := DialTarget(ma)
		mu.Lock()
		defer mu.Unlock()
		now := time.Now()
		for p, t := range last {
			if now.Sub(t) >= DialbackGap {
				delete(last, p)
			}
		}
		if _, seen := last[r.Peer]; seen || running >= DialbackParallel {
			return "", NewCallError(CodeTooMany, "dialback")
		}
		last[r.Peer] = now
		running++
		return address, nil
	}
	return []ServiceMethod{
		{Name: "node.nat.observed", ID: NatIDs.Observed, Describe: natDescribe["node.nat.observed"], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 0 {
				return nil, NewCallError(CodeBadRequest, "no arguments")
			}
			if a, ok := tcpRemote(r.Conn); ok {
				return SocketMultiaddr(a), nil
			}
			return nil, nil
		}},
		{Name: "node.nat.dialback", ID: NatIDs.Dialback, Describe: natDescribe["node.nat.dialback"], Handler: func(ctx context.Context, r Request) (any, error) {
			if len(r.Args) != 1 {
				return nil, NewCallError(CodeBadRequest, "one multiaddr")
			}
			address, err := admit(r)
			if err != nil {
				return nil, err
			}
			defer func() { mu.Lock(); running--; mu.Unlock() }()
			cfg := hs
			cfg.Remote = r.Peer
			ctx, cancel := context.WithTimeout(ctx, DialbackTimeout)
			defer cancel()
			// the probe calls nothing; it is closed at once
			sc, err := DialHello(ctx, "tcp", address, cfg, Hello{})
			if err != nil {
				return false, nil
			}
			sc.Conn.Close()
			return true, nil
		}},
	}
}
