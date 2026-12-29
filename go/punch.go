package alligator

// Hole punching (SPEC 12.4, PLANUNG 67 step 4b.5, P1–P9): two nodes connected over a relay
// try a direct connection. A calls node.nat.punch at B (both learn each other's
// candidates, A measures the RTT), then sends node.nat.sync; B dials at once, A after
// RTT/2. Both dial from the port they listen on (TCP simultaneous open). A is the Noise
// initiator on every new connection, B the responder. With QUIC only A dials (quic_punch.go).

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
	// PunchMaxAddrs: at most this many candidates per side and transport (P3).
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

// ErrPunchNotReady: the node cannot punch (no listener for TCP or QUIC, "nat" punch off).
var ErrPunchNotReady = errors.New("alligator: hole punching not ready")

// ErrPunchFailed: no direct connection after 3 attempts; the relay stays.
var ErrPunchFailed = errors.New("alligator: hole punching failed")

// punchCtx is what a running node gives the punching.
type punchCtx struct {
	mu       sync.Mutex
	listen   punchAddrs
	observed punchSeen
	calls    map[PeerID][]time.Time
	pending  map[PeerID]punchPending
	running  int
	n        *RunningNode
	server   *tcpServer // serves B's new connections like incoming ones (P6)
}

type punchPending struct {
	targets punchAddrs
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

// punchAllowed: may the address be dialed or offered (P3); loopback: the node listens only there.
func punchAllowed(a netip.AddrPort, loopback bool) bool {
	ip := a.Addr().Unmap()
	return a.Port() != 0 && ip.IsValid() && !ip.IsUnspecified() && !ip.IsMulticast() &&
		!ip.IsLinkLocalUnicast() && (!ip.IsLoopback() || loopback)
}

// PunchCandidates are the own candidates (P3): listening addresses (interfaces for
// 0.0.0.0 and ::) and observed public IPs with each own port; at most 8.
func PunchCandidates(listen []netip.AddrPort, observed []netip.Addr) []netip.AddrPort {
	return punchCandidates(listen, nil, observed, loopbackOnly(listen))
}

// punchCandidates is PunchCandidates with others before them.
func punchCandidates(listen, before []netip.AddrPort, observed []netip.Addr, loopback bool) []netip.AddrPort {
	var out []netip.AddrPort
	add := func(a netip.AddrPort) {
		a = unmapped(a)
		if len(out) < PunchMaxAddrs && punchAllowed(a, loopback) && !slices.Contains(out, a) {
			out = append(out, a)
		}
	}
	for _, a := range before {
		add(a)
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

// punchTargets reads the candidates of the other side (P3); false for a wrong argument. Addresses for
// QUIC are one unless this node has said that it can do that (FeatureQUIC).
func punchTargets(v any, listen punchAddrs, quic bool) (out punchAddrs, ok bool) {
	list, ok := v.([]any)
	if !ok || len(list) == 0 {
		return out, false
	}
	loopback := punchLoopback(listen)
	tcp, udp := 0, 0
	for _, x := range list {
		b, _ := x.([]byte)
		to, count := &out.tcp, &tcp
		a, ok := tcpTarget(b)
		if !ok && quic {
			to, count = &out.quic, &udp
			a, ok = quicTarget(b)
		}
		if *count++; !ok || *count > PunchMaxAddrs {
			return out, false
		}
		if punchAllowed(a, loopback) && !slices.Contains(*to, a) {
			*to = append(*to, a)
		}
	}
	return out, true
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
		"args":   map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "array", "items": map[string]any{"t": "bytes", "max": uint64(64)}, "max": uint64(2 * PunchMaxAddrs)}}},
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
			listen := p.listen
			p.mu.Unlock()
			var targets punchAddrs
			ok := len(r.Args) == 1
			if ok {
				targets, ok = punchTargets(r.Args[0], listen, p.n != nil && p.n.dialsQUIC)
			}
			if !ok {
				return nil, NewCallError(CodeBadRequest, "a list of 1 to 8 ip4/ip6 tcp multiaddrs")
			}
			p.mu.Lock()
			now := time.Now()
			dropPunch(p, now)
			if len(p.calls[r.Peer]) >= PunchPerCaller || p.running >= PunchParallel {
				p.mu.Unlock()
				return nil, NewCallError(CodeTooMany, "node.nat.punch")
			}
			p.calls[r.Peer] = append(p.calls[r.Peer], now)
			p.pending[r.Peer] = punchPending{targets, now, r.Conn}
			p.mu.Unlock()
			octx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			seen := p.seen(octx) // B also needs its public address (D5)
			return punchValue(punchOwn(listen, seen, len(targets.quic) > 0)), nil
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
			var after time.Duration
			for _, t := range v.targets.quic { // there A dials, B only lets it in
				if quicListening(p.n.quic, t) == nil {
					continue
				}
				after = PunchTCPAfter
				wg.Go(func() {
					octx, cancel := context.WithTimeout(context.Background(), PunchTimeout)
					defer cancel()
					punchOpen(octx, p.n, r.Peer, t)
				})
			}
			for _, t := range v.targets.tcp {
				l, ok := localFor(listen.tcp, t)
				if !ok {
					continue
				}
				wg.Go(func() {
					if after > 0 {
						if time.Sleep(after); punchDirect(p.n, r.Peer) {
							return
						}
					}
					dctx, cancel := context.WithTimeout(context.Background(), PunchTimeout)
					defer cancel()
					if c, err := dialFrom(dctx, l, t); err == nil {
						p.server.serveConn(c)
					}
				})
			}
			wg.Wait()
			p.mu.Lock()
			p.running--
			p.mu.Unlock()
			return nil, nil
		}},
	}
}

