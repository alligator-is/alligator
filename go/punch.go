package alligator

// Hole punching (SPEC 12.4, PLANUNG 67 step 4b.5, P1–P9): two nodes connected over a relay
// try a direct connection. A calls node.nat.punch at B (both learn each other's
// candidates, A measures the RTT), then sends node.nat.sync; B dials at once, A after
// RTT/2. Both dial from the port they listen on (TCP simultaneous open). A is the Noise
// initiator on every new connection, B the responder.

import (
	"context"
	"errors"
	"maps"
	"net"
	"net/netip"
	"slices"
	"sync"
	"time"
)

// PunchIDs are the default IDs (SPEC 7.1).
var PunchIDs = struct{ Punch, Sync uint64 }{61, 62}

const (
	// PunchMaxAddrs: at most this many candidates per side (P3).
	PunchMaxAddrs = 8
	// PunchTimeout: deadline for dialing and handshake of one attempt (P5).
	PunchTimeout = 5 * time.Second
	// PunchAttempts before staying with the relay (P7).
	PunchAttempts = 3
	// PunchPerCaller per minute and PunchParallel in the node (P4).
	PunchPerCaller = 3
	// PunchParallel: at most this many hole punching attempts at once in the node (SPEC 12.4).
	PunchParallel = 4
	// PunchSyncWindow: node.nat.sync counts only this long after node.nat.punch (P4).
	PunchSyncWindow = 10 * time.Second
)

// ErrPunchNotReady: the node cannot punch (no TCP listener, "nat" punch off).
var ErrPunchNotReady = errors.New("alligator: hole punching not ready")

// ErrPunchFailed: no direct connection after 3 attempts; the relay stays.
var ErrPunchFailed = errors.New("alligator: hole punching failed")

// punchCtx is what a running node gives the punching.
type punchCtx struct {
	mu       sync.Mutex
	listen   []netip.AddrPort
	observed []netip.Addr
	calls    map[PeerID][]time.Time
	pending  map[PeerID]punchPending
	running  int
	n        *RunningNode
	server   *tcpServer // serves B's new connections like incoming ones (P6)
}

type punchPending struct {
	targets []netip.AddrPort
	at      time.Time
	conn    *RPCConn
}

func newPunchCtx() *punchCtx {
	return &punchCtx{calls: map[PeerID][]time.Time{}, pending: map[PeerID]punchPending{}}
}

// sweepPunch removes what limits nothing any more (13.3): calls of node.nat.punch over a minute
// old and the candidates of the other side for which node.nat.sync comes too late (P4).
func sweepPunch(p *punchCtx, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	dropPunch(p, now)
}

// dropPunch is sweepPunch under p.mu.
func dropPunch(p *punchCtx, now time.Time) {
	for k, ts := range p.calls {
		p.calls[k] = slices.DeleteFunc(ts, func(t time.Time) bool { return now.Sub(t) >= time.Minute })
	}
	maps.DeleteFunc(p.calls, func(_ PeerID, ts []time.Time) bool { return len(ts) == 0 })
	maps.DeleteFunc(p.pending, func(_ PeerID, v punchPending) bool { return now.Sub(v.at) >= PunchSyncWindow })
}

type punchKey struct {
	port   int
	remote netip.AddrPort
}

var (
	waitersMu sync.Mutex
	waiters   = map[punchKey]chan net.Conn{}
)

// punchTake hands a connection accepted on port to a running attempt (P6).
func punchTake(port int, conn net.Conn) bool {
	t, ok := conn.RemoteAddr().(*net.TCPAddr)
	if !ok {
		return false
	}
	k := punchKey{port, unmapped(t.AddrPort())}
	waitersMu.Lock()
	ch, ok := waiters[k]
	waitersMu.Unlock()
	if !ok {
		return false
	}
	select {
	case ch <- conn:
		return true
	default:
		return false
	}
}

func unmapped(a netip.AddrPort) netip.AddrPort {
	return netip.AddrPortFrom(a.Addr().Unmap().WithZone(""), a.Port())
}

// listenShared listens so that a socket can dial from the same port (P5).
// The family follows the host: on 0.0.0.0 Go would otherwise listen dual-stack and report
// [::], and the IPv4 candidates would be lost (finding in 4b.6).
func listenShared(ctx context.Context, addr string) (net.Listener, error) {
	lc := net.ListenConfig{Control: reuseControl}
	return lc.Listen(ctx, listenNetwork(addr), addr)
}

