package alligator

import (
	"context"
	"io"
	"maps"
	"net"
	"slices"
	"sync"
	"time"
)

// Limits for connections (SPEC 9.2). The values are recommendations and configurable.

// Limits describes the limits of a node.
type Limits struct {
	Total         int // connections in total
	PerPeer       int // connections per peer ID
	PerIP         int // connections per IPv4 address or IPv6 /64
	Handshakes    int // concurrently running handshakes
	HandshakeRate int // new handshakes per IP and second
	// KeyFetchesPerIP: fetches of the static key per IP and minute (Q9); 0 = KeyFetchesPerIP
	KeyFetchesPerIP int
}

// DefaultLimits are the recommendations from SPEC 9.2.
func DefaultLimits() Limits {
	return Limits{Total: 1024, PerPeer: 4, PerIP: 16, Handshakes: 64, HandshakeRate: 10, KeyFetchesPerIP: KeyFetchesPerIP}
}

type rateWindow struct {
	start time.Time
	n     int
}

// Gate counts connections and handshakes. Safe for multiple goroutines.
type Gate struct {
	mu     sync.Mutex
	limits Limits
	total  int
	// the running handshakes, the oldest first
	handshakes []*Admission
	perIP      map[string]int
	perPeer    map[PeerID]int
	rate       map[string]*rateWindow
	// fetches of the static key per IP within the last minute (9.2, Q9)
	keyFetches map[string][]time.Time
	now        func() time.Time
}

const (
	// KeyFetchesPerIP: default of limits.keyFetchesPerIp, fetches of the static key (4.1)
	// per IP and KeyFetchWindow (9.2, PLANUNG Q9).
	KeyFetchesPerIP = 10
	// KeyFetchWindow is the window of KeyFetchesPerIP: one minute.
	KeyFetchWindow = time.Minute
	// CounterSweep is how often counters per IP that limit nothing any more are removed (13.3,
	// PLANUNG PV19).
	CounterSweep = time.Minute

	// handshakeRateWindow is the window of limits.handshakeRate (9.2).
	handshakeRateWindow = time.Second
)

// Admission is an admitted connection; ReleaseConn frees it.
type Admission struct {
	ip string
	// the relay it came over (12.3), else empty
	relay PeerID
	// once it counts for the peer
	peer     PeerID
	released bool
	// how to close it while its handshake runs; nil: it cannot make room for another one
	close func()
}

// NewGate creates a counter for the limits.
func NewGate(l Limits) *Gate {
	return &Gate{limits: l, perIP: map[string]int{}, perPeer: map[PeerID]int{}, rate: map[string]*rateWindow{}, keyFetches: map[string][]time.Time{}, now: time.Now}
}

// SweepGate removes the counters per IP that limit nothing any more, because their window is
// over (13.3): handshakes per second and fetches of the static key. Whoever is limited now stays
// limited.
func SweepGate(g *Gate) {
	g.mu.Lock()
	defer g.mu.Unlock()
	sweepGate(g, g.now())
}

// sweepGate is SweepGate under g.mu.
func sweepGate(g *Gate, now time.Time) {
	maps.DeleteFunc(g.rate, func(_ string, w *rateWindow) bool { return now.Sub(w.start) >= handshakeRateWindow })
	maps.DeleteFunc(g.keyFetches, func(_ string, ts []time.Time) bool { return allOlder(ts, now, KeyFetchWindow) })
}

// allOlder: is every time in ts at least window ago?
func allOlder(ts []time.Time, now time.Time, window time.Duration) bool {
	return !slices.ContainsFunc(ts, func(t time.Time) bool { return now.Sub(t) < window })
}

// counterSweep calls sweep once a minute (CounterSweep) until ctx ends, so that no counter
// keeps an IP address until the restart (13.3).
func counterSweep(ctx context.Context, sweep func()) {
	t := time.NewTicker(CounterSweep)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			sweep()
		}
	}
}

// sweepListener sweeps the counters of a listener until the returned function is called.
func sweepListener(ctx context.Context, g *Gate) context.CancelFunc {
	ctx, cancel := context.WithCancel(ctx)
	go counterSweep(ctx, func() { SweepGate(g) })
	return cancel
}

// ipKey: IPv4 address or the /64 prefix of an IPv6 address.
func ipKey(addr net.Addr) string {
	if isLocalAddr(addr) {
		return "" // local transport: no limits per IP (AdmitConn)
	}
	var ip net.IP
	switch a := addr.(type) {
	case *net.TCPAddr:
		ip = a.IP
	case WSForwardedAddr: // client behind a trusted proxy (3.1)
		ip = a.IP.AsSlice()
	case *net.UDPAddr:
		ip = a.IP
	default:
		host, _, err := net.SplitHostPort(addr.String())
		if err != nil {
			return addr.String()
		}
		ip = net.ParseIP(host)
	}
	if k, ok := ipKeyOf(ip); ok {
		return k
	}
	return addr.String()
}

