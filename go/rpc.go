package alligator

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"
)

// Calls (SPEC 6, Appendix E): connection, batching and kind 0. The state of each call
// comes from callstate.go, streams from stream.go; NOTIFY has no state.

// Error codes (SPEC 6.4).
const (
	CodeBadRequest = 400
	// CodeForbidden: no permission for the call.
	CodeForbidden = 403
	// CodeNotFound: unknown method.
	CodeNotFound = 404
	// CodeTooMany: too many open calls (SPEC 6.5) or another limit reached.
	CodeTooMany   = 429
	CodeGoingAway = 421 // not run, the connection goes away (PLANUNG VM11)
	// CodeCanceled: the caller aborted the call.
	CodeCanceled = 499
	// CodeInternal: the handler failed; received codes that must not be sent count as this.
	CodeInternal       = 500
	CodeConnectionLost = 502 // local only, never sent
	// CodeUnreachable: the target cannot be reached, e.g. no reservation at a relay (SPEC 12.3) or
	// no provider for a balanced call (SPEC 12.5).
	CodeUnreachable = 503
	CodeTimeout     = 504 // handler too long or blocked sending too long (SPEC 4, 6.4)
	// FirstAppErrorCode is the first code free for applications; 400–599 are reserved (SPEC 6.4).
	FirstAppErrorCode = 1000
	// DefaultMaxInbound is the default limit of open incoming calls per connection (SPEC 6.5).
	DefaultMaxInbound = 64
	// DefaultMaxOutbound is the default limit of own open calls per connection (SPEC 6.5).
	DefaultMaxOutbound = 64
	// DefaultIdleTimeout: a connection without open calls closes after this long (SPEC 9.2).
	DefaultIdleTimeout = 5 * time.Minute
	// DefaultPingAfter: calls open and nothing received for this long → $ping (SPEC 4).
	DefaultPingAfter = 30 * time.Second
	// DefaultPingTimeout: no answer to $ping for this long → connection lost.
	DefaultPingTimeout = 30 * time.Second
	// DefaultHandlerTimeout: maximum duration of handlers and blocked sends (SPEC 4).
	DefaultHandlerTimeout = 5 * time.Minute
	// DefaultMaxBuffered is the byte budget per connection for ITEMs not yet picked up
	// (SPEC 6.5, 9.2).
	DefaultMaxBuffered  = 8 << 20
	errorMessageMaxSize = 1024
)

