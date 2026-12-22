package alligator

import (
	"context"
	"errors"
	"fmt"
	"iter"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// Calls (SPEC 6, Appendix E): connection, batching and kind 0. The state of each call
// comes from callstate.go, streams from stream.go; NOTIFY has no state.

// Error codes (SPEC 6.4).
const (
	CodeBadRequest     = 400
	CodeForbidden      = 403
	CodeNotFound       = 404
	CodeTooMany        = 429
	CodeGoingAway      = 421 // not run, the connection goes away (PLANUNG VM11)
	CodeCanceled       = 499
	CodeInternal       = 500
	CodeConnectionLost = 502 // local only, never sent
	CodeUnreachable    = 503
	CodeTimeout        = 504 // handler too long or blocked sending too long (SPEC 4, 6.4)
	FirstAppErrorCode  = 1000
	DefaultMaxInbound  = 64
	DefaultMaxOutbound = 64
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

// CallError is the result of a call that ends with ERROR. Handlers return it to
// send a specific code; every other error becomes 500.
type CallError struct {
	Code    uint64
	Message string
}

func (e *CallError) Error() string {
	if e.Message == "" {
		return fmt.Sprintf("alligator: call ended with %d", e.Code)
	}
	return fmt.Sprintf("alligator: call ended with %d: %s", e.Code, e.Message)
}

// NewCallError creates a CallError.
func NewCallError(code uint64, message string) *CallError {
	return &CallError{Code: code, Message: message}
}

// SendableCode says whether a code may be sent: 400–599 except 502, or from 1000.
func SendableCode(code uint64) bool {
	return (code >= 400 && code <= 599 && code != CodeConnectionLost) || code >= FirstAppErrorCode
}

// ReceivedCode maps a received code: codes that are not allowed count as 500.
func ReceivedCode(code uint64) uint64 {
	if !SendableCode(code) {
		return CodeInternal
	}
	return code
}

// Request describes an incoming call for the handler. (The function Call makes calls
// itself, so the type is named differently than in TS and Rust.)
type Request struct {
	Peer   PeerID
	Method string
	Args   []any
	// Conn is the connection over which the call came (e.g. for callbacks).
	Conn *RPCConn
}

// Handler handles a call with kind 0. The context ends on cancellation or
// end of connection.
type Handler func(ctx context.Context, call Request) (any, error)

// StreamHandler handles a call with stream (kind 1 to 3, SPEC 6): `in` yields
// the input up to its DONE (empty for kind 2), `out` sends an item and waits without
// credit (error for kind 1); the return value is the result.
type StreamHandler func(ctx context.Context, req Request, in iter.Seq2[any, error], out func(any) error) (any, error)

// ServiceMethod is an offered method. Kind 0 and 4 (NOTIFY) need Handler, kind 1
// to 3 Stream. For NOTIFY the result of the handler is discarded.
type ServiceMethod struct {
	Name     string
	ID       uint64
	Kind     uint8
	Handler  Handler
	Stream   StreamHandler
	Describe map[string]any // for $describe (SPEC 7.2), optional
}

// Service is what a node offers: manifest, handlers and descriptions.
type Service struct {
	Manifest      []Method
	ManifestBytes []byte
	ManifestHash  []byte
	handlers      map[uint64]ServiceMethod
	describe      map[any]any
}

// NewService checks the methods and builds manifest and hash.
func NewService(methods []ServiceMethod) (*Service, error) {
	s := &Service{handlers: map[uint64]ServiceMethod{}, describe: map[any]any{}}
	var ms []Method
	for _, m := range methods {
		ok := ((m.Kind == KindCall || m.Kind == KindNotify) && m.Handler != nil && m.Stream == nil) ||
			(m.Kind >= KindInput && m.Kind <= KindDuplex && m.Stream != nil && m.Handler == nil)
		if !ok {
			return nil, ErrManifest
		}
		// check schemas already on creation (7.2): a broken schema would make every call fail
		if m.Describe != nil {
			if bad := DescribeFault(m.Describe); bad != "" {
				return nil, fmt.Errorf("%w: method %s: schema %s", ErrManifest, m.Name, bad)
			}
		}
		ms = append(ms, Method{Name: m.Name, ID: m.ID, Kind: m.Kind})
		s.handlers[m.ID] = m
		if m.Describe != nil {
			d := map[any]any{}
			for k, v := range m.Describe {
				d[k] = v
			}
			s.describe[m.Name] = d
		}
	}
	b, err := EncodeManifest(ms)
	if err != nil {
		return nil, err
	}
	s.ManifestBytes = b
	s.ManifestHash = ManifestHash(b)
	s.Manifest, _ = DecodeManifest(b)
	return s, nil
}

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
	// Cache for manifests of the other side; nil = separate cache per connection.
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
	callee  bool   // immutable
	st      CallState
	items   []any              // received ITEMs; at most as many as credits were granted
	sizes   []int              // estimated size of each ITEM in items
	held    int                // bytes that still count in the connection's budget
	final   *callResult        // caller: result or error for the application
	inDone  bool               // callee: input ended with DONE
	input   any                // callee: schema of the items of the input stream (7.2), nil = none
	changed chan struct{}      // closed and replaced on every change
	cancel  context.CancelFunc // callee: cancel handler

	// Schemas of the output (`item`, `result`; 7.2, 9.3), nil = none: the callee checks
	// what it sends, the caller with WithValidate what it receives.
	item, result any
	outFault     error // first violation of item/result; the call ends with it

	noSlot      bool          // caller: $ping, no slot under MaxOutbound
	sendTimeout time.Duration // callee: longest wait for credits (LB4); 0 = none
}

// RPCConn is a connection over which both sides send calls.
type RPCConn struct {
	SC   *SecureConn
	Peer PeerID

	svc *Service
	cfg RPCConfig
	mu  sync.Mutex
	// lookupConn is the registration with cfg.Lookup for the single hop (lookup.go)
	lookupConn  *LookupConn
	out         map[uint64]*callEntry // own calls, until the ID is free
	in          map[uint64]*callEntry // incoming calls, until DONE/ERROR is sent
	notes       int                   // running handlers for NOTIFY; count like open calls (6.5)
	drain       bool                  // is being drained (SPEC 5.2) or goes away: no new own calls
	goawaySent  bool                  // own $goaway sent: later CALLs get 421 (VM11)
	goawayRecv  bool                  // $goaway of the other side received: no new own calls here
	recvReason  uint64                // its reason
	watching    bool                  // a watch closes the connection once nothing is open
	onGoingAway func()                // called once when one side says $goaway (connection manager)
	buffered    int                   // bytes of ITEMs not picked up (SPEC 6.5)
	bufFree     *sync.Cond            // wakes the read loop when the budget becomes free
	live        chan struct{}
	done        chan struct{}
	closing     chan struct{} // graceful close asked: send what is queued, then end the write side
	conce       sync.Once
	last        time.Time
	lastRecv    time.Time // last received message (for $ping, LB2)
	pinging     bool      // a $ping is under way
	once        sync.Once
	lonce       sync.Once

	queue        chan []byte   // encoded frames for the writer (batching, SPEC 5)
	slots        chan struct{} // one entry per own open call (SPEC 6.5)
	sentMessages atomic.Uint64
	sentFrames   atomic.Uint64

	counted    bool                   // peer counted at Access
	own        map[string]TokenBundle // own tokens by token-ref; under mu
	admitted   bool                   // closed mode: peer admitted (8.10); under mu
	refused    bool                   // own connection after the deadline, not admitted: CALLs get 403; under mu
	pending    []Frame                // CALLs deferred before admission or during helloLoad; under mu
	helloLoad  bool                   // tokens from the HELLO are still being loaded (8.7); under mu
	helloToks  chan struct{}          // closed once the tokens from the HELLO are loaded (or failed)
	admitTimer *time.Timer
	// admission deadline and its rest during $invite (EL12); under mu
	admitDeadline time.Time
	invites       int
	resting       bool
	admitRest     time.Duration
	restTimer     *time.Timer
	described     any // answer of the other side's $describe (for WithValidate); nil = not yet; under mu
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

// ServeRPC starts the call layer on a connection after the HELLO. svc = nil: no
// own methods.
func ServeRPC(sc *SecureConn, svc *Service, cfg RPCConfig) *RPCConn {
	if svc == nil {
		svc, _ = NewService(nil) // offers nothing
	}
	if cfg.MaxOutbound <= 0 {
		cfg.MaxOutbound = DefaultMaxOutbound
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
	if cfg.HandlerTimeout == 0 {
		cfg.HandlerTimeout = DefaultHandlerTimeout
	}
	if cfg.MaxBufferedBytes <= 0 {
		cfg.MaxBufferedBytes = DefaultMaxBuffered
	}
	if cfg.Cache == nil {
		cfg.Cache = NewManifestCache(16)
	}
	c := &RPCConn{
		SC: sc, Peer: sc.RemotePeerID, svc: svc, cfg: cfg,
		out: map[uint64]*callEntry{}, in: map[uint64]*callEntry{},
		live: make(chan struct{}), done: make(chan struct{}), closing: make(chan struct{}), last: time.Now(), lastRecv: time.Now(),
		queue: make(chan []byte, 256), slots: make(chan struct{}, cfg.MaxOutbound),
		helloToks: make(chan struct{}),
	}
	c.bufFree = sync.NewCond(&c.mu)
	c.own = map[string]TokenBundle{}
	for _, b := range ownTokens(cfg, c.Peer) {
		c.own[string(TokenRef(b.Token))] = b
	}
	c.admitted = cfg.Access == nil || cfg.Access.Open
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
	startAccess(c)
	startRevocationPoll(c)
	go readLoop(c)
	go writeLoop(c)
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
		c.SC.Conn.Close()
		if c.admitTimer != nil {
			c.admitTimer.Stop()
		}
		if c.counted {
			accessClosed(c.cfg.Access, []byte(c.Peer))
		}
		if c.lookupConn != nil {
			lookupConnClosed(c.cfg.Lookup, c.lookupConn)
		}
		c.mu.Lock()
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
	})
}

// stepEntry applies an event to a call (c.mu is locked) and carries out the
// notification to the application. The caller sends the frames after unlocking.
func stepEntry(c *RPCConn, e *callEntry, ev CallEvent) CallStep {
	st, r := StepCall(e.st, ev)
	e.st = st
	switch r.App.Type {
	case AppItem:
		n := ValueSize(r.App.Value)
		e.items = append(e.items, r.App.Value)
		e.sizes = append(e.sizes, n)
		e.held += n
		c.buffered += n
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
			if !e.noSlot {
				<-c.slots
			}
		}
	}
	if r.Local == nil {
		close(e.changed)
		e.changed = make(chan struct{})
	}
	return r
}