// listenNetwork is the network for a listening address: the family follows the host, so
// 0.0.0.0 listens only over IPv4 and :: only over IPv6 (PLANUNG J1). With "tcp" Go listens
// dual-stack on both; a second entry with the same port then fails.
func listenNetwork(addr string) string {
	if host, _, err := net.SplitHostPort(addr); err == nil {
		if ip, err := netip.ParseAddr(host); err == nil {
			if ip.Is4() {
				return "tcp4"
			}
			return "tcp6"
		}
	}
	return "tcp"
}

// dialFrom dials target from the own listening address local (P5).
func dialFrom(ctx context.Context, local, target netip.AddrPort) (net.Conn, error) {
	d := net.Dialer{LocalAddr: net.TCPAddrFromAddrPort(local), Control: reuseControl}
	return d.DialContext(ctx, "tcp", target.String())
}

// loopbackOnly: the node itself listens only on loopback (P3).
func loopbackOnly(listen []netip.AddrPort) bool {
	if len(listen) == 0 {
		return false
	}
	for _, l := range listen {
		if !l.Addr().Unmap().IsLoopback() {
			return false
		}
	}
	return true
}

// punchAllowed: may the address be dialed or offered (P3).
func punchAllowed(a netip.AddrPort, listen []netip.AddrPort) bool {
	ip := a.Addr().Unmap()
	return a.Port() != 0 && ip.IsValid() && !ip.IsUnspecified() && !ip.IsMulticast() &&
		!ip.IsLinkLocalUnicast() && (!ip.IsLoopback() || loopbackOnly(listen))
}

// PunchCandidates are the own candidates (P3): listening addresses (interfaces for
// 0.0.0.0 and ::) and observed public IPs with each own port; at most 8.
func PunchCandidates(listen []netip.AddrPort, observed []netip.Addr) []netip.AddrPort {
	var out []netip.AddrPort
	add := func(a netip.AddrPort) {
		a = unmapped(a)
		if len(out) >= PunchMaxAddrs || !punchAllowed(a, listen) {
			return
		}
		for _, x := range out {
			if x == a {
				return
			}
		}
		out = append(out, a)
	}
	for _, l := range listen {
		if l.Addr().IsUnspecified() {
			for _, b := range LocalIPs(l.Addr().String()) {
				if ip, ok := netip.AddrFromSlice(b); ok && ip.Unmap().Is4() == l.Addr().Unmap().Is4() {
					add(netip.AddrPortFrom(ip, l.Port()))
				}
			}
		} else {
			add(l)
		}
	}
	for _, ip := range observed {
		for _, l := range listen {
			if ip.Unmap().Is4() == l.Addr().Unmap().Is4() {
				add(netip.AddrPortFrom(ip, l.Port()))
			}
		}
	}
	return out
}

// PunchTargets reads the candidates of the other side (P3); false for a wrong argument.
func PunchTargets(v any, listen []netip.AddrPort) ([]netip.AddrPort, bool) {
	list, ok := v.([]any)
	if !ok || len(list) == 0 || len(list) > PunchMaxAddrs {
		return nil, false
	}
	out := []netip.AddrPort{}
	for _, x := range list {
		b, ok := x.([]byte)
		if !ok {
			return nil, false
		}
		cs, err := MultiaddrComponents(b)
		if err != nil || len(cs) != 2 || cs[1].Code != MaTCP || cs[0].Code != MaIP4 && cs[0].Code != MaIP6 {
			return nil, false
		}
		ip, _ := netip.AddrFromSlice(cs[0].Value)
		port := uint16(cs[1].Value[0])<<8 | uint16(cs[1].Value[1])
		a := unmapped(netip.AddrPortFrom(ip, port))
		if !punchAllowed(a, listen) {
			continue
		}
		dup := false
		for _, y := range out {
			dup = dup || y == a
		}
		if !dup {
			out = append(out, a)
		}
	}
	return out, true
}

func addrsValue(a []netip.AddrPort) []any {
	out := make([]any, len(a))
	for i, x := range a {
		out[i] = SocketMultiaddr(x)
	}
	return out
}

