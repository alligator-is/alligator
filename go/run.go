package alligator

// Runs a node from node.json (SPEC 11.4; PLANUNG 10.7, command `alligator run`): own
// methods plus the admin API (11.1), listening on every `listen` address, local transport
// (11.1), mDNS (2) and pkarr (2) as configured. The counterpart of runNode in TS and
// run_node in Rust, for applications that embed the library and for cmd/alligator-node.
//
//	n, err := alligator.RunNode("node.json", alligator.RunOptions{Methods: []alligator.ServiceMethod{echo}})
//	…
//	alligator.CloseNode(n)

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// RunOptions is what RunNode adds to the configuration.
type RunOptions struct {
	// Methods are the node's own functions and streams (IDs from 8, SPEC 7.1).
	Methods []ServiceMethod
	// OnHandlerError reports errors of own handlers (SPEC 6.2, 9.3), e.g. to a log.
	OnHandlerError func(method string, err error)
	// OnTokenEnds: an own token in held/ ends within 14 days, or has ended; worth a line in the log.
	// Once each.
	OnTokenEnds func(t TokenEnd)
	// SkipOutputCheck turns off the check of own results and items against `$describe`
	// (SPEC 9.3; default: check).
	SkipOutputCheck bool
	// OnInvite decides a redemption of an invitation with confirm (PLANUNG EL14): show
	// label, peer and groups to a human; true confirms. admin.invites.confirm may decide as
	// well, the first decision counts; without one it is declined after 110 s.
	OnInvite func(p InvitePending) bool
	// WSTimers shorten ping and dead times of the WebSocket listeners (tests, SPEC 3.1).
	WSTimers WSTimers
	// OnPeer reports changes of a peer's state (PLANUNG VM2): PeerConnecting, PeerDirect,
	// PeerRelayed, PeerClosing, PeerIdle. Calls come one at a time.
	OnPeer func(peer PeerID, state string)
	// Now is the clock of the connection manager (PLANUNG VM20): waiting times, limits per
	// IP, quiet time of mDNS, hold-off of the network watch, times of records; nil = time.Now.
	// Waiting times and limits compare by the monotonic reading of time.Now (Sub, Before), so
	// setting the system clock back stretches nothing; records take the wall clock (CI13).
	Now func() time.Time
	// Random returns random numbers in [0, 1) for the connection manager (VM20), e.g. for the
	// ±20 % of the waiting times; nil = math/rand.
	Random func() float64
	// DialLoopback: tests only, also dial loopback addresses from foreign records (SPEC 2
	// forbids it).
	DialLoopback bool
	// MDNSTest: tests only, mDNS by unicast instead of multicast.
	MDNSTest *MDNSTest
	// DHTTest: tests only, other times of the own DHT; its clock is Now.
	DHTTest DHTTest
	// MainlineTest: tests only, other times of the Mainline DHT; its clock is Now.
	MainlineTest MainlineTest
	// PingAfter: tests only, $ping after this long without a message while calls are open
	// (0 = 30 s, SPEC 4).
	PingAfter time.Duration
	// Interfaces: tests only, the addresses of the own interfaces instead of the real ones
	// (network change, PLANUNG VM14).
	Interfaces func() []string
	// OwnAddr: tests only, does the machine still have this address? nil = the real ones (NW2).
	OwnAddr func(ip net.IP, zone string) bool
	// NetTick: tests only, read the interfaces after this long instead of 5 s (VM14).
	NetTick time.Duration
	// KeyTick: tests only, look at renewals.key after this long instead of 10 s; its clock is Now.
	KeyTick time.Duration
	// KeyRenewPart: tests only, which part of its waiting times the node waits before it renews the
	// network key itself (0 to 1); nil = a random one.
	KeyRenewPart *float64
	// OnNetChange reports a network change the node acted on (VM14) with the parts reached:
	// record, reach, pkarr, mdns, relays, keep, punch.
	OnNetChange func(parts []string)
}

// MDNSTest is mDNS by unicast for tests: Bind for answering (the port is in
// RunningNode.MDNSPort), To for asking, Timeout how long a question waits (0 = 3 s).
type MDNSTest struct {
	Bind    string
	To      string
	Timeout time.Duration
}