// RPCConfig are the settings of a connection with calls.
type RPCConfig struct {
	// MaxInbound limits open incoming calls (SPEC 6.5); 0 = 64.
	MaxInbound int
	// MaxOutbound limits own open calls; further ones wait (SPEC 6.5); 0 = 64.
	MaxOutbound int
	// IdleTimeout closes the connection without open calls (SPEC 9.2); 0 = 5 min, < 0 = never.
	IdleTimeout time.Duration
	// MaxBufferedBytes is the byte budget for ITEMs the application has not yet
	// picked up (SPEC 6.5, 9.2); above it, no more is read from the socket. 0 = 8 MB.
	MaxBufferedBytes int
	// Cache for manifests of the other side, for several connections; a node has one for all (SPEC 7).
	// nil = none: each connection asks for the manifest itself.
	Cache *ManifestCache
	// OnHandlerError reports errors of own handlers that do not go to the other side
	// (SPEC 6, 9.3): errors and crashes of NOTIFY handlers and everything that goes out
	// as ERROR 500. For logging; the hook must not send anything.
	OnHandlerError func(method string, err error)
	// Access is the node's access control (SPEC 8.5, 8.10; access.go): load tokens,
	// admit, check every call. nil: everything allowed (only for tests and local tools).
	Access *Access
	// Tokens are the own tokens: their refs belong into the HELLO, $token delivers them (8.7).
	Tokens []TokenBundle
	// TokensFor, if set, gives the own tokens for a connection to one peer and replaces
	// Tokens once the peer is known: HELLO, $token, $present (SPEC 8.7, PLANUNG EL26). The
	// node sets it to HeldFor.
	TokensFor func(PeerID) []TokenBundle
	// Revocations are the node's revocations (SPEC 8.8; revocations.go): answers
	// $revocations and polls the other side at most once per interval per root.
	// New entries go into the authorizer of Access.
	Revocations *RevocationStore
	// Audit is the node's audit log (SPEC 9.3; audit.go): 403, invalid tokens,
	// connection errors and connections that miss the admission deadline.
	// ServeNode also writes the rejected connections (9.2) into it.
	Audit *AuditLog
	// Lookup is the own record and record store (SPEC 2, 7.1; lookup.go): answers
	// $lookup; every connection registers there for the single hop.
	Lookup *Lookup
	// Invite answers $invite (ID 7, PLANUNG EL9–EL12) on connections over the network;
	// without it $invite is ERROR 404. Set by the node from node.json with invite.
	Invite InviteHook
	// SkipOutputCheck turns off the check of own results and items against `result`
	// and `item` from $describe before sending (SPEC 9.3); only when it is too
	// expensive. With the check a violation goes out as ERROR 500 without text, the
	// place (*SchemaError, e.g. result.total: type) only to OnHandlerError.
	SkipOutputCheck bool
	// PingAfter: calls open (own or incoming) and nothing received for this long →
	// $ping (SPEC 4, PLANUNG LB2); 0 = 30 s, < 0 = never.
	PingAfter time.Duration
	// PingTimeout: no answer to $ping for this long → connection lost (502 locally); 0 = 30 s.
	PingTimeout time.Duration
	// WriteTimeout: something waits to go out and the peer takes nothing for this long →
	// connection lost (SPEC 6.5); 0 = 30 s.
	WriteTimeout time.Duration
	// HandlerTimeout is the maximum duration of handlers for calls and NOTIFY, and of a
	// blocked send in a stream (PLANUNG LB3/LB4); timeoutS in $describe replaces it per
	// method. 0 = 5 min, < 0 = never.
	HandlerTimeout time.Duration
}

type callResult struct {
	value any
	err   error
}

// callEntry is a call on one side: the state from callstate.go and what the
// application still has to pick up. All fields belong to RPCConn.mu.
type callEntry struct {
	id      uint64 // immutable, readable without lock
	lane    *lane  // immutable, the way of its frames (lanes.go)
	callee  bool   // immutable
	st      CallState
	items   []any              // received ITEMs; at most as many as credits were granted
	about   []itemInfo         // about each ITEM in items
	held    int                // bytes that still count in the connection's budget
	final   *callResult        // caller: result or error for the application
	inDone  bool               // callee: input ended with DONE
	input   any                // callee: schema of the items of the input stream (7.2), nil = none
	changed chan struct{}      // closed and replaced on every change
	cancel  context.CancelFunc // callee: cancel handler
	right   *rightWatch        // callee: a stream whose right is asked for again (8.8)

	// Schemas of the output (`item`, `result`; 7.2, 9.3), nil = none: the callee checks
	// what it sends, the caller with WithValidate what it receives.
	item, result any
	outFault     error // first violation of item/result; the call ends with it

	noSlot      bool          // caller: $ping, no slot under MaxOutbound
	canceled    bool          // caller: canceled and among RPCConn.aborting
	sendTimeout time.Duration // callee: longest wait for credits (LB4); 0 = none
	// quiet: holds the connection open without being a sign of life, no $ping for it
	// (node.conn.hold, PLANUNG VM10)
	quiet bool
	// load: callee, a call of the application, counted as open in node.load.* (12.5, PLANUNG BA7)
	load bool

	// Fast data (fast.go): fast is that of the own method at the callee, method the ID at the caller.
	fast         bool
	method       uint64
	queue        int        // callee: how many of its items may wait
	unordered    bool       // callee: those that were overtaken still come in
	own          []fastItem // the own items that wait for the way out (fast_queue.go)
	turns        int        // how often the call is in fastState.waiting
	flushing     bool       // without datagrams: somebody sends own
	asked        bool       // caller: the CALL is on its way, so a CREDIT may follow
	widened      bool       // the other side may send as many items ahead as queue says (widen)
	viaDatagram  bool       // an item came in a datagram, the last with the counter lastDatagram
	lastDatagram uint64
	pace         *pace       // how much may be under way (StreamPace); nil = no limit
	sentDatagram bool        // an own item went in a datagram, so all others do, too
	wider        uint64      // so many items the other side lets come at once besides the initial window (its widen)
	credited     bool        // it has confirmed some
	dropped      uint64      // own items that never went out
	lately       []through   // what went out in datagrams in the last moments
	stuck        []time.Time // when some were dropped in whose place something had waited for long (quic_line.go)
}