// sendAll sends the frames of a step (without c.mu locked).
func sendAll(c *RPCConn, fs []Frame) {
	for _, f := range fs {
		send(c, f)
	}
}

// send queues a frame for the writer. Frames that accumulate until then go out
// batched in one Noise message.
func send(c *RPCConn, f Frame) {
	b, err := EncodeFrames(f)
	if err != nil || len(b) > MaxPlaintext {
		shutdown(c)
		return
	}
	select {
	case c.queue <- b:
	case <-c.done:
		return
	}
	c.mu.Lock()
	c.last = time.Now()
	c.mu.Unlock()
}

// writeLoop takes a frame, lets other goroutines run briefly and then empties the
// queue without blocking. What fits together into 65519 bytes becomes one message
// (padded per 5.3 at level 1).
func writeLoop(c *RPCConn) {
	var carry []byte
	for {
		msg := carry
		carry = nil
		if msg == nil {
			select {
			case msg = <-c.queue:
			case <-c.done:
				return
			case <-c.closing:
				// graceful close: what is still queued, then the end of the write side
				select {
				case msg = <-c.queue:
				default:
					closeWrite(c)
					return
				}
			}
			runtime.Gosched()
		}
		n := uint64(1)
	drain:
		for {
			select {
			case b := <-c.queue:
				if len(msg)+len(b) > MaxPlaintext {
					carry = b
					break drain
				}
				msg = append(msg, b...)
				n++
			default:
				break drain
			}
		}
		// count before sending: otherwise the answer may arrive before it is counted
		c.sentMessages.Add(1)
		c.sentFrames.Add(n)
		if err := Send(c.SC, PadMessage(msg, c.SC.Level)); err != nil {
			shutdown(c)
			return
		}
	}
}