// AdmitConn checks a new connection before the handshake: in total, per IP, running
// handshakes and handshakes per IP and second. false = close immediately. For the local
// transport (11.1) and over a relay (12.3) only Total and Handshakes apply, not the limits per IP (9.2). How
// many come over a relay, and how fast, RelayListen decides (PLANUNG RL2).
func AdmitConn(g *Gate, remote net.Addr) (*Admission, bool) { return admitConn(g, remote, nil) }

// admitConn is AdmitConn for a connection that close ends if its handshake has to make room for another one.
func admitConn(g *Gate, remote net.Addr, close func()) (*Admission, bool) {
	a := &Admission{ip: ipKey(remote), close: close}
	if r, ok := remote.(relayAddr); ok {
		a.relay = r.relay
	}
	oldest, ok := enterGate(g, a)
	if oldest != nil {
		oldest.close()
	}
	if !ok {
		return nil, false
	}
	return a, true
}

// enterGate counts a if the limits allow it; oldest is the handshake that has made room for it.
func enterGate(g *Gate, a *Admission) (oldest *Admission, ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	ip := a.ip
	if ip == "" {
		if g.total >= g.limits.Total {
			return nil, false
		}
		return startHandshake(g, a)
	}
	now := g.now()
	w := g.rate[ip]
	if w == nil || now.Sub(w.start) >= handshakeRateWindow {
		if len(g.rate) > 10_000 {
			sweepGate(g, now)
		}
		w = &rateWindow{start: now}
		g.rate[ip] = w
	}
	l := g.limits
	if g.total >= l.Total || g.perIP[ip] >= l.PerIP || w.n >= l.HandshakeRate {
		return nil, false
	}
	if oldest, ok = startHandshake(g, a); ok {
		w.n++
		g.perIP[ip]++
	}
	return oldest, ok
}

// startHandshake counts a as a running handshake (under g.mu). If there is no room, the oldest one goes: a
// handshake takes a few round trips, so what has been there longest is most likely a connection that sends
// nothing, and those must not keep others out (9.2, PLANUNG HS2). Those over one relay get a quarter of the
// places, because nobody sees from whom they are; above it the oldest of the same relay goes (RL2). The caller
// closes it.
func startHandshake(g *Gate, a *Admission) (oldest *Admission, ok bool) {
	full := g.handshakes
	if a.relay != "" {
		same := slices.DeleteFunc(slices.Clone(full), func(x *Admission) bool { return x.relay != a.relay })
		if len(same) >= max(1, g.limits.Handshakes/4) {
			full = same
		}
	}
	if len(full) < len(g.handshakes) || len(g.handshakes) >= g.limits.Handshakes {
		if len(full) == 0 || full[0].close == nil {
			return nil, false
		}
		oldest = full[0]
		releaseConn(g, oldest)
	}
	g.total++
	g.handshakes = append(g.handshakes, a)
	return oldest, true
}

// RejectReason says which limit made AdmitConn reject (for the audit log, 9.3):
// total, ip, rate or handshakes.
func RejectReason(g *Gate, remote net.Addr) string {
	g.mu.Lock()
	defer g.mu.Unlock()
	ip := ipKey(remote)
	l := g.limits
	switch {
	case g.total >= l.Total:
		return "total"
	case g.perIP[ip] >= l.PerIP:
		return "ip"
	case g.rate[ip] != nil && g.rate[ip].n >= l.HandshakeRate:
		return "rate"
	}
	// a full table alone refuses nobody as long as the oldest handshake can make room (HS2)
	return "handshakes"
}

// PeerFull: has this peer as many connections as it may have? Then its HELLO is not answered.
func PeerFull(g *Gate, peer PeerID) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.perPeer[peer] >= g.limits.PerPeer
}

// AdmitPeer counts the peer ID once the peer has sent a valid message. false = close the connection.
func AdmitPeer(g *Gate, a *Admission, peer PeerID) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if a.released || g.perPeer[peer] >= g.limits.PerPeer {
		return false
	}
	g.perPeer[peer]++
	a.peer = peer
	return true
}