// RPCConn is a connection over which both sides send calls.
type RPCConn struct {
	SC   *SecureConn
	Peer PeerID

	svc *Service
	cfg RPCConfig
	mu  sync.Mutex
	// opening is held for reading from the check that an own call may start until its CALL is
	// queued: the own $goaway waits for it and so never overtakes a CALL. Taken before mu.
	opening  sync.RWMutex
	aborting int // own calls canceled and not answered yet that need no slot anymore; see freeSlot
	unsent   int // frames of finished steps that are not queued yet; the connection stays open for them
	// Over QUIC, where each call has a stream (lanes.go): the CALLs sent and received, without $ping, and
	// how many the other side says it has sent ($goaway); and whether the connection ends as soon as the
	// last answer is here.
	called, arrived uint64
	announced       uint64
	endingSoon      bool
	// settled: our $goaway is on its way, all before it has had the time to arrive, and nothing came after it.
	settled bool
	greeted bool // something went out on the lane of the connection, which comes first (5.6)
	// accepting: the running calls of node.relay.accept, at a node that holds a reservation there (RL4)
	accepting atomic.Int32
	// lookupConn is the registration with cfg.Lookup for the single hop (lookup.go)
	lookupConn  *LookupConn
	out         map[uint64]*callEntry // own calls, until the ID is free
	in          map[uint64]*callEntry // incoming calls, until DONE/ERROR is sent
	notes       int                   // running and waiting handlers for NOTIFY; count like open calls (6.5)
	noteQueue   []noteStart           // those that wait (notify_run.go)
	noteRuns    bool                  // somebody works through noteQueue
	drain       bool                  // is being drained (SPEC 5.2) or goes away: no new own calls
	goawaySent  bool                  // own $goaway sent: later CALLs get 421 (VM11)
	goawayRecv  bool                  // $goaway of the other side received: no new own calls here
	recvReason  uint64                // its reason
	sentReason  uint64                // reason of the own $goaway
	watching    bool                  // a watch closes the connection once nothing is open
	onGoingAway func()                // called once when one side says $goaway (connection manager)
	away        chan struct{}         // closed once one side has said $goaway (e.g. a hold ends then, VM10)
	buffered    int                   // bytes of ITEMs not picked up (SPEC 6.5)
	bufFree     *sync.Cond            // wakes the read loop when the budget becomes free
	live        chan struct{}
	done        chan struct{}
	closing     chan struct{} // graceful close asked: send what is queued, then end the write side
	conce       sync.Once
	last        time.Time
	opened      time.Time    // when it was set up (for 5.2)
	rejected    atomic.Int32 // tokens of the peer that did not count (maxRejectedTokens)
	lastRecv    time.Time    // last received message (for $ping, LB2)
	answered    bool         // the other side has answered a call of this side: it lets it in (8.10)
	manifest    []Method     // of the other side, once hasManifest
	hasManifest bool
	known       bool // the manifest came from the cache: the other side has let this side in before
	pinging     bool // a $ping is under way
	// the read loop waits (6.5), and until when it last did: what the peer sent meanwhile was not
	// read, so no $ping counts against it
	paused    bool
	lastPause time.Time
	once      sync.Once
	lonce     sync.Once

	lane         *lane         // frames of the connection, over QUIC only NOTIFYs
	outbox       outbox        // what waits to go out (SPEC 5, 6.5)
	slots        chan struct{} // one entry per own open call (SPEC 6.5)
	sentMessages atomic.Uint64
	sentFrames   atomic.Uint64

	counted    bool                   // peer counted at Access
	own        map[string]TokenBundle // own tokens by token-ref; under mu
	shown      map[string]bool        // refs of those presented here with $present: the peer may fetch them (8.7); under mu
	admitted   bool                   // closed mode: peer admitted (8.10); under mu
	refused    bool                   // own connection after the deadline, not admitted, or the last token has ended: CALLs get 403; under mu
	lapsed     bool                   // was admitted and has lost its last token since (8.10); under mu
	rightsOn   bool                   // lookAtRights runs; under mu
	pending    []*waitingCall         // CALLs deferred before admission or during helloLoad, with what arrived for them; under mu
	helloLoad  bool                   // tokens from the HELLO are still being loaded (8.7); under mu
	helloToks  chan struct{}          // closed once the tokens from the HELLO are loaded (or failed)
	admitTimer *time.Timer
	firstTimer *time.Timer // see FirstMessageAfter; set before the loops start
	admitting  int         // what runs and may still admit the peer: loading the tokens of its HELLO, $present, $invite; under mu
	// admission deadline and its rest while calls run ($invite, guests of a relay; EL12, RF2);
	// under mu
	admitDeadline time.Time
	restCalls     int
	resting       bool
	admitRest     time.Duration
	restUntil     time.Time
	restTimer     *time.Timer
	described     any // answer of the other side's $describe (for WithValidate); nil = not yet; under mu
	fast          fastState
}