// RunningNode is a running node; CloseNode stops it.
type RunningNode struct {
	PeerID PeerID
	// Peer is the peer ID in text form (11.2).
	Peer string
	// NewKey: the seed file was missing and has just been created: a new peer ID (SPEC 11.4).
	// Worth a line in the log, e.g. to notice a forgotten volume.
	NewKey bool
	// SeedReadable: other users of this computer may read the seed file, and whoever has it can
	// pass for this node (SPEC 11.4). Worth a warning: chmod 600. Always false under Windows.
	SeedReadable bool
	// Addresses are the bound TCP addresses as host:port (port 0 in `listen` becomes the
	// real one).
	Addresses []string
	// WebSockets are the URLs of the WebSocket listeners (ws://host:port/path, SPEC 3.1).
	WebSockets []string
	// QUIC are the bound UDP addresses for QUIC as host:port (SPEC 3.2).
	QUIC []string
	// Local is the path of the local transport (11.1); "" = off.
	Local string
	// PkarrError is what went wrong when the node handed its entry to the pkarr relays at the start; nil:
	// nothing. It tries again. Worth a line in the log.
	PkarrError error
	// Discovery is what runs besides TCP: "mdns", "pkarr", "dht",
	// "mainline".
	Discovery []string
	// MDNSPort is the UDP port of the mDNS answers; 0 = off.
	MDNSPort int
	// DHTPort is the UDP port of the own DHT (2.3); 0 = off.
	DHTPort int
	// DHTPortTaken is the UDP port the DHT should have had, if it was not available; 0 = none.
	// Worth a line in the log.
	DHTPortTaken int
	// Setup is the node built from node.json (stores, authorizer, lookup).
	Setup *NodeSetup
	// Admin is the state of the admin API (connections, audit log).
	Admin *AdminState

	ctx       context.Context // ends with CloseNode
	cancel    context.CancelFunc
	closeWait time.Duration // limits.closeWaitS
	svc       *Service
	nc        NodeConfig
	listeners []net.Listener
	heard     reachHeard // for the reachability check (12.2)
	mdns      *MDNSResponder
	dht       *NodeDHT      // with "dht" (2.3, 2.4)
	mainline  *nodeMainline // with "mainline" (2.5)
	join      *DHTJoin      // node.dht.join, with "verify" (2.3)
	mapper    *portMapper   // with "portMapping" (D7)
	quic      *quicPorts    // listening and dialing over QUIC (3.2)
	dialsQUIC bool          // connect.quic
	punch     *punchCtx
	wsTimers  WSTimers
	serving   sync.WaitGroup
	mu        sync.Mutex
	closed    bool
	mgr       *manager            // all connections of the node in one pool (VM1)
	names     map[string][]PeerID // "peers" in node.json (11.4), for NamedPeer
	named     namedBalancers      // for NamedCall
	net       *netWatcher         // network change (VM14); set once it runs, under mu
	// renewals of the appKey (2.6): the watch of renewals.key and of a switch (set once it runs), the
	// handover to the peers, and the renewing by the node itself
	keys    atomic.Pointer[KeyWatch]
	share   *KeyShare
	renewer *KeyRenew
	// held: the own tokens, read again from held/ and reported before they end (PLANUNG SA2)
	held *heldWatch
	find nodeFinder
	// own dialing: concurrent attempts and attempts per target IP (VM17); checkLimits for the
	// checks of the DHT (2.3)
	dialLimits, checkLimits *DialLimits
	// what the relay counts for its guests, and the dialbacks for others (12.2, 12.3)
	guests    *guestBook
	relayed   *guestBook // the same for the peers with the right
	dialbacks *dialbacks
	// renewing of invitation tokens (EL17): one run at a time, last attempt per token
	renewMu       sync.Mutex
	renewAttempts map[string]time.Time
}

// serveFunc is ServeListener or ServeLocal.
type serveFunc func(context.Context, net.Listener, *Service, NodeConfig) error

// NodePrefixes are name prefixes that belong to the node itself (SPEC 7.1).
var NodePrefixes = []string{"admin.", "node."}