func sendError(c *RPCConn, id, code uint64) {
	send(c, Frame{Type: FrameError, ID: id, Code: code})
}

// ownID says whether an ID belongs to the own calls (initiator odd, SPEC 6.1).
func ownID(c *RPCConn, id uint64) bool {
	return (id%2 == 1) == c.SC.Initiator
}

func readLoop(c *RPCConn) {
	defer shutdown(c)
	for {
		msg, err := Recv(c.SC)
		if err != nil {
			// Only protocol errors go into the audit log: length 0 or decryption.
			if errors.Is(err, ErrConnection) {
				auditConn(c, "conn", "transport")
			}
			return
		}
		c.lonce.Do(func() { close(c.live) }) // lift the send block (B7)
		frames, err := DecodeFrames(msg)
		if err != nil {
			auditConn(c, "conn", "protocol")
			return // connection error (SPEC 5.1)
		}
		c.mu.Lock()
		c.last = time.Now()
		c.lastRecv = c.last
		c.mu.Unlock()
		for _, f := range frames {
			if !handleFrame(c, f) {
				auditConn(c, "conn", "protocol")
				return
			}
		}
		// Byte budget (SPEC 6.5): do not read further until the application has picked up.
		c.mu.Lock()
		for c.buffered > c.cfg.MaxBufferedBytes && !Closed(c) {
			c.bufFree.Wait()
		}
		c.mu.Unlock()
		if Closed(c) {
			return
		}
	}
}

