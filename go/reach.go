package alligator

// Reachability of the own node (SPEC 12.2, PLANUNG 67 step 4b.2, E1–E6): helpers are
// connected peers that offer node.nat.dialback; three of them dial each candidate back,
// the majority decides; only addresses that work stay in the own record.

import (
	"bytes"
	"context"
	"net/netip"
	"slices"
	"sync"
	"time"
)

const (
	// ReachHelpers answer per candidate; two equal answers decide (E3).
	ReachHelpers = 3
	// ReachCallTimeout is the deadline for one node.nat.dialback (E3).
	ReachCallTimeout = 10 * time.Second
	// ReachMaxCandidates: at most this many candidates (E2).
	ReachMaxCandidates = 8
	// ReachEvery: a new check after this long, after unknown already after ReachRetry (E1).
	ReachEvery = 30 * time.Minute
	// ReachRetry: after the result unknown, the next check comes after this long (SPEC 12.2).
	ReachRetry = 5 * time.Minute
	// ReachTick: how often the node looks whether a check is due (no traffic, E1).
	ReachTick = 30 * time.Second

	// ReachPublic: a candidate is reachable over TCP, so everybody gets through; the node publishes direct
	// addresses (SPEC 12.2).
	ReachPublic = "public"
	// ReachPrivate: checked, and none is reachable over TCP; the node publishes relay addresses.
	ReachPrivate = "private"
	// ReachUnknown: nothing decided; the node publishes direct and relay addresses.
	ReachUnknown = "unknown"
)

// Reach is the result of a check (E3).
type Reach struct {
	State       string
	Reachable   [][]byte
	Unreachable [][]byte
}

// NatHelpers returns connected peers that offer node.nat.dialback, one per peer ID (E1).
func NatHelpers(ctx context.Context, conns []*RPCConn) []*RPCConn {
	var out []*RPCConn
	seen := map[PeerID]bool{}
	for _, c := range conns {
		if c.Peer == "" || seen[c.Peer] || Closed(c) {
			continue
		}
		cctx, cancel := context.WithTimeout(ctx, ReachCallTimeout)
		ms, err := RemoteManifest(cctx, c)
		cancel()
		if err != nil {
			continue
		}
		if _, ok := FindMethod(ms, "node.nat.dialback"); ok {
			seen[c.Peer] = true
			out = append(out, c)
		}
	}
	return out
}

func containsAddr(list [][]byte, a []byte) bool {
	return slices.ContainsFunc(list, func(x []byte) bool { return bytes.Equal(x, a) })
}

// ReachCandidates (E2, PLANUNG J6): the public addresses of the record and every public IP
// the helpers observed, with every own listening port of the same family, first those for TCP, then
// those for QUIC; at most 8, without duplicates. Entries of observed may be nil (no answer).
func ReachCandidates(record, observed [][]byte, listen, quic []netip.AddrPort) [][]byte {
	var out [][]byte
	add := func(a []byte) {
		if !containsAddr(out, a) && len(out) < ReachMaxCandidates {
			out = append(out, a)
		}
	}
	of := func(code uint64, listen []netip.AddrPort, multiaddr func(netip.AddrPort) []byte) {
		for _, a := range record {
			cs, err := MultiaddrComponents(a)
			if err == nil && AddrScope(a) == ScopePublic && len(cs) > 1 && cs[1].Code == code {
				add(a)
			}
		}
		for _, o := range observed {
			ip, ok := maIP(o)
			if !ok || AddrScope(o) != ScopePublic {
				continue
			}
			for _, l := range listen {
				if l.Addr().Unmap().Is4() == ip.Is4() {
					add(multiaddr(netip.AddrPortFrom(ip, l.Port())))
				}
			}
		}
	}
	of(MaTCP, listen, SocketMultiaddr)
	of(MaUDP, quic, quicMultiaddr)
	return out
}

// maIP is the IP of an ip4/ip6 multiaddr.
func maIP(ma []byte) (netip.Addr, bool) {
	cs, err := MultiaddrComponents(ma)
	if err != nil || len(cs) == 0 || cs[0].Code != MaIP4 && cs[0].Code != MaIP6 {
		return netip.Addr{}, false
	}
	ip, ok := netip.AddrFromSlice(cs[0].Value)
	return ip.Unmap(), ok
}

// ReachRecord: the addresses of the own record after a check (E4): without the unreachable
// ones, plus reachable candidates; at most 16 (limit of the record, 9.2).
func ReachRecord(record [][]byte, r Reach) [][]byte {
	out := [][]byte{}
	for _, a := range record {
		if !containsAddr(r.Unreachable, a) {
			out = append(out, a)
		}
	}
	for _, a := range r.Reachable {
		if !containsAddr(out, a) {
			out = append(out, a)
		}
	}
	if len(out) > 16 {
		out = out[:16]
	}
	return out
}

// ObservedAddrs asks the helpers for the addresses they see (node.nat.observed); one entry
// per helper, nil without an answer.
func ObservedAddrs(ctx context.Context, helpers []*RPCConn) [][]byte {
	out := make([][]byte, len(helpers))
	for i, h := range helpers {
		cctx, cancel := context.WithTimeout(ctx, ReachCallTimeout)
		v, err := AskObserved(cctx, h)
		cancel()
		if b, ok := v.([]byte); err == nil && ok {
			out[i] = b
		}
	}
	return out
}