// RunNode starts the node described by path and returns when it listens everywhere. On an error
// everything started so far is stopped again.
func RunNode(path string, opts RunOptions) (*RunningNode, error) {
	for _, m := range opts.Methods {
		for _, p := range NodePrefixes {
			if strings.HasPrefix(m.Name, p) {
				return nil, fmt.Errorf("alligator: method %s: the prefix %s belongs to the node (SPEC 7.1)", m.Name, p)
			}
		}
	}
	loaded, err := loadNodeConfig(path, true)
	if err != nil {
		return nil, err
	}
	c := loaded.Config
	for _, m := range opts.Methods {
		if c.Relay.Guests && m.ID == NatIDs.Observed { // who calls such a relay uses the fixed ID (RF2)
			return nil, fmt.Errorf("alligator: method %s: ID %d belongs to node.nat.observed at a relay with guests (SPEC 12.3)", m.Name, m.ID)
		}
	}
	setup, err := NodeFromConfig(loaded, time.Now())
	if err != nil {
		return nil, err
	}
	if opts.Now != nil {
		setup.Keys.Now = opts.Now
	}
	id := setup.Identity
	if on := opts.OnInvite; on != nil {
		// the hook decides each new waiting redemption; a panic is a refusal
		WatchInvites(setup, func(p InvitePending, end int64) {
			if end > 0 {
				return
			}
			go func() {
				ok := false
				defer func() {
					recover()
					ConfirmInvite(setup, p.ID, []byte(p.Peer), ok)
				}()
				ok = on(p)
			}()
		})
	}
	admin := NewAdmin(id.PeerID, setup.Handshake.Profile, c.Metadata, setup.RPC.Audit, time.Now())
	admin.Groups = func() []string {
		return HeldGroups(setup.Authorizer, []byte(id.PeerID), NodeRPC(setup).Tokens, time.Now())
	}
	setup.Conns = admin.Conns
	wall := opts.Now
	if wall == nil {
		wall = time.Now
	}
	held := newHeldWatch(setup, wall, opts.OnTokenEnds)
	admin.TokensEnd = func() []TokenEnd { return endingTokens(held) }
	slot := newNodeSlot()
	running := (*RunningNode)(nil)
	defer func() { setNode(slot, running) }()
	methods := make([]ServiceMethod, 0, len(opts.Methods)+64)
	for _, m := range opts.Methods { // the own methods get the node with each call, as soon as it runs (SA1)
		methods = append(methods, methodWithNode(m, slot))
	}
	methods = append(methods, AdminMethods(admin, AdminIDs)...)
	methods = append(methods, AdminWriteMethods(setup, AdminWriteIDs)...)
	methods = append(methods, AdminPrivacyMethods(setup, admin, DefaultAdminPrivacyIDs)...)
	var self *RunningNode // set below; .accept dials with it (D4)
	methods = append(methods, AdminInviteMethods(setup, admin, AdminInviteIDs, func(ctx context.Context, p PeerID, a [][]byte) (*RPCConn, error) {
		return inviteConnect(self)(ctx, p, a)
	})...)
	if c.Load { // load reports only on request of the node (12.5, 13.2)
		methods = append(methods, LoadMethods(NewLoadMeter(c.Hw, uint64(c.Limits.InboundCalls), admin.OpenIncoming))...)
	}
	guests, relayed, dialbacks := newGuestBook(DefaultGuestLimits), newGuestBook(relayPeerLimits), newDialbacks()
	if c.Relay.Serve { // relay for others, only on request (12.3, 13.2)
		methods = append(methods, RelayMethodsWith(RelayOptions{Guests: c.Relay.Guests, book: guests, peers: relayed})...)
	}
	if len(c.Forward) > 0 { // port forwarding to the named targets (12.6)
		methods = append(methods, ForwardMethods(c.Forward)...)
	}
	// reachability help for other nodes, each part only if switched on (12.2, PLANUNG Y2)
	dialsQUIC := c.Connect.QUIC
	for _, m := range natMethods(setup.Handshake, dialbacks, dialsQUIC) {
		if m.Name == "node.nat.observed" && c.Nat.Observe || m.Name == "node.nat.dialback" && c.Nat.Dialback {
			// a guest of the relay asks for its own address before it punches (RF2)
			m.Guests = c.Relay.Guests && m.Name == "node.nat.observed"
			methods = append(methods, m)
		}
	}
	// holding connections without bytes (PLANUNG VM10): at most limits.holds in the node
	methods = append(methods, HoldMethods(NewHolds(int(c.Limits.Holds)), HoldID)...)
	// renewals of the network key go from node to node, and this one may renew it (2.6)
	share, renewer, err := newNodeRenewals(&c, setup, admin, func() *RunningNode { return self }, opts.KeyRenewPart)
	if err != nil {
		return nil, err
	}
	methods = append(append(methods, KeySyncMethod(share, KeySyncID)), AdminKeyMethods(renewer, AdminKeyIDs)...)
	if c.DHT.On { // the own DHT (2.4), as soon as it runs
		methods = append(methods, DHTMethods(func() *NodeDHT { return adminDHT(admin) }, DefaultDHTIDs)...)
	}
	// "verify": the contacts of the DHT show each other a token (2.3)
	checkLimits := NewDialLimits(DHTChecksAtOnce, int(c.Limits.DialsPerIP), nil)
	join := newNodeDHTJoin(func() *RunningNode { return self }, setup, func() []*DHTService { return DHTServices(adminDHT(admin)) }, checkLimits)
	if c.DHT.On && c.DHT.Verify {
		methods = append(methods, DHTJoinMethod(join, DefaultDHTIDs.Join))
	}
	var punch *punchCtx
	if c.Nat.Punch && (len(setup.Listen) > 0 || dialsQUIC && len(setup.QUICListen) > 0) { // hole punching over a relay (12.4, P1)
		punch = newPunchCtx()
		methods = append(methods, punchMethods(punch)...)
	}
	svc, err := NewService(methods)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithCancel(context.Background())
	n := &RunningNode{
		PeerID:       id.PeerID,
		Peer:         PeerIDText(id.PeerID),
		NewKey:       loaded.NewKey,
		SeedReadable: loaded.SeedReadable,
		Addresses:    []string{},
		WebSockets:   []string{},
		QUIC:         []string{},
		Discovery:    []string{},
		Setup:        setup,
		Admin:        admin,
		ctx:          ctx,
		cancel:       cancel,
		closeWait:    time.Duration(c.Limits.CloseWaitS) * time.Second,
		punch:        punch,
		guests:       guests,
		relayed:      relayed,
		dialbacks:    dialbacks,
		wsTimers:     opts.WSTimers,
		join:         join,
		share:        share,
		renewer:      renewer,
		held:         held,
		find:         newNodeFinder(c, setup.Keys, opts),
		quic:         newQUICPorts(setup.Handshake.Seed),
		dialsQUIC:    dialsQUIC,
	}
	self = n
	now := n.find.now
	mo := managerOptions{onPeer: opts.OnPeer, now: now, random: opts.Random, seqOf: func(peer PeerID) (uint64, bool) {
		_, r, ok := GetAddressRecord(setup.Lookup.Book, peer, uint64(now().UnixMilli()))
		return r.Seq, ok
	}, noSearch: c.Connect.Off, // "connect": false: no search, only the application's hints (VM19)
		noToken: func(peer PeerID) string { return missingToken(setup, peer, now()) }}
	// hole punching by itself over a relay (VM7): "nat" and "connect" both allow it
	if punch != nil && c.Connect.Punch {
		mo.punch = func(ctx context.Context, relayed *RPCConn) (*RPCConn, error) { return HolePunch(ctx, n, relayed) }
	}
	n.mgr = newManager(id.PeerID, func(ctx context.Context, peer PeerID, hints [][]byte, how dialHow) (*RPCConn, error) {
		return nodeFind(ctx, n, peer, hints, how)
	}, mo)
	managerTickets(n.mgr, c.Connect.Keep, c.Peers)
	n.names = peerNames(c.Peers)
	admin.mu.Lock()
	admin.manager = n.mgr // for admin.privacy.*
	admin.mu.Unlock()
	// kept peers (VM18): keep in admin.peers, their state in admin.status
	admin.Kept = func(peer PeerID) bool { return managerKept(n.mgr, peer) }
	if len(c.Connect.Keep) > 0 {
		admin.Keep = func() []any {
			var out []any
			for _, k := range managerKeepStatus(n.mgr) {
				v := map[string]any{"peer": PeerIDText(k.peer), "state": k.state}
				if k.retry {
					v["retryInS"] = k.retryInS
				}
				out = append(out, v)
			}
			return out
		}
	}
	n.dialLimits, n.checkLimits = NewDialLimits(int(c.Limits.Dials), int(c.Limits.DialsPerIP), now), checkLimits
	rpc := func() RPCConfig {
		r := NodeRPC(setup) // own tokens from held/ change at run time (admin.tokens.*)
		r.OnHandlerError = opts.OnHandlerError
		r.SkipOutputCheck = opts.SkipOutputCheck
		if opts.PingAfter != 0 {
			r.PingAfter = opts.PingAfter
		}
		return r
	}
	features := uint64(c.Metadata)
	if c.Relay.Guests {
		features |= FeatureGuests
	}
	if dialsQUIC {
		features |= FeatureQUIC
	}
	nc := NodeConfig{
		Accept:   AcceptConfig{Handshake: setup.Handshake},
		Features: func() uint64 { return features | RenewalFeatures(setup) },
		RPC:      rpc(),
		RPCFunc:  rpc,
		Limits:   setup.Limits,
		OnConn: func(conn *RPCConn) {
			trackRunConn(n, conn)
			MeetKeys(n.share, conn)
		},
		Heard: n.heard.add,
		// one counter for TCP, WebSocket and relays (WSB6); own connections count for
		// connections and connectionsPerPeer (VM17)
		Gate: NewGate(setup.Limits),
	}
	n.svc, n.nc = svc, nc
	if punch != nil {
		punch.n, punch.server = n, newTCPServer(svc, nc)
	}
	serve := func(ln net.Listener, f serveFunc) {
		n.listeners = append(n.listeners, ln)
		n.serving.Add(1)
		go func() {
			defer n.serving.Done()
			f(ctx, ln, svc, nc)
		}()
	}
	parts, err := startRunNode(ctx, n, loaded, opts, serve)
	if err != nil {
		CloseNode(n)
		return nil, err
	}
	// network change (VM14): interfaces every 5 s, without traffic; what is off stays quiet
	w := startNetWatch(parts, netWatchOptions{interfaces: opts.Interfaces, ownAddr: opts.OwnAddr, tick: opts.NetTick, onChange: opts.OnNetChange})
	n.mu.Lock()
	if n.closed {
		w.stop()
	} else {
		n.net = &w
	}
	n.mu.Unlock()
	for _, conn := range PoolAll(n.mgr.pool) { // e.g. to a relay, open before the watch (NW6)
		w.conn(conn)
	}
	// kept peers (VM9): set up now and held
	for _, k := range c.Connect.Keep {
		peer, _ := KeepPeer(k)
		managerKeep(n.mgr, peer)
	}
	go counterSweep(ctx, func() { sweepNode(n) })
	go func() { // renew tokens of invitations (EL17)
		t := time.NewTicker(InviteRenewCheck)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				RenewInvites(ctx, n, time.Now())
				SyncInvites(ctx, setup, admin.Conns())
				KeySweep(share, time.Now())
			}
		}
	}()
	heldWatchTick(held)
	running = n
	return n, nil
}

