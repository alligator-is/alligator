package alligator

// The own DHT of a running node (SPEC 2.3, 2.4, 11.4, PLANUNG DH2, DH3, DH17, DH19): what "dht" in
// node.json means for the UDP service in dht_service.go (role, addresses, port, limits) and for
// the loop in dht_run.go, and the methods node.dht.info and admin.dht.lookup; node.dht.join is in
// dht_join.go, the switch of the network key in dht_switch.go. Part of run.go. Same rules as
// js/src/dht-node.ts and rust/src/dht_node.rs.

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/netip"
	"path/filepath"
	"slices"
	"time"
)

// DHTMethodIDs are the method IDs of the DHT; Join only with "verify".
type DHTMethodIDs struct{ Info, Join, Lookup uint64 }

// DefaultDHTIDs are the IDs in a node from node.json.
var DefaultDHTIDs = DHTMethodIDs{Info: 90, Join: 91, Lookup: 92}

const (
	DHTInfoName = "node.dht.info"
	// DHTCacheFile is the name of the file with the last contacts, next to node.json.
	DHTCacheFile = "dht.cache"
	// dhtInfoTimeout is the deadline for node.dht.info of a connected peer.
	dhtInfoTimeout = 10 * time.Second
)

var dhtInfoDescribe = map[string]any{
	"desc":   "UDP port of the DHT and whether this node is a server in it",
	"args":   map[string]any{"t": "tuple", "elems": []any{}},
	"result": map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "uint"}, map[string]any{"t": "bool"}}},
}

// DHTTest is for tests of the DHT in a node: other times, another clock for its waiting times (ms,
// never set back). 0 and nil = the usual ones.
type DHTTest struct {
	Tick, Timeout time.Duration
	Clock         func() int64
}

type dhtNodeOptions struct {
	path     string // of node.json
	announce func() [][]byte
	kNets    func() [][]byte // its network keys, first the one that applies (2.6)
	started  func(*DHTRun)   // as in NodeDHT
	verify   DHTVerifyOptions
	now      func() time.Time
	random   func() float64
	quic     []*QUICEndpoint // listening ones, to share their port
	DHTTest
}

// startNodeDHT starts the DHT of the node: bound are its TCP addresses (not WebSocket); they give
// the port, or those for QUIC if there are any (3.2); ips those of all its listeners, there it listens too; reach its reachability (12.2),
// announce the addresses of its record. nil with "dht": false: then there is no UDP socket and
// nothing is published.
//
//   - client: any port. server and auto: port, by default the number of the first QUIC or else TCP
//     address; if that one is not available for UDP, any (PortTaken).
//   - auto is server while the node is reachable from outside, with "scope": "lan" always. It
//     keeps its port in both roles. Without a port it stays client.
//   - o.verify counts only with "verify": true.
func startNodeDHT(c *NodeConfigFile, id Identity, bound []netip.AddrPort, ips []string, reach func() string, o dhtNodeOptions) (*NodeDHT, error) {
	d := c.DHT
	if !d.On {
		return nil, nil
	}
	var tcpPort uint16
	if len(bound) > 0 {
		tcpPort = bound[0].Port()
	}
	port := tcpPort
	if len(o.quic) > 0 {
		port = uint16(o.quic[0].Addr.Port)
	}
	if d.Port != nil {
		port = uint16(*d.Port)
	}
	if d.Mode == "client" {
		port = 0
	}
	if d.Mode == "server" && port == 0 {
		return nil, errors.New(`DHT: a server needs a UDP port: set "dht.port" or a TCP or QUIC address in "listen"`)
	}
	always := d.Mode == "server" || d.Scope == "lan"
	entries := int(c.Limits.DHTEntries)
	var verify *DHTVerifyOptions
	if d.Verify {
		verify = &o.verify
	}
	s, err := StartDHT(DHTServiceOptions{
		Identity:      id,
		KNet:          o.kNets()[0],
		IPs:           DHTListenIPs(ips),
		Port:          port,
		QUIC:          o.quic,
		OrAnyPort:     d.Port == nil,
		Server:        func() bool { return port != 0 && (always || reach() == ReachPublic) },
		TCPPort:       tcpPort,
		LAN:           d.Scope == "lan",
		PerSubnet:     d.PerSubnet,
		Paths:         d.Paths,
		Verify:        verify,
		RequestsPerIP: int(c.Limits.DHTRequestsPerIP),
		StoresPerIP:   int(c.Limits.DHTStoresPerIP),
		Entries:       &entries,
		Now:           o.now,
		Timeout:       o.Timeout,
		Clock:         o.Clock,
	})
	if err != nil {
		return nil, err
	}
	var lan, lanQUIC []netip.AddrPort
	if d.Scope == "lan" {
		lan = bound
		for _, e := range o.quic {
			lanQUIC = append(lanQUIC, unmapped(e.Addr.AddrPort()))
		}
	}
	return StartNodeDHTRuns(s, DHTRunOptions{
		Addrs:     func() [][]byte { return dhtOwnAddrs(o.announce(), lan, lanQUIC) },
		Bootstrap: d.Bootstrap,
		Cache:     filepath.Join(filepath.Dir(o.path), DHTCacheFile),
		Tick:      o.Tick,
		Random:    o.random,
	}, o.kNets, o.Tick, o.started), nil
}