// handleFrame processes a frame; false = connection error.
func handleFrame(c *RPCConn, f Frame) bool {
	var ev CallEvent
	switch f.Type {
	case FrameCall:
		return handleCall(c, f)
	case FrameItem:
		ev = CallEvent{Type: EvRecvItem, Value: f.Value}
	case FrameDone:
		ev = CallEvent{Type: EvRecvDone, Value: f.Value}
	case FrameError:
		ev = CallEvent{Type: EvRecvError, N: f.Code}
	case FrameCredit:
		ev = CallEvent{Type: EvRecvCredit, N: f.N}
	case FrameNotify:
		handleNotify(c, f)
		return true
	default:
		return true // PAD: ignore
	}
	c.mu.Lock()
	e := c.in[f.ID] // frame of the caller for an incoming call
	if ownID(c, f.ID) {
		e = c.out[f.ID] // answer to an own call
	}
	if e == nil {
		c.mu.Unlock()
		return true // unknown or finished ID: ignore (SPEC 6.2)
	}
	// Items of the input stream against input from $describe (7.2): the first violation ends
	// the call with 400, the handler is cancelled
	if f.Type == FrameItem && e.input != nil && CallActive(e.st) {
		if bad := CheckSchema(e.input, f.Value); bad != nil {
			r := stepEntry(c, e, CallEvent{Type: EvFail, N: CodeBadRequest})
			e.cancel()
			c.mu.Unlock()
			for _, x := range r.Send {
				if x.Type == FrameError {
					x.Message, x.HasMessage = SchemaPathText("input", bad.Path)+": "+bad.Reason, true
				}
				send(c, x)
			}
			return true
		}
	}
	r := stepEntry(c, e, ev)
	if f.Type == FrameError && r.App.Type == AppError && f.HasMessage {
		e.final.err = NewCallError(r.App.Code, f.Message)
	}
	c.mu.Unlock()
	sendAll(c, r.Send)
	return true
}