// sweepNode removes the counters per IP of a running node that limit nothing any more (13.3);
// those of its gate go with its listeners (sweepListener), those of the DHT with its service.
func sweepNode(n *RunningNode) {
	now := time.Now()
	SweepDialLimits(n.dialLimits)
	SweepDialLimits(n.checkLimits)
	sweepTCPFirst(n.mgr)
	sweepInviteBrake(n.Setup.brake, now)
	sweepGuests(n.guests, now)
	sweepGuests(n.relayed, now)
	sweepDialbacks(n.dialbacks, now)
	if n.punch != nil {
		sweepPunch(n.punch, now)
	}
	SweepBusyChecks(n.Setup.Authorizer, now)
}

// NodeDial: the node dials peer itself (12.1, PLANUNG D4), with its own identity and its own
// tokens from held/ for peer (HeldFor, PLANUNG EL26), also over relay addresses (over an
// open connection to the relay, VM6c). The connection serves the node's functions, goes
// into the node's pool and shows in admin.peers as out.
func NodeDial(ctx context.Context, n *RunningNode, peer PeerID, addrs [][]byte) (*RPCConn, error) {
	d := nodeDialSetup(n, peer)
	sc, err := DialAddrsWith(ctx, addrs, d.cfg, d.hello, d.opts)
	if err != nil {
		return nil, err
	}
	return adoptConn(n, sc, d.rpc), nil
}