// seen is how others see this node: asked again when it is over a minute old.
func (p *punchCtx) seen(ctx context.Context) punchSeen {
	p.mu.Lock()
	seen, listen := p.observed, p.listen
	p.mu.Unlock()
	if p.n == nil || time.Since(seen.at) < PunchSeenFor {
		return seen
	}
	if now := askSeen(ctx, PoolAll(p.n.mgr.pool), listen.quic); len(now.ips) > 0 {
		p.mu.Lock()
		p.observed = now
		p.mu.Unlock()
		return now
	}
	return seen
}

// seenIP is what one peer says; dialed: this node dialed it.
type seenIP struct {
	ip     netip.Addr
	dialed bool
}

// seenIPs are the public IPs of this node, out of what each of the peers asked says. The word of a peer that
// came by itself counts only if a second one says the same: else it could name the address of somebody
// else, whom the other side of a punch would then dial (PLANUNG RL7).
func seenIPs(said []seenIP) []netip.Addr {
	votes := map[netip.Addr]int{}
	var out []netip.Addr
	for _, s := range said {
		before := votes[s.ip]
		votes[s.ip]++
		if s.dialed {
			votes[s.ip]++
		}
		if before < 2 && votes[s.ip] >= 2 {
			out = append(out, s.ip)
		}
	}
	return out
}