// HelloTokens is closed once the tokens from the remote HELLO are loaded or failed (8.7);
// without access at once. E.g. for the groups of a provider (PLANUNG 4e.6).
func HelloTokens(c *RPCConn) <-chan struct{} { return c.helloToks }

// SentStats returns how many Noise messages and frames were sent.
func SentStats(c *RPCConn) (messages, frames uint64) {
	return c.sentMessages.Load(), c.sentFrames.Load()
}

// ErrClosed: the connection has ended.
var ErrClosed = errors.New("alligator: connection closed")

// ownTokens: the own tokens of cfg for a connection to peer, TokensFor if set, otherwise
// Tokens (SPEC 8.7, PLANUNG EL26).
func ownTokens(cfg RPCConfig, peer PeerID) []TokenBundle {
	if cfg.TokensFor != nil && peer != "" {
		return cfg.TokensFor(peer)
	}
	return cfg.Tokens
}

// rpcFor fixes the own tokens of cfg for a connection to peer, so that the HELLO and $token
// use the same choice (PLANUNG EL26).
func rpcFor(cfg RPCConfig, peer PeerID) RPCConfig {
	cfg.Tokens = ownTokens(cfg, peer)
	cfg.TokensFor = nil
	return cfg
}

// FirstMessageAfter: a dialed connection over which nothing has gone out by then sends an empty message.
// The other side counts the connection only from the first message on and closes it if none comes (SPEC 4,
// PLANUNG HS1).
const FirstMessageAfter = 2 * time.Second