// nodeDialing is what the node needs to dial peer: handshake, HELLO, tokens, relays.
type nodeDialing struct {
	cfg   HandshakeConfig
	hello Hello
	rpc   RPCConfig
	opts  DialOptions
}

func nodeDialSetup(n *RunningNode, peer PeerID) nodeDialing {
	cfg := n.Setup.Handshake
	cfg.Remote = peer
	all := n.nc.RPCFunc()
	rpc := rpcFor(all, peer)
	hello := Hello{Features: n.nc.Features(), ManifestHash: n.svc.ManifestHash, TokenRefs: TokenRefsOf(rpc.Tokens)}
	relay := func(ctx context.Context, base []byte, r PeerID) (*RPCConn, func(), error) {
		return managerRelay(ctx, n.mgr, r, base)
	}
	return nodeDialing{cfg, hello, rpc, DialOptions{Tokens: all.Tokens, TokensFor: all.TokensFor, Relay: relay, Proxy: n.Setup.Proxy, QUIC: quicDialing(n, peer)}}
}

// adoptConn serves an own connection with the node's functions and puts it into the pool.
func adoptConn(n *RunningNode, sc *SecureConn, rpc RPCConfig) *RPCConn {
	conn := ServeRPC(sc, n.svc, rpc)
	if conn.Peer != "" {
		release := CountOwnConn(n.nc.Gate, conn.Peer)
		go func() {
			<-RPCDone(conn)
			release()
		}()
	}
	trackRunConnDir(n, conn, "out")
	firstManifest(conn)
	MeetKeys(n.share, conn)
	return conn
}

// NodeAddRecord takes a signed address record (2), e.g. one the application got from
// another node, into the address book of the node. A newer one (seq) lifts a running
// waiting time of its peer (PLANUNG VM8). Returns the result of storing: RecordOK,
// RecordKnown, RecordOld or the reason.
func NodeAddRecord(n *RunningNode, rec []byte) string {
	_, result := PutAddressRecord(n.Setup.Lookup.Book, rec, uint64(n.find.now().UnixMilli()))
	return result
}