// dhtOwnAddrs returns the addresses of the own record, in a private network (lan over TCP, lanQUIC) also
// those of its interfaces.
func dhtOwnAddrs(announce [][]byte, lan, lanQUIC []netip.AddrPort) [][]byte {
	onInterfaces := func(bound []netip.AddrPort) (own []netip.AddrPort) {
		for _, b := range bound {
			for _, ip := range LocalIPs(b.Addr().String()) {
				// fe80::/10 is of no use to others: the address does not say on which interface
				if a, ok := netip.AddrFromSlice(ip); ok && !a.Unmap().IsLinkLocalUnicast() {
					own = append(own, netip.AddrPortFrom(a.Unmap(), b.Port()))
				}
			}
		}
		return own
	}
	out := slices.Clone(announce)
	for _, a := range ListenMultiaddrs(onInterfaces(lan), onInterfaces(lanQUIC)) {
		if AddrScope(a) == ScopeLAN && !slices.ContainsFunc(announce, func(x []byte) bool { return bytes.Equal(x, a) }) {
			out = append(out, a)
		}
	}
	return out
}

// DHTMethods are the methods of a node with the DHT: node.dht.info for every admitted peer,
// without a right like node.nat.*, and admin.dht.lookup. dht returns nil until the DHT has
// started.
func DHTMethods(dht func() *NodeDHT, ids DHTMethodIDs) []ServiceMethod {
	started := func() (*DHTService, error) {
		if d := dht(); d != nil {
			if s := ActiveDHT(d).Service; !dhtClosed(s) {
				return s, nil
			}
		}
		return nil, NewCallError(CodeUnreachable, "the DHT is not running yet")
	}
	return []ServiceMethod{
		{Name: DHTInfoName, ID: ids.Info, Describe: dhtInfoDescribe, Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 0 {
				return nil, badRequest("no arguments")
			}
			s, err := started()
			if err != nil {
				return nil, err
			}
			return []any{uint64(s.Port), dhtIsServer(s)}, nil
		}},
		{Name: "admin.dht.lookup", ID: ids.Lookup, Describe: AdminDescribe["admin.dht.lookup"], Handler: func(ctx context.Context, r Request) (any, error) {
			if len(r.Args) != 1 {
				return nil, badRequest("[peer-id]")
			}
			p, ok := r.Args[0].([]byte)
			if !ok {
				return nil, badRequest("peer-id must be bstr")
			}
			peer, err := ParsePeerID(p)
			if err != nil {
				return nil, badRequest("not a valid peer ID")
			}
			s, err := started()
			if err != nil {
				return nil, err
			}
			if record := DHTLookup(ctx, s, peer, nil); record != nil {
				return record, nil
			}
			return nil, nil
		}},
	}
}

// dhtMeetConn: a new connection. If the other side is a server of the DHT, it becomes a start
// contact, with the IP of the connection and the port it names (PLANUNG DH17). Only while the
// table has fewer contacts than one bucket holds, and not over a relay.
func dhtMeetConn(ctx context.Context, r *DHTRun, c *RPCConn) {
	at, ok := directRemote(c)
	if !ok || c.Peer == "" || dhtCount(r.Service) >= DHTBucketSize {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, dhtInfoTimeout)
	defer cancel()
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return
	}
	if _, ok := FindMethod(ms, DHTInfoName); !ok {
		return
	}
	v, err := InvokeName(ctx, c, DHTInfoName, []any{})
	if err != nil {
		return
	}
	if v, ok := v.([]any); ok && len(v) == 2 && v[1] == true {
		if port, ok := v[0].(uint64); ok && port > 0 && port <= 65535 {
			DHTMeet(ctx, r, DHTAddress{IP: net.IP(at.Addr().Unmap().AsSlice()), Port: uint16(port), PeerID: c.Peer})
		}
	}
}