func handleCall(c *RPCConn, f Frame) bool {
	if ownID(c, f.ID) {
		return false // wrong parity (SPEC 5.1)
	}
	c.mu.Lock()
	if _, active := c.in[f.ID]; active || slices.ContainsFunc(c.pending, func(p Frame) bool { return p.ID == f.ID }) {
		c.mu.Unlock()
		return false // ID still active (SPEC 5.1)
	}
	if c.goawaySent {
		c.mu.Unlock()
		sendError(c, f.ID, CodeGoingAway) // not run: may go elsewhere (VM11)
		return true
	}
	if len(c.in)+c.notes+len(c.pending) >= c.cfg.MaxInbound {
		c.mu.Unlock()
		sendError(c, f.ID, CodeTooMany)
		return true
	}
	// Closed mode (8.10): until admission only $token and $present; in both modes
	// CALLs wait until the tokens from the HELLO are loaded (8.7).
	// $invite too, it brings the token (EL9)
	tokenMethod := f.Method == MethodToken || f.Method == MethodPresent || f.Method == MethodInvite
	withArgs := tokenMethod || f.Method == MethodRevocations || f.Method == MethodLookup
	// $ping is always answered, also before admission, without rights (SPEC 4, LB2)
	if c.refused && !c.admitted && !tokenMethod && f.Method != MethodPing {
		c.mu.Unlock()
		sendError(c, f.ID, CodeForbidden)
		return true
	}
	if (!c.admitted || c.helloLoad) && !tokenMethod && f.Method != MethodPing {
		c.pending = append(c.pending, f)
		c.mu.Unlock()
		return true
	}
	var m ServiceMethod
	switch {
	case f.Method == MethodManifest:
		m = ServiceMethod{Name: "$manifest", Handler: func(context.Context, Request) (any, error) { return c.svc.ManifestBytes, nil }}
	case f.Method == MethodDescribe:
		m = ServiceMethod{Name: "$describe", Handler: func(context.Context, Request) (any, error) { return c.svc.describe, nil }}
	case f.Method == MethodToken:
		m = ServiceMethod{Name: "$token", Handler: func(_ context.Context, r Request) (any, error) { return tokenAnswer(c, r.Args) }}
	case f.Method == MethodRevocations && c.cfg.Revocations != nil:
		m = ServiceMethod{Name: "$revocations", Kind: KindOutput, Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			return revocationsAnswer(ctx, c, r.Args, out)
		}}
	case f.Method == MethodLookup && c.cfg.Lookup != nil:
		m = ServiceMethod{Name: "$lookup", Handler: func(ctx context.Context, r Request) (any, error) { return lookupHandler(ctx, c, r.Args) }}
	case f.Method == MethodPresent:
		m = ServiceMethod{Name: "$present", Handler: func(ctx context.Context, r Request) (any, error) { return presentAnswer(ctx, c, r.Args) }}
	case f.Method == MethodInvite && c.cfg.Invite != nil && c.Peer != "" && inviteFrom(c) != "":
		m = ServiceMethod{Name: "$invite", Handler: func(ctx context.Context, r Request) (any, error) { return inviteAnswer(ctx, c, r.Args) }}
	case f.Method == MethodPing:
		m = ServiceMethod{Name: "$ping", Handler: func(context.Context, Request) (any, error) { return nil, nil }}
	default:
		m = c.svc.handlers[f.Method]
	}
	if m.Handler == nil && m.Stream == nil {
		c.mu.Unlock()
		sendError(c, f.ID, CodeNotFound)
		return true
	}
	if (f.Method < FirstAppMethodID && !withArgs && len(f.Args) != 0) || m.Kind == KindNotify {
		c.mu.Unlock()
		sendError(c, f.ID, CodeBadRequest) // CALL to kind 4: 400 (SPEC 6.2)
		return true
	}
	if f.Method >= FirstAppMethodID && !permitted(c, m, f.Args) {
		c.mu.Unlock()
		auditConn(c, "forbidden", m.Name)
		sendError(c, f.ID, CodeForbidden) // SPEC 8.5
		return true
	}
	// arguments against the schema from $describe (7.2, 9.3), only after authorization
	if schema, ok := m.Describe["args"]; ok {
		if e := CheckSchema(schema, f.Args); e != nil {
			c.mu.Unlock()
			send(c, Frame{Type: FrameError, ID: f.ID, Code: CodeBadRequest, Message: SchemaMessage(e), HasMessage: true})
			return true
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	e := &callEntry{id: f.ID, callee: true, st: NewCallState(true, m.Kind, f.ID), changed: make(chan struct{}), cancel: cancel, input: m.Describe["input"]}
	if !c.cfg.SkipOutputCheck {
		e.item, e.result = m.Describe["item"], m.Describe["result"]
	}
	// Maximum duration (LB3): timeoutS of the method, otherwise the default of the node for
	// calls; streams may run long (watch, terminal). Blocked sending (LB4): only with
	// timeoutS of the method, since a reader may pause (video, download).
	limit, own := timeoutOf(m)
	if own && limit > 0 {
		e.sendTimeout = limit
	}
	if !own {
		limit = c.cfg.HandlerTimeout
	}
	c.in[f.ID] = e
	c.mu.Unlock()
	if limit > 0 && (own || m.Stream == nil) {
		t := time.AfterFunc(limit, func() { failEntry(c, e, CodeTimeout) })
		go func() { <-ctx.Done(); t.Stop() }()
	}
	go runHandler(c, e, ctx, m, Request{Peer: c.Peer, Method: m.Name, Args: f.Args, Conn: c})
	return true
}

// timeoutOf: timeoutS from the description of a method (SPEC 4, 7.2); 0 = none (< 0 then).
func timeoutOf(m ServiceMethod) (time.Duration, bool) {
	n, ok := intValue(m.Describe["timeoutS"])
	if !ok {
		return 0, false
	}
	if n == 0 {
		return -1, true
	}
	return time.Duration(n) * time.Second, true
}

// failEntry ends an incoming call with an error (e.g. 504) and cancels the handler; what
// the handler still returns is discarded.
func failEntry(c *RPCConn, e *callEntry, code uint64) {
	c.mu.Lock()
	r := stepEntry(c, e, CallEvent{Type: EvFail, N: code})
	c.mu.Unlock()
	sendAll(c, r.Send)
	e.cancel()
}

func runHandler(c *RPCConn, e *callEntry, ctx context.Context, m ServiceMethod, call Request) {
	var res any
	var err error
	func() {
		defer func() {
			if r := recover(); r != nil {
				err = fmt.Errorf("handler crashed: %v", r)
			}
		}()
		if m.Stream != nil {
			s := &Stream{c: c, e: e}
			in := func(func(any, error) bool) {} // kind 2: no input
			if m.Kind&KindInput != 0 {
				in = Items(ctx, s)
			}
			res, err = m.Stream(ctx, call, in, func(v any) error { return StreamSend(ctx, s, v) })
		} else {
			res, err = m.Handler(ctx, call)
		}
	}()
	defer e.cancel()
	c.mu.Lock()
	fault := e.outFault
	c.mu.Unlock()
	if fault != nil {
		err = fault // an item was wrong: the call ends with 500 (9.3)
	} else if err == nil && e.result != nil {
		if bad := CheckSchema(e.result, res); bad != nil {
			bad.Root = "result"
			err = bad
		}
	}
	if err == nil {
		b, encErr := EncodeFrames(Frame{Type: FrameDone, ID: e.id, Value: res, HasValue: true})
		if encErr == nil && len(b) <= MaxPlaintext {
			c.mu.Lock()
			r := stepEntry(c, e, CallEvent{Type: EvFinish, Value: res})
			c.mu.Unlock()
			sendAll(c, r.Send) // empty after cancellation: discard result
			return
		}
		err = errors.New("result not encodable")
	}
	code, msg := uint64(CodeInternal), "" // no details to the outside (9.3)
	var ce *CallError
	if errors.As(err, &ce) && SendableCode(ce.Code) {
		code, msg = ce.Code, truncateUTF8(ce.Message, errorMessageMaxSize)
	} else if ctx.Err() == nil {
		reportHandlerError(c, m.Name, err) // goes out only as 500
	}
	c.mu.Lock()
	r := stepEntry(c, e, CallEvent{Type: EvFail, N: code})
	c.mu.Unlock()
	for _, f := range r.Send {
		if f.Type == FrameError && msg != "" {
			f.Message, f.HasMessage = msg, true
		}
		send(c, f)
	}
}

// handleNotify starts the handler of a method with kind 4. Everything else is silently
// discarded: unknown method, kind ≠ 4, above the limit of open calls (SPEC 6.2, 6.5).
func handleNotify(c *RPCConn, f Frame) {
	if f.Method == MethodGoaway {
		onGoaway(c, f.Args) // protocol: always, also before admission
		return
	}
	m, ok := c.svc.handlers[f.Method]
	if !ok || m.Kind != KindNotify {
		return
	}
	c.mu.Lock()
	if len(c.in)+c.notes >= c.cfg.MaxInbound || !c.admitted || c.goawaySent { // before admission or after the own $goaway: discard silently (8.10, VM11)
		c.mu.Unlock()
		return
	}
	// node.nat.* without a right also as NOTIFY (13.2, 13.4; finding in 4b.6)
	if !IsFreeMethod(m.Name) && !allowed(c, m, f.Args) { // discard silently, but log (8.5, 9.3)
		c.mu.Unlock()
		auditConn(c, "forbidden", m.Name)
		return
	}
	if schema, ok := m.Describe["args"]; ok && CheckSchema(schema, f.Args) != nil {
		c.mu.Unlock()
		return // wrong arguments: discard silently (6.2, 9.3)
	}
	c.notes++
	c.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	limit, own := timeoutOf(m)
	if !own {
		limit = c.cfg.HandlerTimeout
	}
	// The slot is freed at the end of the handler or at the deadline, whichever comes first.
	var free sync.Once
	release := func() {
		free.Do(func() {
			c.mu.Lock()
			c.notes--
			c.mu.Unlock()
		})
	}
	if limit > 0 {
		t := time.AfterFunc(limit, func() {
			reportHandlerError(c, m.Name, NewCallError(CodeTimeout, "")) // too long (SPEC 4)
			cancel()
			release()
		})
		go func() { <-ctx.Done(); t.Stop() }()
	}
	go func() {
		go func() {
			select {
			case <-c.done:
				cancel() // end of connection cancels the handler
			case <-ctx.Done():
			}
		}()
		defer func() {
			if r := recover(); r != nil {
				reportHandlerError(c, m.Name, fmt.Errorf("handler crashed: %v", r))
			}
			cancel()
			release()
		}()
		if _, err := m.Handler(ctx, Request{Peer: c.Peer, Method: m.Name, Args: f.Args, Conn: c}); err != nil {
			reportHandlerError(c, m.Name, err) // never send (SPEC 6.2)
		}
	}()
}

// reportHandlerError calls OnHandlerError; a crash in the hook itself is swallowed.
func reportHandlerError(c *RPCConn, method string, err error) {
	if c.cfg.OnHandlerError == nil {
		return
	}
	defer func() { recover() }()
	c.cfg.OnHandlerError(method, err)
}

// waitLive waits until the responder may send (B7) and checks the size of the frame.
func waitLive(ctx context.Context, c *RPCConn, f Frame) error {
	select {
	case <-c.live:
	case <-c.done:
		return NewCallError(CodeConnectionLost, "")
	case <-ctx.Done():
		return ctx.Err()
	}
	if b, err := EncodeFrames(f); err != nil || len(b) > MaxPlaintext {
		return ErrValue
	}
	return nil
}

// notifyID sends a NOTIFY to a method with kind 4: no response, no ID (SPEC 6).
// The sender does not learn whether it arrives. For applications: Notify in api.go.
func notifyID(ctx context.Context, c *RPCConn, method uint64, args []any) error {
	if args == nil {
		args = []any{}
	}
	f := Frame{Type: FrameNotify, Method: method, Args: args}
	if err := waitLive(ctx, c, f); err != nil {
		return err
	}
	if GoingAway(c) {
		return NewCallError(CodeGoingAway, "connection going away")
	}
	send(c, f)
	return nil
}

// openCall assigns an ID and sends CALL. The responder first waits until the
// send block is lifted (B7); at most MaxOutbound own calls are open (6.5).
func openCall(ctx context.Context, c *RPCConn, method uint64, kind uint8, args []any) (*callEntry, error) {
	return openCallWith(ctx, c, method, kind, args, true)
}

// openCallWith: slot = false only for $ping.
func openCallWith(ctx context.Context, c *RPCConn, method uint64, kind uint8, args []any, slot bool) (*callEntry, error) {
	if args == nil {
		args = []any{}
	}
	if err := waitLive(ctx, c, Frame{Type: FrameCall, ID: MaxFrameUint, Method: method, Args: args}); err != nil {
		return nil, err
	}
	if slot {
		select {
		case c.slots <- struct{}{}:
		case <-c.done:
			return nil, NewCallError(CodeConnectionLost, "")
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	c.mu.Lock()
	select {
	case <-c.done:
		if slot {
			<-c.slots
		}
		c.mu.Unlock()
		return nil, NewCallError(CodeConnectionLost, "")
	default:
	}
	if slot && (c.goawaySent || c.goawayRecv) { // not sent (VM11); the $ping still goes
		<-c.slots
		c.mu.Unlock()
		return nil, NewCallError(CodeGoingAway, "connection going away")
	}
	id := uint64(0)
	if c.SC.Initiator {
		id = 1
	}
	for c.out[id] != nil {
		id += 2 // prefer the smallest free ID (SPEC 6.1)
	}
	e := &callEntry{id: id, st: NewCallState(false, kind, id), changed: make(chan struct{}), noSlot: !slot}
	c.out[id] = e
	c.mu.Unlock()
	send(c, Frame{Type: FrameCall, ID: id, Method: method, Args: args})
	return e, nil
}

// cancelEntry cancels an own call (ERROR 499); the ID stays taken until the
// other side sends DONE or ERROR (SPEC 6.1).
func cancelEntry(c *RPCConn, e *callEntry) {
	c.mu.Lock()
	r := stepEntry(c, e, CallEvent{Type: EvCancel})
	c.mu.Unlock()
	sendAll(c, r.Send)
}

// Invoke calls a method with kind 0 by its ID. On cancellation via ctx,
// ERROR 499 is sent.
func Invoke(ctx context.Context, c *RPCConn, method uint64, args []any) (any, error) {
	e, err := openCall(ctx, c, method, KindCall, args)
	if err != nil {
		return nil, err
	}
	return resultOf(ctx, c, e)
}

// resultOf waits for the result of an own call; ctx ends cancels it (ERROR 499).
func resultOf(ctx context.Context, c *RPCConn, e *callEntry) (any, error) {
	for {
		c.mu.Lock()
		if e.final != nil {
			r := *e.final
			c.mu.Unlock()
			return r.value, r.err
		}
		if !CallActive(e.st) { // cancelled, e.g. after ITEM without output bit
			c.mu.Unlock()
			return nil, NewCallError(CodeBadRequest, "")
		}
		wait := e.changed
		c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			cancelEntry(c, e)
			c.mu.Lock()
			r := e.final // answer arrived at the same time
			c.mu.Unlock()
			if r != nil {
				return r.value, r.err
			}
			return nil, ctx.Err()
		}
	}
}

// RemoteManifest returns the manifest of the other side: from the cache or via $manifest,
// checked against the manifest-hash from the HELLO (SPEC 7).
func RemoteManifest(ctx context.Context, c *RPCConn) ([]Method, error) {
	hash := c.SC.RemoteHello.ManifestHash
	if ms, ok := CacheGet(c.cfg.Cache, c.Peer, hash); ok {
		return ms, nil
	}
	res, err := Invoke(ctx, c, MethodManifest, nil)
	if err != nil {
		return nil, err
	}
	ms, err := VerifyManifest(res, hash)
	if err != nil {
		CloseRPC(c) // wrong manifest: the other side misbehaves
		return nil, err
	}
	CachePut(c.cfg.Cache, c.Peer, hash, ms)
	return ms, nil
}

// InvokeName calls a method by its name (loading the manifest if needed).
func InvokeName(ctx context.Context, c *RPCConn, name string, args []any) (any, error) {
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return nil, err
	}
	m, ok := FindMethod(ms, name)
	if !ok {
		return nil, NewCallError(CodeNotFound, name)
	}
	if m.Kind != KindCall {
		return nil, NewCallError(CodeBadRequest, "method is not a simple call")
	}
	return Invoke(ctx, c, m.ID, args)
}

// Describe calls $describe of the other side.
func Describe(ctx context.Context, c *RPCConn) (any, error) {
	return Invoke(ctx, c, MethodDescribe, nil)
}

// remoteDescription is the description of one method of the other side, from $describe
// once per connection (the other service does not change while it is connected; after an
// error it asks again next time). nil without one.
func remoteDescription(ctx context.Context, c *RPCConn, name string) (any, error) {
	c.mu.Lock()
	all := c.described
	c.mu.Unlock()
	if all == nil {
		var err error
		if all, err = Describe(ctx, c); err != nil {
			return nil, err
		}
		c.mu.Lock()
		c.described = all
		c.mu.Unlock()
	}
	d, _ := schemaGet(all, name)
	return d, nil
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
			due := !c.pinging && (len(c.in) > 0 || len(c.out) > 0) && time.Since(c.lastRecv) >= c.cfg.PingAfter
			if due {
				c.pinging = true
			}
			c.mu.Unlock()
			if due {
				go func() {
					if ping(c) {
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

// ping calls $ping without a slot under MaxOutbound (64 quiet streams must not hold it up);
// any answer counts, also an ERROR. false: no answer in time.
func ping(c *RPCConn) bool {
	ctx, cancel := context.WithTimeout(context.Background(), c.cfg.PingTimeout)
	defer cancel()
	e, err := openCallWith(ctx, c, MethodPing, KindCall, nil, false)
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

// ValueSize estimates the encoded size of a value in bytes; for the byte budget
// (SPEC 6.5) the order of magnitude is enough.
func ValueSize(v any) int {
	switch x := v.(type) {
	case []byte:
		return len(x) + 3
	case string:
		return len(x) + 3
	case []any:
		n := 3
		for _, y := range x {
			n += ValueSize(y)
		}
		return n
	case map[any]any:
		n := 3
		for k, y := range x {
			n += ValueSize(k) + ValueSize(y)
		}
		return n
	case map[string]any:
		n := 3
		for k, y := range x {
			n += len(k) + 3 + ValueSize(y)
		}
		return n
	default:
		return 9
	}
}

// releaseBytes frees bytes of a call in the budget (c.mu is locked) and wakes
// the read loop.
func releaseBytes(c *RPCConn, e *callEntry, n int) {
	d := min(n, e.held)
	if d <= 0 {
		return
	}
	e.held -= d
	c.buffered -= d
	if c.buffered <= c.cfg.MaxBufferedBytes {
		c.bufFree.Signal()
	}
}

// BufferedBytes counts the bytes of ITEMs not picked up on the connection (SPEC 6.5).
func BufferedBytes(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buffered
}

// DefaultDrainGrace is the waiting time before a draining connection without open
// calls closes (SPEC 5.2).
const DefaultDrainGrace = 2 * time.Second

// OpenCalls counts open calls in both directions, NOTIFY handlers included.
func OpenCalls(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.in) + len(c.out) + c.notes
}

// Draining says whether the connection is being drained.
func Draining(c *RPCConn) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.drain
}

// OpenOutgoing: own calls on the connection that are still open (for the choice of a provider, 13.5).
func OpenOutgoing(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.out)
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

// DrainRPC drains a connection (SPEC 5.2): it stays open until no calls are
// open anymore and nothing came or went for grace; then it closes. The waiting time catches
// calls the counterpart still sends before it has switched over itself.
// grace <= 0: DefaultDrainGrace.
func DrainRPC(c *RPCConn, grace time.Duration) {
	if grace <= 0 {
		grace = DefaultDrainGrace
	}
	c.mu.Lock()
	if c.drain || Closed(c) {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()
	GoawayRPC(c, GoawayDuplicate, grace, 0)
}

// truncateUTF8 shortens s to at most max bytes, at a character boundary (SPEC 6.4).
func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	end := max
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}