// askSeen asks up to 3 peers connected over TCP or QUIC how they see this node (12.2), all at once; those
// first that see a port at which it listens (quic).
func askSeen(ctx context.Context, conns []*RPCConn, quic []netip.AddrPort) punchSeen {
	conns = slices.DeleteFunc(conns, func(c *RPCConn) bool {
		_, ok := directRemote(c)
		return !ok || ProbeConn(c)
	})
	first := slices.DeleteFunc(slices.Clone(conns), func(c *RPCConn) bool { return !quicFromListener(quic, c) })
	others := slices.DeleteFunc(conns, func(c *RPCConn) bool { return quicFromListener(quic, c) })
	ask := slices.Concat(first, others)
	ask = ask[:min(len(ask), 3)]
	answers := make([][]byte, len(ask))
	var wg sync.WaitGroup
	for i, c := range ask {
		wg.Go(func() {
			cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			if v, err := AskObserved(cctx, c); err == nil {
				answers[i], _ = v.([]byte)
			}
		})
	}
	wg.Wait()
	seen := punchSeen{at: time.Now()}
	said := make([]seenIP, 0, len(answers))
	for i, b := range answers {
		if ip, ok := maIP(b); ok && AddrScope(b) == ScopePublic {
			said = append(said, seenIP{ip, ask[i].SC.Initiator})
		}
	}
	believed := seenIPs(said)
	for i, b := range answers {
		ip, ok := maIP(b)
		if !ok || !slices.Contains(believed, ip) {
			continue
		}
		seen.ips = append(seen.ips, ip)
		if a, ok := quicTarget(b); ok && i < len(first) {
			seen.quic = append(seen.quic, a)
		}
	}
	return seen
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
	listen := p.listen
	p.mu.Unlock()
	// addresses for QUIC only to a node that knows them, others answer 400
	quic := n.dialsQUIC && saysFeature(relayed, FeatureQUIC)
	if len(listen.tcp) == 0 && (len(listen.quic) == 0 || !quic) {
		return nil, ErrPunchNotReady
	}
	peer := relayed.SC.RemotePeerID
	for range PunchAttempts {
		own := punchValue(punchOwn(listen, p.seen(ctx), quic))
		t0 := time.Now()
		answer, err := InvokeName(ctx, relayed, "node.nat.punch", []any{own})
		if err != nil {
			return nil, err
		}
		rtt := time.Since(t0)
		targets, ok := punchTargets(answer, listen, quic)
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

func punchOnce(ctx context.Context, n *RunningNode, relayed *RPCConn, peer PeerID, listen, targets punchAddrs, rtt time.Duration) *RPCConn {
	type pair struct{ l, t netip.AddrPort }
	var pairs []pair
	type overQUIC struct {
		e *QUICEndpoint
		t netip.AddrPort
	}
	var quic []overQUIC
	for _, t := range targets.quic {
		if e := quicListening(n.quic, t); e != nil {
			quic = append(quic, overQUIC{e, t})
		}
	}
	conns := make(chan net.Conn, 2*PunchMaxAddrs)
	waitersMu.Lock()
	for _, t := range targets.tcp {
		if l, ok := localFor(listen.tcp, t); ok {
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
	if len(pairs)+len(quic) == 0 || Notify(ctx, relayed, "node.nat.sync") != nil {
		return nil
	}
	// A is the Noise initiator on every new connection (P6); the first one wins (P7)
	cfg := n.Setup.Handshake
	cfg.Remote = peer
	rpc := rpcFor(n.nc.RPCFunc(), peer) // the own tokens for peer (PLANUNG EL26)
	hello := Hello{Features: n.nc.Features(), ManifestHash: n.svc.ManifestHash, TokenRefs: TokenRefsOf(rpc.Tokens)}
	won := make(chan *SecureConn, 3*PunchMaxAddrs)
	// whatever comes after the end of this attempt is closed (RL7)
	defer func() {
		go func() {
			for over := time.After(2 * PunchTimeout); ; {
				select {
				case c := <-conns:
					c.Close()
				case x := <-won:
					closeConn(x)
				case <-over:
					return
				}
			}
		}()
	}()
	win := func(sc *SecureConn) {
		select {
		case won <- sc:
		default:
			closeConn(sc)
		}
	}
	actx, cancel := context.WithTimeout(ctx, PunchTimeout)
	defer cancel()
	select {
	case <-time.After(rtt / 2):
	case <-actx.Done():
		return nil
	}
	var after time.Duration
	for _, x := range quic {
		after = PunchTCPAfter
		go func() {
			if c, err := DialQUIC(actx, x.e, net.UDPAddrFromAddrPort(x.t), cfg, hello); err == nil {
				win(c.Control)
			}
		}()
	}
	for _, x := range pairs {
		go func() {
			select {
			case <-time.After(after):
			case <-actx.Done():
				return
			}
			if c, err := dialFrom(actx, x.l, x.t); err == nil {
				select {
				case conns <- c:
				default:
					c.Close()
				}
			}
		}()
	}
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
				win(sc)
			}()
		case sc := <-won:
			return adoptConn(n, sc, rpc)
		case <-actx.Done():
			return nil
		}
	}
}