// AdmitKeyFetch counts a fetch of the static key (4.1, HELLO_I without kem-ct-r): at most
// limits.keyFetchesPerIp per IP and minute, then the handshake fails silently (9.2, Q9). The local
// transport (ip "") does not count.
func AdmitKeyFetch(g *Gate, a *Admission) bool {
	if a.ip == "" {
		return true
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	recent := slices.DeleteFunc(g.keyFetches[a.ip], func(t time.Time) bool { return now.Sub(t) >= KeyFetchWindow })
	max := g.limits.KeyFetchesPerIP
	if max <= 0 {
		max = KeyFetchesPerIP
	}
	ok := len(recent) < max
	if ok {
		recent = append(recent, now)
	}
	g.keyFetches[a.ip] = recent
	if len(g.keyFetches) > 10_000 {
		sweepGate(g, now)
	}
	return ok
}

// OwnConnAllowed: may the node open a connection of its own to peer? Own connections count
// for connections and connectionsPerPeer like accepted ones (9.2, PLANUNG VM17).
func OwnConnAllowed(g *Gate, peer PeerID) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.total < g.limits.Total && g.perPeer[peer] < g.limits.PerPeer
}

// CountOwnConn counts an own connection; the returned function releases it when it ends.
func CountOwnConn(g *Gate, peer PeerID) func() {
	g.mu.Lock()
	g.total++
	g.perPeer[peer]++
	g.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			g.mu.Lock()
			defer g.mu.Unlock()
			g.total--
			if g.perPeer[peer]--; g.perPeer[peer] <= 0 {
				delete(g.perPeer, peer)
			}
		})
	}
}

// HandshakeDone ends counting as a running handshake.
func HandshakeDone(g *Gate, a *Admission) {
	g.mu.Lock()
	defer g.mu.Unlock()
	endHandshake(g, a)
}

// endHandshake is HandshakeDone under g.mu.
func endHandshake(g *Gate, a *Admission) {
	if i := slices.Index(g.handshakes, a); i >= 0 {
		g.handshakes = slices.Delete(g.handshakes, i, i+1)
	}
}

// ReleaseConn frees a connection (also after a failed handshake).
func ReleaseConn(g *Gate, a *Admission) {
	g.mu.Lock()
	defer g.mu.Unlock()
	releaseConn(g, a)
}

// releaseConn is ReleaseConn under g.mu.
func releaseConn(g *Gate, a *Admission) {
	if a.released {
		return
	}
	a.released = true
	endHandshake(g, a)
	g.total--
	if a.ip != "" {
		if g.perIP[a.ip]--; g.perIP[a.ip] <= 0 {
			delete(g.perIP, a.ip)
		}
	}
	if a.peer != "" {
		if g.perPeer[a.peer]--; g.perPeer[a.peer] <= 0 {
			delete(g.perPeer, a.peer)
		}
	}
}

// NodeConfig describes a listening node.
type NodeConfig struct {
	Accept AcceptConfig
	Hello  Hello
	// Features, if set, returns the bits of every new HELLO instead of those in Hello: they change
	// while a node runs (FeatureRenewed).
	Features func() uint64
	RPC      RPCConfig
	Limits   Limits // empty = DefaultLimits()
	// OnConn is called for every finished connection (optional).
	OnConn func(*RPCConn)
	// Heard, if set, hears of each peer whose handshake arrives at a listener, before it counts as a
	// connection (12.2: a helper that dials back).
	Heard func(PeerID)
	// RPCFunc, if set, returns the settings of every new connection instead of RPC
	// (e.g. NodeRPC: own tokens that change at runtime).
	RPCFunc func() RPCConfig
	// Gate, if set, is the counter for the limits shared with other listeners (TCP and
	// WebSocket count together, PLANUNG WSB6); otherwise every listener has its own.
	Gate *Gate
}

// ServeListener accepts connections, applies the limits from 9.2, exchanges HELLOs
// and starts the call layer. Ends when ctx ends or the listener closes.
func ServeListener(ctx context.Context, ln net.Listener, svc *Service, cfg NodeConfig) error {
	return serveListenerWith(ctx, ln, newTCPServer(svc, cfg))
}

// tcpServer is what the connections of a listener share: limits, settings, own HELLO.
type tcpServer struct {
	g     *Gate
	cfg   NodeConfig
	svc   *Service
	local Hello
}

func newTCPServer(svc *Service, cfg NodeConfig) *tcpServer {
	if cfg.Limits == (Limits{}) {
		cfg.Limits = DefaultLimits()
	}
	local := cfg.Hello
	local.ManifestHash = svc.ManifestHash
	g := cfg.Gate
	if g == nil {
		g = NewGate(cfg.Limits)
	}
	return &tcpServer{g: g, cfg: cfg, svc: svc, local: local}
}

// serveListenerWith accepts for s; a connection that a running hole punch waits for goes
// to it (12.4, P6).
func serveListenerWith(ctx context.Context, ln net.Listener, s *tcpServer) error {
	go func() {
		<-ctx.Done()
		ln.Close()
	}()
	defer sweepListener(ctx, s.g)()
	port := 0
	if t, ok := ln.Addr().(*net.TCPAddr); ok {
		port = t.Port
	}
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if port != 0 && punchTake(port, conn) {
			continue
		}
		s.serveConn(conn)
	}
}