// localFor is the own listening address to dial target from (same family).
func localFor(listen []netip.AddrPort, target netip.AddrPort) (netip.AddrPort, bool) {
	for _, l := range listen {
		if l.Addr().Unmap().Is4() == target.Addr().Unmap().Is4() {
			return l, true
		}
	}
	return netip.AddrPort{}, false
}

var punchDescribe = map[string]map[string]any{
	"node.nat.punch": {"desc": "exchanges candidates for a direct connection; only over a relay (12.4)",
		"args":   map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "array", "items": map[string]any{"t": "bytes", "max": uint64(64)}, "max": uint64(PunchMaxAddrs)}}},
		"result": map[string]any{"t": "array", "items": map[string]any{"t": "bytes"}}, "timeoutS": uint64(10)},
	"node.nat.sync": {"desc": "both sides dial now (12.4)", "args": map[string]any{"t": "tuple", "elems": []any{}}},
}

// punchMethods: node.nat.punch and node.nat.sync (P1).
func punchMethods(p *punchCtx) []ServiceMethod {
	return []ServiceMethod{
		{Name: "node.nat.punch", ID: PunchIDs.Punch, Describe: punchDescribe["node.nat.punch"], Handler: func(_ context.Context, r Request) (any, error) {
			if _, ok := directRemote(r.Conn); ok || r.Conn.SC.Conn.RemoteAddr().Network() != "relay" {
				return nil, NewCallError(CodeForbidden, "only over a relay")
			}
			p.mu.Lock()
			listen, observed := p.listen, p.observed
			p.mu.Unlock()
			var targets []netip.AddrPort
			ok := len(r.Args) == 1
			if ok {
				targets, ok = PunchTargets(r.Args[0], listen)
			}
			if !ok {
				return nil, NewCallError(CodeBadRequest, "a list of 1 to 8 ip4/ip6 tcp multiaddrs")
			}
			if len(observed) == 0 && p.n != nil { // B also needs its public IP (D5)
				octx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				p.refreshObserved(octx)
				cancel()
				p.mu.Lock()
				observed = p.observed
				p.mu.Unlock()
			}
			p.mu.Lock()
			defer p.mu.Unlock()
			now := time.Now()
			dropPunch(p, now)
			if len(p.calls[r.Peer]) >= PunchPerCaller || p.running >= PunchParallel {
				return nil, NewCallError(CodeTooMany, "node.nat.punch")
			}
			p.calls[r.Peer] = append(p.calls[r.Peer], now)
			p.pending[r.Peer] = punchPending{targets, now, r.Conn}
			return addrsValue(PunchCandidates(listen, observed)), nil
		}},
		{Name: "node.nat.sync", ID: PunchIDs.Sync, Kind: KindNotify, Describe: punchDescribe["node.nat.sync"], Handler: func(ctx context.Context, r Request) (any, error) {
			p.mu.Lock()
			v, ok := p.pending[r.Peer]
			delete(p.pending, r.Peer)
			ok = ok && time.Since(v.at) < PunchSyncWindow && v.conn == r.Conn && p.server != nil
			if ok {
				p.running++
			}
			listen := p.listen
			p.mu.Unlock()
			if !ok {
				return nil, nil
			}
			// B: dial every candidate of A at once, serve like an incoming connection (P6)
			var wg sync.WaitGroup
			for _, t := range v.targets {
				l, ok := localFor(listen, t)
				if !ok {
					continue
				}
				wg.Add(1)
				go func() {
					defer wg.Done()
					dctx, cancel := context.WithTimeout(context.Background(), PunchTimeout)
					defer cancel()
					if c, err := dialFrom(dctx, l, t); err == nil {
						p.server.serveConn(c)
					}
				}()
			}
			wg.Wait()
			p.mu.Lock()
			p.running--
			p.mu.Unlock()
			return nil, nil
		}},
	}
}

// refreshObserved asks up to 3 peers connected over TCP or QUIC how they see this node (12.2)
// and keeps the public IPs.
func (p *punchCtx) refreshObserved(ctx context.Context) {
	conns := PoolAll(p.n.mgr.pool)
	var ips []netip.Addr
	asked := 0
	for _, c := range conns {
		if _, ok := directRemote(c); !ok || ProbeConn(c) || asked >= 3 {
			continue
		}
		asked++
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		v, err := AskObserved(cctx, c)
		cancel()
		b, ok := v.([]byte)
		if err != nil || !ok || AddrScope(b) != ScopePublic {
			continue
		}
		cs, err := MultiaddrComponents(b)
		if err != nil || len(cs) == 0 {
			continue
		}
		if ip, ok := netip.AddrFromSlice(cs[0].Value); ok {
			ips = append(ips, ip.Unmap())
		}
	}
	if len(ips) > 0 {
		p.mu.Lock()
		p.observed = ips
		p.mu.Unlock()
	}
}