// ServeRPC starts the call layer on a connection after the HELLO. svc = nil: no
// own methods.
func ServeRPC(sc *SecureConn, svc *Service, cfg RPCConfig) *RPCConn {
	if svc == nil {
		svc, _ = NewService(nil) // offers nothing
	}
	if cfg.MaxOutbound <= 0 {
		cfg.MaxOutbound = DefaultMaxOutbound
	}
	if sc.Streams != nil {
		cfg.MaxOutbound = min(cfg.MaxOutbound, QUICCalls)
	}
	if cfg.MaxInbound <= 0 {
		cfg.MaxInbound = DefaultMaxInbound
	}
	if cfg.IdleTimeout == 0 {
		cfg.IdleTimeout = DefaultIdleTimeout
	}
	if cfg.PingAfter == 0 {
		cfg.PingAfter = DefaultPingAfter
	}
	if cfg.PingTimeout <= 0 {
		cfg.PingTimeout = DefaultPingTimeout
	}
	if cfg.WriteTimeout <= 0 {
		cfg.WriteTimeout = DefaultWriteTimeout
	}
	if cfg.HandlerTimeout == 0 {
		cfg.HandlerTimeout = DefaultHandlerTimeout
	}
	if cfg.MaxBufferedBytes <= 0 {
		cfg.MaxBufferedBytes = DefaultMaxBuffered
	}
	c := &RPCConn{
		SC: sc, Peer: sc.RemotePeerID, svc: svc, cfg: cfg,
		out: map[uint64]*callEntry{}, in: map[uint64]*callEntry{},
		live: make(chan struct{}), done: make(chan struct{}), closing: make(chan struct{}), away: make(chan struct{}), last: time.Now(), opened: time.Now(), lastRecv: time.Now(),
		lane: newLane(nil), slots: make(chan struct{}, cfg.MaxOutbound),
		helloToks: make(chan struct{}),
	}
	c.bufFree = sync.NewCond(&c.mu)
	c.outbox.stalled = time.AfterFunc(time.Hour, func() { checkStalled(c) })
	c.outbox.stalled.Stop()
	c.own, c.shown = map[string]TokenBundle{}, map[string]bool{}
	for _, b := range ownTokens(cfg, c.Peer) {
		c.own[string(TokenRef(b.Token))] = b
	}
	// who still comes with a replaced appKey gets nothing without a token (2.6)
	c.admitted = cfg.Access == nil || (cfg.Access.Open && !ComesWithOldKey(sc))
	if MayInitiate(sc) {
		c.lonce.Do(func() { close(c.live) })
	}
	if cfg.Lookup != nil && c.Peer != "" {
		c.lookupConn = &LookupConn{Peer: c.Peer, Ready: func() bool { return MayInitiate(sc) && !isClosed(c) },
			Ask: func(ctx context.Context, p PeerID) (any, error) {
				return Invoke(ctx, c, MethodLookup, []any{[]byte(p)})
			}}
		lookupConnOpened(cfg.Lookup, c.lookupConn)
	}
	if c.admitted { // open mode and the local transport admit at once
		auditOpen(c)
	}
	if sc.Initiator {
		// A pool sends one at once over the connection it keeps; this is for everybody else.
		c.firstTimer = time.AfterFunc(FirstMessageAfter, func() {
			if !isClosed(c) && c.sentMessages.Load() == 0 {
				send(c, c.lane, Frame{Type: FramePad})
			}
		})
	}
	startFast(c)
	startAccess(c)
	startRevocationPoll(c)
	go readLoop(c)
	go writeLoop(c, c.lane)
	if ownLanes(c) {
		go acceptLanes(c)
	}
	if cfg.IdleTimeout > 0 {
		go idleLoop(c)
	}
	if cfg.PingAfter > 0 {
		go pingLoop(c)
	}
	return c
}

// isClosed reports whether the connection has ended.
func isClosed(c *RPCConn) bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// RPCDone is closed as soon as the connection has ended.
func RPCDone(c *RPCConn) <-chan struct{} { return c.done }

// RPCAway is closed once one side has said $goaway (e.g. a hold ends then, PLANUNG VM10).
func RPCAway(c *RPCConn) <-chan struct{} { return c.away }

// CloseRPC ends the connection; open calls end locally with 502.
func CloseRPC(c *RPCConn) { shutdown(c) }

// CloseRPCGracefully ends the connection gracefully (SPEC 6.6): frames already queued still
// go out, then the write side closes (the other side sees the end and closes too); waits at
// most timeout for that, then ends it like CloseRPC. Open calls end with 502.
func CloseRPCGracefully(c *RPCConn, timeout time.Duration) {
	if isClosed(c) {
		return
	}
	SendGoaway(c, GoawayEnd) // the other side learns that later CALLs were not run (VM12)
	c.conce.Do(func() { close(c.closing) })
	select {
	case <-c.done:
	case <-time.After(timeout):
	}
	shutdown(c)
}

// closeWrite ends the write side of the connection (FIN) if it can, otherwise all of it.
func closeWrite(c *RPCConn) {
	if w, ok := c.SC.Conn.(interface{ CloseWrite() error }); ok && w.CloseWrite() == nil {
		return
	}
	shutdown(c)
}