// serveConn admits a connection as the responder (9.2) and serves it.
func (s *tcpServer) serveConn(conn net.Conn) {
	a, ok := s.admit(conn, conn.RemoteAddr())
	if !ok {
		return
	}
	go s.serveAdmitted(conn.RemoteAddr(), overConn(conn), a, s.cfg.Accept)
}

// admit counts a new connection from remote (9.2); if a limit is reached it logs the
// rejection, closes conn and returns false.
func (s *tcpServer) admit(conn io.Closer, remote net.Addr) (*Admission, bool) {
	reject := func(detail string) {
		if log := s.rpc().Audit; log != nil {
			Audit(log, "rejected", nil, hostOf(remote), detail, time.Now())
		}
		conn.Close()
	}
	a, ok := admitConn(s.g, remote, func() { reject("handshakes") })
	if !ok {
		reject(RejectReason(s.g, remote))
	}
	return a, ok
}

func (s *tcpServer) rpc() RPCConfig {
	if s.cfg.RPCFunc != nil {
		return s.cfg.RPCFunc()
	}
	return s.cfg.RPC
}

// helloFunc is the handshake as responder on one connection (AcceptHelloFor, AcceptQUICHello).
type helloFunc func(cfg AcceptConfig, local Hello, check func(Hello) error, refsFor func(PeerID) [][]byte) (*SecureConn, error)

func overConn(conn net.Conn) helloFunc {
	return func(cfg AcceptConfig, local Hello, check func(Hello) error, refsFor func(PeerID) [][]byte) (*SecureConn, error) {
		return AcceptHelloFor(conn, cfg, local, check, refsFor)
	}
}

// serveAdmitted exchanges the HELLOs on an admitted connection from remote, waits for the first message
// of the peer, serves the connection and releases it at the end. Until that first message the handshake may
// be the replay of an old one: it stays a running handshake with its limit and its deadline, and nobody
// hears of a connection to this peer (SPEC 4, PLANUNG HS1).
func (s *tcpServer) serveAdmitted(remote net.Addr, hello helloFunc, a *Admission, accept AcceptConfig) {
	g := s.g
	defer ReleaseConn(g, a)
	if accept.Timeout == 0 {
		accept.Timeout = HandshakeTimeout
	}
	deadline := time.Now().Add(accept.Timeout)
	rpc := s.rpc()
	log := rpc.Audit
	tooMany := func(peer PeerID) {
		if log != nil {
			Audit(log, "rejected", []byte(peer), hostOf(remote), "peer", time.Now())
		}
	}
	// HELLO_R carries the refs of the own tokens (8.7), as they are now (admin.tokens.put);
	// with TokensFor those for this peer, once HELLO_I names it (PLANUNG EL26).
	local := s.local
	if s.cfg.Features != nil {
		local.Features = s.cfg.Features()
	}
	var refsFor func(PeerID) [][]byte
	if len(local.TokenRefs) == 0 && rpc.TokensFor != nil {
		refsFor = func(p PeerID) [][]byte {
			rpc = rpcFor(rpc, p) // $token and $present use the same choice
			return TokenRefsOf(rpc.Tokens)
		}
	} else if len(local.TokenRefs) == 0 {
		local.TokenRefs = TokenRefsOf(rpc.Tokens)
	}
	sc, err := hello(accept, local, func(h Hello) error {
		if s.cfg.Heard != nil {
			s.cfg.Heard(h.PeerID)
		}
		if h.KEM != nil && h.KEMStatic == nil && !AdmitKeyFetch(g, a) {
			if log != nil {
				Audit(log, "rejected", []byte(h.PeerID), hostOf(remote), "keyFetch", time.Now())
			}
			return ErrHello
		}
		if PeerFull(g, h.PeerID) {
			tooMany(h.PeerID)
			return ErrHello
		}
		return nil
	}, refsFor)
	if err != nil || awaitPeer(sc, deadline) != nil {
		return
	}
	// in the meantime the peer may have been excluded (2.6), others of it may have come, or this one has had
	// to make room
	if refuseExcluded(accept.Handshake.Net, sc.RemotePeerID) != nil {
		closeConn(sc)
		return
	}
	if !AdmitPeer(g, a, sc.RemotePeerID) {
		// first into the log, as in the other places: whoever sees the end finds the entry (PLANUNG CI29)
		if PeerFull(g, sc.RemotePeerID) {
			tooMany(sc.RemotePeerID)
		}
		closeConn(sc)
		return
	}
	HandshakeDone(g, a)
	c := ServeRPC(sc, s.svc, rpc)
	if s.cfg.OnConn != nil {
		s.cfg.OnConn(c)
	}
	<-RPCDone(c)
}