// HolePunch (P5–P8): A tries a direct connection to the peer of relayed (a connection over
// a relay), at most 3 times. On success it returns the direct connection and closes the
// relayed one gracefully.
func HolePunch(ctx context.Context, n *RunningNode, relayed *RPCConn) (*RPCConn, error) {
	p := n.punch
	if p == nil {
		return nil, ErrPunchNotReady
	}
	p.mu.Lock()
	listen, noObserved := p.listen, len(p.observed) == 0
	p.mu.Unlock()
	if len(listen) == 0 {
		return nil, ErrPunchNotReady
	}
	if noObserved {
		p.refreshObserved(ctx)
	}
	peer := relayed.SC.RemotePeerID
	for range PunchAttempts {
		p.mu.Lock()
		own := PunchCandidates(listen, p.observed)
		p.mu.Unlock()
		t0 := time.Now()
		answer, err := InvokeName(ctx, relayed, "node.nat.punch", []any{addrsValue(own)})
		if err != nil {
			return nil, err
		}
		rtt := time.Since(t0)
		targets, ok := PunchTargets(answer, listen)
		if !ok {
			return nil, ErrPunchFailed
		}
		if c := punchOnce(ctx, n, relayed, peer, listen, targets, rtt); c != nil {
			// calls still running over the relay finish first (5.2, 12.4)
			GoawayRPC(relayed, GoawayDirect, 0, 0)
			return c, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	return nil, ErrPunchFailed
}

func punchOnce(ctx context.Context, n *RunningNode, relayed *RPCConn, peer PeerID, listen, targets []netip.AddrPort, rtt time.Duration) *RPCConn {
	type pair struct{ l, t netip.AddrPort }
	var pairs []pair
	conns := make(chan net.Conn, 2*PunchMaxAddrs)
	waitersMu.Lock()
	for _, t := range targets {
		if l, ok := localFor(listen, t); ok {
			pairs = append(pairs, pair{l, t})
			waiters[punchKey{int(l.Port()), t}] = conns
		}
	}
	waitersMu.Unlock()
	defer func() {
		waitersMu.Lock()
		for _, x := range pairs {
			delete(waiters, punchKey{int(x.l.Port()), x.t})
		}
		waitersMu.Unlock()
	}()
	if len(pairs) == 0 || Notify(ctx, relayed, "node.nat.sync") != nil {
		return nil
	}
	actx, cancel := context.WithTimeout(ctx, PunchTimeout)
	defer cancel()
	select {
	case <-time.After(rtt / 2):
	case <-actx.Done():
		return nil
	}
	for _, x := range pairs {
		go func() {
			if c, err := dialFrom(actx, x.l, x.t); err == nil {
				select {
				case conns <- c:
				default:
					c.Close()
				}
			}
		}()
	}
	// A is the Noise initiator on every new connection (P6); the first one wins (P7)
	cfg := n.Setup.Handshake
	cfg.Remote = peer
	rpc := rpcFor(n.nc.RPCFunc(), peer) // the own tokens for peer (PLANUNG EL26)
	hello := Hello{Features: n.nc.Features(), ManifestHash: n.svc.ManifestHash, TokenRefs: TokenRefsOf(rpc.Tokens)}
	won := make(chan *SecureConn, 2*PunchMaxAddrs)
	for {
		select {
		case c := <-conns:
			go func() {
				hctx, hcancel := context.WithTimeout(actx, PunchTimeout)
				defer hcancel()
				sc, err := InitiateHello(hctx, c, cfg, hello)
				if err != nil {
					c.Close()
					return
				}
				select {
				case won <- sc:
				default:
					sc.Conn.Close()
				}
			}()
		case sc := <-won:
			go func() { // later winners are closed
				for {
					select {
					case x := <-won:
						x.Conn.Close()
					case <-time.After(PunchTimeout):
						return
					}
				}
			}()
			return adoptConn(n, sc, rpc)
		case <-actx.Done():
			return nil
		}
	}
}