// NodeDHTLookup looks for the signed address record of peer in the own DHT (2.4) and nowhere
// else, at most 10 s; nil: not found. It fails if "dht" is off in node.json. To connect you do
// not need it: NodeConnect asks the DHT by itself.
func NodeDHTLookup(ctx context.Context, n *RunningNode, peer PeerID) ([]byte, error) {
	d := adminDHT(n.Admin)
	if d == nil {
		return nil, errors.New(`alligator: "dht" is off in node.json`)
	}
	return DHTLookup(ctx, ActiveDHT(d).Service, peer, nil), nil
}

// NodeDHTStatus returns the state of the own DHT as in admin.status (2.4); false: "dht" is off in
// node.json.
func NodeDHTStatus(n *RunningNode) (DHTRunStatus, bool) {
	d := adminDHT(n.Admin)
	if d == nil {
		return DHTRunStatus{}, false
	}
	return DHTRunStatusOf(ActiveDHT(d)), true
}

// firstManifest: right after the own handshake $manifest, which is needed anyway. The first
// message has gone out with PoolAdd (VM21, 5.2).
func firstManifest(conn *RPCConn) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), ConnectTimeout)
		defer cancel()
		RemoteManifest(ctx, conn)
	}()
}

// startRunNode opens the listeners and starts discovery; RunNode closes what was started if
// it fails. Returns what a network change reaches (VM14).
func startRunNode(ctx context.Context, n *RunningNode, loaded *LoadedNode, opts RunOptions, serve func(net.Listener, serveFunc)) (netParts, error) {
	c := loaded.Config
	setup := n.Setup
	id := setup.Identity
	// mdnsQuiet only with mdns.ask (VM22)
	parts := netParts{mgr: n.mgr, lookup: setup.Lookup, admin: n.Admin, now: n.find.now, mdnsQuiet: n.find.mdns}
	local, err := ConfigLocalPath(c.Local, id.PeerID, filepath.Dir(loaded.Path))
	if err != nil {
		return parts, err
	}
	if local != "" {
		ln, err := ListenLocal(local)
		if err != nil {
			return parts, localFault(local, err)
		}
		serve(ln, ServeLocal)
		n.Local = local
	}
	var first *net.TCPAddr
	for _, addr := range setup.Listen {
		var ln net.Listener
		if n.punch != nil { // so that the hole punching can dial from this port (P5)
			ln, err = listenShared(ctx, addr)
		} else {
			ln, err = net.Listen(listenNetwork(addr), addr)
		}
		if err != nil {
			return parts, fmt.Errorf("listen %s: %w", addr, err)
		}
		serve(ln, ServeListener)
		bound := ln.Addr().(*net.TCPAddr)
		if n.punch != nil {
			n.punch.mu.Lock()
			n.punch.listen.tcp = append(n.punch.listen.tcp, unmapped(bound.AddrPort()))
			n.punch.mu.Unlock()
		}
		if first == nil {
			first = bound
		}
		n.Addresses = append(n.Addresses, bound.String())
	}
	ws, err := listenWS(ctx, n, loaded, serve)
	if err != nil {
		return parts, err
	}
	quic, err := listenQUIC(ctx, n)
	if err != nil {
		return parts, err
	}
	if n.punch != nil && n.dialsQUIC {
		n.punch.mu.Lock()
		n.punch.listen.quic = quic
		n.punch.mu.Unlock()
	}
	// reachability (12.2, E1–E5): only with connections, otherwise 0 bytes
	var bound []netip.AddrPort
	var ips []string
	var ports, quicPorts []uint16 // port mapping only for IPv4 (PLANUNG J4)
	for _, a := range n.Addresses {
		if ap, err := netip.ParseAddrPort(a); err == nil {
			bound = append(bound, unmapped(ap))
			ips = append(ips, ap.Addr().String())
			if ap.Addr().Unmap().Is4() && !slices.Contains(ports, ap.Port()) {
				ports = append(ports, ap.Port())
			}
		}
	}
	// where the UDP sockets are: with WebSocket, so that a node only on loopback stays there (ML13)
	ips = append(ips, ws...)
	for _, a := range quic {
		ips = append(ips, a.Addr().String())
		if a.Addr().Is4() && !slices.Contains(quicPorts, a.Port()) {
			quicPorts = append(quicPorts, a.Port())
		}
	}
	n.Admin.SetListen(ListenMultiaddrs(bound, quic))
	base := Announce(setup.Lookup)
	n.Admin.SetReach(ReachUnknown, base)
	rec := &ownRecord{admin: n.Admin, lookup: setup.Lookup, base: base, direct: base, fixed: c.Announce != nil}
	for _, t := range c.Relay.Use {
		if b, err := ParseMultiaddr(t); err == nil {
			rec.relays = append(rec.relays, b)
		}
	}
	// own DHT (2.3, 2.4): with "dht": false no UDP socket
	if n.dht, err = startNodeDHT(&c, id, bound, ips, n.Admin.Reach, dhtNodeOptions{path: loaded.Path,
		announce: func() [][]byte { return Announce(setup.Lookup) },
		kNets:    func() [][]byte { return AnnounceKeys(setup.Keys, SwitchClock, SwitchAhead) },
		started: func(r *DHTRun) {
			for _, conn := range n.Admin.Conns() {
				go dhtMeetConn(ctx, r, conn)
			}
		},
		verify: DHTVerifyOptions{
			Join:    func(ctx context.Context, node DHTNode) (bool, error) { return dhtJoin(ctx, n.join, node) },
			Version: func() uint64 { return AuthorizerVersion(setup.Authorizer) },
		}, now: opts.Now, random: opts.Random, quic: n.quic.listen, DHTTest: opts.DHTTest}); err != nil {
		return parts, err
	}
	weakKey := func() bool { return IsWeakAppKey(ActiveKey(setup.Keys)) }
	var udp []uint16
	if n.dht != nil {
		s := ActiveDHT(n.dht).Service // the port is the same under every key
		n.DHTPort, n.DHTPortTaken = int(s.Port), int(s.PortTaken)
		n.Discovery = append(n.Discovery, "dht")
		if c.DHT.Mode != "client" && (len(ports) > 0 || len(bound) == 0) {
			udp = append(udp, s.Port)
		}
		n.Admin.mu.Lock()
		n.Admin.dht = n.dht
		n.Admin.weakKey = weakKey
		n.Admin.mu.Unlock()
		for _, conn := range n.Admin.Conns() {
			meetDHT(ctx, n.dht, conn)
		}
	}
	// Mainline DHT (2.5): with "mainline": false no UDP socket and no DNS question
	if n.mainline, err = startNodeMainline(&c, id, ips, mainlineNodeOptions{path: loaded.Path,
		announce: func() [][]byte { return Announce(setup.Lookup) },
		kNets:    func() [][]byte { return AnnounceKeys(setup.Keys, 0, SwitchAhead) }, weakKey: weakKey,
		now: opts.Now, random: opts.Random, MainlineTest: opts.MainlineTest}); err != nil {
		return parts, err
	}
	if n.mainline != nil {
		n.Discovery = append(n.Discovery, "mainline")
		n.Admin.mu.Lock()
		n.Admin.mainline = n.mainline
		n.Admin.mu.Unlock()
	}
	if c.PortMapping { // forwarding at the router (12.2, D7), only on request; for QUIC and the DHT the UDP port
		rec.mapper = &portMapper{done: make(chan struct{})}
		n.mapper = rec.mapper
		go portMapLoop(ctx, rec.mapper, ports, quicPorts, udp)
	}
	recheck, rechecks := reachRecheck()
	parts.recheck = recheck
	go reachLoop(ctx, rec, bound, quic, &n.heard, rechecks)
	// relays (12.3, PLANUNG U1–U6): a reservation at each, not while public
	n.Admin.SetRelays(c.Relay.Use)
	wake := newRelayWake()
	for _, u := range relayUses(rec.relays) {
		go relayLoop(ctx, n, rec, u, wake)
	}
	if len(rec.relays) > 0 {
		parts.wakeRelays = func() { wakeRelays(wake) }
	}
	if c.MDNS.Answer && first != nil {
		host := first.IP.String()
		r, err := ServeMDNS(MDNSServeOptions{KNets: func() [][]byte { return AnnounceKeys(setup.Keys, SwitchClock, SwitchClock) },
			Peer: id.PeerID, TCPPort: uint16(first.Port), IPs: func() [][]byte { return LocalIPs(host) }, Bind: n.find.mdnsBind, Now: setup.Keys.Now})
		if err != nil {
			return parts, fmt.Errorf("mDNS: %w", err)
		}
		n.mdns = r
		parts.mdns = true
		n.Discovery = append(n.Discovery, "mdns")
		if u, ok := r.Addr().(*net.UDPAddr); ok {
			n.MDNSPort = u.Port
		}
	}
	if len(c.Pkarr) > 0 {
		publish := func() error { return publishNodePkarr(ctx, setup, c.Pkarr, n.find.now()) }
		// a relay that does not answer is no reason not to start: the others have the entry, and the node
		// tries again
		n.PkarrError = startPkarrLoop(ctx, publish, PkarrRetry)
		parts.pkarr = publish
		n.Discovery = append(n.Discovery, "pkarr")
	}
	startNodeKeyWatch(n, loaded.Path, parts.pkarr, opts.KeyTick)
	return parts, nil
}