func shutdown(c *RPCConn) {
	c.once.Do(func() {
		c.mu.Lock()
		over := ownLanes(c) && c.endingSoon && c.settled
		c.mu.Unlock()
		if over {
			CloseQUIC(c.SC.Streams) // nobody waits for a last byte
		}
		resetIfGone(c.SC.Conn)
		c.SC.Conn.Close()
		if c.admitTimer != nil {
			c.admitTimer.Stop()
		}
		if c.firstTimer != nil {
			c.firstTimer.Stop()
		}
		if c.counted {
			accessClosed(c.cfg.Access, []byte(c.Peer))
		}
		if c.lookupConn != nil {
			lookupConnClosed(c.cfg.Lookup, c.lookupConn)
		}
		c.mu.Lock()
		for _, l := range openLanes(c) {
			breakLane(l)
		}
		c.pending = nil
		for _, e := range c.out {
			stepEntry(c, e, CallEvent{Type: EvConnLost})
		}
		for _, e := range c.in {
			stepEntry(c, e, CallEvent{Type: EvConnLost})
		}
		close(c.done)
		c.bufFree.Broadcast()
		c.mu.Unlock()
		dropOutbox(c)
	})
}

const (
	// MaxAborting: this many canceled own calls without an answer take no slot; every further one keeps its
	// own (SPEC 6.5). Over QUIC only as many as leave streams for others (5.6).
	MaxAborting = 1024
	// CanceledSlotAfter: over QUIC a canceled own call gives its slot back after this time at the latest.
	CanceledSlotAfter = 10 * time.Second
)

func maxAborting(c *RPCConn) int {
	if ownLanes(c) {
		return max(QUICCalls-c.cfg.MaxOutbound, 0)
	}
	return MaxAborting
}

// freeSlot frees the slot of an own call under MaxOutbound once it is over, or already when this side cancels
// it: the callee answers in the order it reads, so before the next CALL (6.2), and one that never does must
// not take all slots. Over QUIC the next CALL may overtake the ERROR on another stream, so there the
// answer frees it, or CanceledSlotAfter. c.mu is locked.
func freeSlot(c *RPCConn, e *callEntry, was, now CallPhase) {
	switch {
	case was == now:
	case now == PhaseAborting:
		if !ownLanes(c) {
			freeCanceled(c, e)
			return
		}
		time.AfterFunc(CanceledSlotAfter, func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			if e.st.Phase == PhaseAborting {
				freeCanceled(c, e)
			}
		})
	case now != PhaseClosed:
	case !e.canceled:
		<-c.slots
	default:
		if c.aborting--; c.aborting >= maxAborting(c) {
			<-c.slots
		}
	}
}

// freeCanceled: a canceled call needs no slot anymore, unless there are too many of them; c.mu is locked.
func freeCanceled(c *RPCConn, e *callEntry) {
	e.canceled = true
	if c.aborting++; c.aborting <= maxAborting(c) {
		<-c.slots
	}
}

// stepEntry applies an event to a call (c.mu is locked) and carries out the
// notification to the application. The caller sends the frames after unlocking.
func stepEntry(c *RPCConn, e *callEntry, ev CallEvent) CallStep {
	st, r := StepCall(e.st, ev)
	was := e.st.Phase
	e.st = st
	if !e.callee && !e.noSlot {
		freeSlot(c, e, was, st.Phase)
	}
	switch r.App.Type {
	case AppItem:
		addItem(c, e, r.App.Value, 0)
	case AppResult:
		e.final = &callResult{value: r.App.Value}
	case AppError:
		e.final = &callResult{err: NewCallError(r.App.Code, "")}
	case AppCancel:
		e.cancel()
	case AppInputDone:
		e.inDone = true
	}
	if st.Phase == PhaseClosed {
		// What the application can still pick up now belongs to it, no longer to the connection.
		releaseBytes(c, e, e.held)
		if st.Callee {
			if c.in[st.ID] == e {
				delete(c.in, st.ID) // no longer counts as open (SPEC 6.5)
			}
		} else if c.out[st.ID] == e {
			delete(c.out, st.ID) // ID free
		}
		if s := e.lane.stream; s != nil && c.fast.calls[s.ID] == e {
			delete(c.fast.calls, s.ID)
		}
	}
	if r.Local == nil {
		close(e.changed)
		e.changed = make(chan struct{})
	}
	c.unsent += len(r.Send)
	return r
}