// helpersFor (PLANUNG J5): the helpers that see the node from the IP of the candidate, at
// most 3; node.nat.dialback only tests that IP (12.2), the others would answer 403. For QUIC only
// those that can dial it.
func helpersFor(helpers []*RPCConn, observed [][]byte, ma []byte) []*RPCConn {
	ip, ok := maIP(ma)
	var out []*RPCConn
	for i, h := range helpers {
		if i >= len(observed) || len(out) >= ReachHelpers || !ok {
			break
		}
		if isQUICAddr(ma) && !saysFeature(h, FeatureQUIC) {
			continue
		}
		if o, ok := maIP(observed[i]); ok && o == ip {
			out = append(out, h)
		}
	}
	return out
}

// reachHeard keeps the peers whose handshake has arrived at a listener of this node since the question
// about a candidate, at one for QUIC if it is an address for QUIC, otherwise at another one; nil: no check
// runs.
type reachHeard struct {
	mu    sync.Mutex
	quic  bool
	peers map[PeerID]bool
}

// add is NodeConfig.Heard for TCP and WebSocket.
func (h *reachHeard) add(p PeerID) { h.hear(p, false) }

// addQUIC is NodeConfig.Heard for QUIC.
func (h *reachHeard) addQUIC(p PeerID) { h.hear(p, true) }

func (h *reachHeard) hear(p PeerID, quic bool) {
	h.mu.Lock()
	if h.peers != nil && h.quic == quic {
		h.peers[p] = true
	}
	h.mu.Unlock()
}

func (h *reachHeard) begin(quic bool) {
	h.mu.Lock()
	h.quic, h.peers = quic, map[PeerID]bool{}
	h.mu.Unlock()
}

// end returns the peers heard since begin.
func (h *reachHeard) end() map[PeerID]bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	was := h.peers
	h.peers = nil
	return was
}

// CheckReach checks the candidates (E3, PLANUNG J5): each with up to three helpers that see
// the node from its IP (observed[i] belongs to helpers[i]); with fewer than two such helpers
// the candidate is not checked. With fewer than three helpers nothing is checked and the
// state is unknown. Only TCP makes a node public: browsers and nodes without QUIC, or in a network
// without UDP, need the relay otherwise. A true counts only if the handshake of this helper has arrived
// here (heard): so two that lie cannot tell a node behind NAT that it is public.
func CheckReach(ctx context.Context, helpers []*RPCConn, observed, candidates [][]byte, heard *reachHeard) Reach {
	r := Reach{State: ReachUnknown}
	if len(helpers) < ReachHelpers {
		return r
	}
	checked, open := map[bool]int{}, map[bool]int{} // by isQUICAddr; open: not decided
	public := false
	for _, ma := range candidates {
		ask := helpersFor(helpers, observed, ma)
		if len(ask) < 2 {
			continue
		}
		quic := isQUICAddr(ma)
		checked[quic]++
		heard.begin(quic)
		type answer struct {
			peer PeerID
			v    any
		}
		answers := make(chan answer, len(ask))
		for _, h := range ask {
			go func() {
				cctx, cancel := context.WithTimeout(ctx, ReachCallTimeout)
				defer cancel()
				v, err := InvokeName(cctx, h, "node.nat.dialback", []any{ma})
				if err != nil {
					v = nil // errors do not count (E3)
				}
				answers <- answer{h.Peer, v}
			}()
		}
		var yes []PeerID
		no := 0
		for range ask {
			switch a := <-answers; a.v {
			case true:
				yes = append(yes, a.peer)
			case false:
				no++
			}
		}
		came := heard.end()
		yes = slices.DeleteFunc(yes, func(p PeerID) bool { return !came[p] })
		if len(yes) >= 2 {
			r.Reachable = append(r.Reachable, ma)
			public = public || !quic
		} else if no >= 2 {
			r.Unreachable = append(r.Unreachable, ma)
		} else {
			open[quic]++
		}
	}
	onlyQUIC := checked[false] == 0
	switch {
	case public:
		r.State = ReachPublic
	case checked[onlyQUIC] > 0 && open[onlyQUIC] == 0:
		r.State = ReachPrivate
	}
	return r
}

// reachRecheck returns the recheck of a reachability loop (network change, VM14): it makes the
// check due at once and runs it now, or right after the one running.
func reachRecheck() (recheck func(), signal <-chan struct{}) {
	c := make(chan struct{}, 1)
	return func() {
		select {
		case c <- struct{}{}:
		default: // one is pending already
		}
	}, c
}

// reachLoop checks the reachability when it is due (E1) and keeps the own record and
// admin.status up to date (E4, E5). With announce in node.json the record stays. A signal on
// recheck makes the check due at once (reachRecheck).
func reachLoop(ctx context.Context, rec *ownRecord, listen, quic []netip.AddrPort, heard *reachHeard, recheck <-chan struct{}) {
	admin, base := rec.admin, rec.base
	var last time.Time
	state := ""
	t := time.NewTicker(ReachTick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-recheck:
			state = "" // due at once and on every tick until a check has run (deadline back, E1)
		}
		wait := ReachEvery
		if state == ReachUnknown {
			wait = ReachRetry
		}
		conns := admin.Conns()
		if state != "" && time.Since(last) < wait || len(conns) < ReachHelpers {
			continue
		}
		helpers := NatHelpers(ctx, conns)
		if len(helpers) < ReachHelpers {
			continue
		}
		// every helper, so that each candidate finds those that see its IP (J5)
		helpers = helpers[:min(len(helpers), ReachMaxCandidates)]
		observed := ObservedAddrs(ctx, helpers)
		cands := base
		if rec.mapper != nil { // forwarded addresses are candidates too (D7)
			cands = append(slices.Clone(base), rec.mapper.mapped()...)
		}
		r := CheckReach(ctx, helpers, observed, ReachCandidates(cands, observed, listen, quic), heard)
		rec.setDirect(r.State, ReachRecord(base, r))
		last, state = time.Now(), r.State
	}
}