// trackRunConn records an incoming connection for the admin API and in the node's pool;
// after CloseNode the pool closes it right away.
func trackRunConn(n *RunningNode, conn *RPCConn) { trackRunConnDir(n, conn, "in") }

func trackRunConnDir(n *RunningNode, conn *RPCConn, direction string) {
	TrackConn(n.Admin, conn, direction)
	presentLate(n.Setup, conn)
	managerAdd(n.mgr, conn)
	closeExcluded(n, conn) // perhaps the node has learned of it since the handshake
	// direct connections for the network watch (VM14)
	n.mu.Lock()
	w := n.net
	n.mu.Unlock()
	if w != nil {
		w.conn(conn)
	}
	// a server of the DHT among the peers is a start contact (2.4)
	if d := adminDHT(n.Admin); d != nil {
		meetDHT(n.ctx, d, conn)
	}
	// waiting messages of own devices go out at the next contact (PLANUNG IG10)
	go SyncInvites(context.Background(), n.Setup, n.Admin.Conns())
	tellChanged(n.Setup, []*RPCConn{conn})
}

// CloseNode stops listening and closes all open connections: running calls of the application
// may finish, at most limits.closeWaitS, and meanwhile their handlers may still call other nodes
// (SPEC 6.6). It returns when all are closed. Calling it more than once does nothing.
func CloseNode(n *RunningNode) {
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return
	}
	n.closed = true
	w := n.net
	n.mu.Unlock()
	if w != nil {
		w.stop()
	}
	if w := n.keys.Load(); w != nil {
		StopKeyWatch(w)
	}
	StopKeyShare(n.share)
	n.cancel() // ends the serve loops and the pkarr republish
	for _, ln := range n.listeners {
		ln.Close()
	}
	stopQUICPorts(n.quic)
	if n.mdns != nil {
		CloseMDNS(n.mdns)
	}
	n.serving.Wait()
	until := time.Now().Add(n.closeWait)
	managerDrain(n.mgr, until)
	// only now: until here the handlers may still look for other nodes
	if n.dht != nil {
		CloseNodeDHT(n.dht)
	}
	if n.mainline != nil {
		CloseMainlineRun(n.mainline.run)
	}
	managerClose(n.mgr, time.Until(until)) // gently: $goaway, at most 2 s for open calls
	closeQUICPorts(n.quic)
	if n.mapper != nil { // wait until the forwardings are deleted (D7)
		select {
		case <-n.mapper.done:
		case <-time.After(2 * PortMapTimeout):
		}
	}
}

