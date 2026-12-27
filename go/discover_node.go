package alligator

// The sources of a running node by node.json (VM4, VM22, step 4f.3): which ones run, the
// filter of foreign addresses and the connections for $lookup; then the race with supply
// (discover.go).

import (
	"context"
	"fmt"
	"time"
)

// nodeFinder is what a node needs for finding addresses; set once at the start.
type nodeFinder struct {
	now      func() time.Time
	kNet     func() []byte // the network key that applies now (2.6)
	foreign  func([][]byte) [][]byte
	mdns     *MDNSSearch  // nil without mdns.ask
	pkarr    *PkarrSearch // nil without connect.pkarr, relays in pkarr or at metadata level 2
	mainline bool         // connect.pkarr: also look in the Mainline DHT, if it is on
	lookup   bool
	// relays from relay.use: asked first with $lookup
	relays   []PeerID
	mdnsBind string
}

// loopbackForeign is the filter of foreign addresses with RunOptions.DialLoopback: loopback
// too, still without unspecified addresses, multicast and local paths.
func loopbackForeign(addrs [][]byte) [][]byte {
	var out [][]byte
	for _, a := range addrs {
		switch AddrScope(a) {
		case ScopeUnspecified, ScopeMulticast, ScopeLocal:
		default:
			out = append(out, a)
		}
	}
	return out
}

func newNodeFinder(c NodeConfigFile, keys *NodeKeys, opts RunOptions) nodeFinder {
	f := nodeFinder{now: opts.Now, foreign: DialableForeignAddrs, lookup: c.Connect.Lookup}
	if f.now == nil {
		f.now = time.Now
	}
	if opts.DialLoopback {
		f.foreign = loopbackForeign
	}
	f.kNet = func() []byte { return NetKey(ActiveKey(keys)) }
	if c.MDNS.Ask && c.Metadata != 2 {
		f.mdns = &MDNSSearch{KNet: f.kNet}
	}
	if t := opts.MDNSTest; t != nil {
		f.mdnsBind = t.Bind
		if f.mdns != nil {
			f.mdns.To, f.mdns.Timeout = t.To, t.Timeout
		}
	}
	f.mainline = c.Connect.Pkarr
	if c.Connect.Pkarr && c.Metadata != 2 && len(c.Pkarr) > 0 {
		f.pkarr = &PkarrSearch{Relays: c.Pkarr, KNets: func() [][]byte { return SearchKeys(keys, OlderKeysTried) }, Proxy: c.Proxy}
	}
	for _, t := range c.Relay.Use {
		if b, err := ParseMultiaddr(t); err == nil {
			if _, r, ok := RelayBase(b); ok {
				f.relays = append(f.relays, r)
			}
		}
	}
	return f
}

// lookupConns are the connections for $lookup (VM4): the preferred one per connected peer,
// relays first, then by age of the connection; none over the local transport.
func lookupConns(n *RunningNode, peer PeerID) []*RPCConn {
	seen := map[PeerID]bool{peer: true}
	var relays, others []*RPCConn
	for _, c := range n.Admin.Conns() {
		if seen[c.Peer] {
			continue
		}
		best := PoolPeek(n.mgr.pool, c.Peer)
		if best == nil || LocalConn(best) {
			continue
		}
		seen[c.Peer] = true
		isRelay := false
		for _, r := range n.find.relays {
			isRelay = isRelay || r == c.Peer
		}
		if isRelay {
			relays = append(relays, best)
		} else {
			others = append(others, best)
		}
	}
	return append(relays, others...)
}

// nodeFind dials peer for the connection manager (VM3–VM5): the hints and, with how.search, the
// addresses of all sources in the race with supply.
func nodeFind(ctx context.Context, n *RunningNode, peer PeerID, hints [][]byte, how dialHow) (*RPCConn, error) {
	f := &n.find
	var sources []AddrSource
	var relayHold time.Duration
	if how.search {
		if f.mdns != nil && mdnsAsks(f.mdns, peer, f.now()) {
			relayHold = RelayAfterMDNS
		}
		d := SourceDeps{Book: n.Setup.Lookup.Book, Now: f.now, Foreign: f.foreign, MDNS: f.mdns, Pkarr: f.pkarr}
		if f.lookup {
			d.Lookup = lookupConns(n, peer)
		}
		if m := adminMainline(n.Admin); m != nil && f.mainline {
			d.Mainline = func(ctx context.Context, peer PeerID, found func([][]byte)) {
				MainlineLookup(ctx, m.run.Service, f.kNet(), peer, found)
			}
		}
		if dht := adminDHT(n.Admin); dht != nil {
			d.DHT = func(ctx context.Context, peer PeerID, found func([]byte)) {
				DHTLookup(ctx, ActiveDHT(dht).Service, peer, found)
			}
		}
		sources = AddrSources(d)
	}
	// own connections count for connections and connectionsPerPeer: none dialed beyond (VM17)
	if !OwnConnAllowed(n.nc.Gate, peer) {
		return nil, fmt.Errorf("%w: connection limit reached", ErrLimit)
	}
	dl := nodeDialSetup(n, peer)
	sc, err := RaceFound(ctx, peer, FindOptions{
		Hints:     hints,
		More:      how.more,
		Sources:   sources,
		RelayHold: relayHold,
		QUIC:      dl.opts.QUIC,
		Proxy:     dl.opts.Proxy,
		Attempt: func(ctx context.Context, a []byte) (*SecureConn, error) {
			_, _, viaRelay := RelayBase(a)
			// a relay attempt counts once: its dial to the relay takes no place of its own
			if how.slot {
				release, err := acquireDialUnless(ctx, n.dialLimits, how.waive)
				if err != nil {
					return nil, err
				}
				defer release()
			}
			// over a relay the dial to the relay itself counts its IP
			if !viaRelay && !TakeDialIP(n.dialLimits, a) {
				return nil, fmt.Errorf("%w: too many attempts to this IP in the last minute", ErrLimit)
			}
			at, err := dialAttempt(a, dl.cfg, dl.hello, dl.opts)
			if err != nil {
				return nil, err
			}
			return at(ctx)
		},
		OpenRelay: func(r PeerID) bool { return PoolPeek(n.mgr.pool, r) != nil },
		// a direct attempt that succeeds after a relay path won is taken as well (VM6a)
		Late: func(sc *SecureConn) { adoptConn(n, sc, dl.rpc) },
	})
	if err != nil {
		return nil, err
	}
	return adoptConn(n, sc, dl.rpc), nil
}