// itemInfo is the estimated size of a received item, and its rank (makeRoom): which are the newest.
type itemInfo struct {
	size int
	rank uint64
}

// addItem keeps a received item for the application; c.mu is locked.
func addItem(c *RPCConn, e *callEntry, v any, rank uint64) {
	n := ValueSize(v)
	e.items = append(e.items, v)
	e.about = append(e.about, itemInfo{n, rank})
	e.held += n
	c.buffered += n
}

// sendAll sends the frames of steps of one call (without c.mu locked).
func sendAll(c *RPCConn, l *lane, fs []Frame) {
	for _, f := range fs {
		b, err := EncodeFrames(f)
		if err != nil || len(b) > MaxPlaintext {
			shutdown(c)
			return
		}
		sendEncoded(c, l, f, b, true)
	}
}

// ownID says whether an ID belongs to the own calls (initiator odd, SPEC 6.1).
func ownID(c *RPCConn, id uint64) bool {
	return (id%2 == 1) == c.SC.Initiator
}

// pingLoop: sign of life while calls are open (SPEC 4, PLANUNG LB2). Open calls (own or
// incoming) and nothing received for PingAfter → $ping; no answer within PingTimeout →
// lost. Idle connections never ping (0 bytes).
func pingLoop(c *RPCConn) {
	tick := time.NewTicker(max(c.cfg.PingAfter/4, 5*time.Millisecond))
	defer tick.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-tick.C:
			c.mu.Lock()
			due := !c.pinging && !c.paused && pingWanted(c) && time.Since(c.lastRecv) >= c.cfg.PingAfter
			if due {
				c.pinging = true
			}
			c.mu.Unlock()
			if due {
				go func() {
					start := time.Now()
					if pingWithin(c, c.cfg.PingTimeout) || pausedSince(c, start) {
						c.mu.Lock()
						c.pinging = false
						c.mu.Unlock()
					} else {
						shutdown(c) // lost: open calls end with 502
					}
				}()
			}
		}
	}
}

// pausedSince: this side has not read all the time since start (6.5), so an answer may be waiting.
func pausedSince(c *RPCConn, start time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return !isClosed(c) && (c.paused || c.lastPause.After(start))
}

// pingWanted: calls are open that want a sign of life; a hold does not (PLANUNG VM10: 0 bytes
// while idle). c.mu is locked.
func pingWanted(c *RPCConn) bool {
	for _, e := range c.in {
		if !e.quiet {
			return true
		}
	}
	for _, e := range c.out {
		if !e.quiet {
			return true
		}
	}
	return false
}

// pingWithin calls $ping without a slot under MaxOutbound (64 quiet streams must not hold it up);
// any answer counts, also an ERROR. false: no answer in time.
func pingWithin(c *RPCConn, d time.Duration) bool {
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	e, err := openCallWith(ctx, c, MethodPing, KindCall, nil, false, false)
	if err != nil {
		return false
	}
	_, err = resultOf(ctx, c, e) // cancels the ping itself after the deadline
	if errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var ce *CallError
	return !(errors.As(err, &ce) && ce.Code == CodeConnectionLost)
}

func idleLoop(c *RPCConn) {
	tick := time.NewTicker(c.cfg.IdleTimeout / 4)
	defer tick.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-tick.C:
			c.mu.Lock()
			idle := len(c.in) == 0 && len(c.out) == 0 && c.notes == 0 && time.Since(c.last) >= c.cfg.IdleTimeout
			c.mu.Unlock()
			if idle {
				GoawayRPC(c, GoawayIdle, 0, 0)
				return
			}
		}
	}
}

// Closed says whether the connection has ended.
func Closed(c *RPCConn) bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}