// listenWS opens the WebSocket listeners from listen (SPEC 3.1, 11.4).
func listenWS(ctx context.Context, n *RunningNode, loaded *LoadedNode, serve func(net.Listener, serveFunc)) (ips []string, err error) {
	c := loaded.Config
	if len(n.Setup.WSListen) == 0 {
		return nil, nil
	}
	proxies, err := ParseTrustedProxies(c.WS.TrustedProxies)
	if err != nil {
		return nil, fmt.Errorf("ws.trustedProxies: %w", err)
	}
	for _, t := range n.Setup.WSListen {
		o := WSServeOptions{Origins: c.WS.Origins, TrustedProxies: proxies, Timers: n.wsTimers}
		if t.Path != "/" {
			o.Path = t.Path
		}
		if t.TLS {
			if c.WS.TLS == nil {
				return nil, fmt.Errorf("listen %s: ws.tls is missing", t.URL)
			}
			dir := filepath.Dir(loaded.Path)
			o.TLS = &WSTLSFiles{Cert: resolvePath(dir, c.WS.TLS.Cert), Key: resolvePath(dir, c.WS.TLS.Key)}
		}
		ln, err := net.Listen("tcp", t.Address)
		if err != nil {
			return nil, fmt.Errorf("listen %s: %w", t.URL, err)
		}
		bound := ln.Addr().(*net.TCPAddr)
		if o.TLS != nil { // load the certificate now, so that a wrong file stops the start
			if _, err := tls.LoadX509KeyPair(o.TLS.Cert, o.TLS.Key); err != nil {
				ln.Close()
				return nil, fmt.Errorf("ws.tls: %w", err)
			}
		}
		ips = append(ips, bound.IP.String())
		serve(ln, func(ctx context.Context, ln net.Listener, svc *Service, nc NodeConfig) error {
			return ServeWS(ctx, ln, svc, nc, o)
		})
		scheme := "ws"
		if t.TLS {
			scheme = "wss"
		}
		n.WebSockets = append(n.WebSockets, scheme+"://"+net.JoinHostPort(t.Host, strconv.Itoa(bound.Port))+t.Path)
	}
	return ips, nil
}

// resolvePath: p relative to dir, unless absolute.
func resolvePath(dir, p string) string {
	if filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(dir, p)
}
