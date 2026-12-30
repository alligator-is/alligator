package alligator

// Relay (SPEC 12.3, PLANUNG 67 step 4b.3, R1–R9): a node with "relay": {"serve": true}
// connects two peers that cannot reach each other directly. The target holds
// node.relay.reserve open; the caller calls node.relay.connect; the target takes the wish
// with node.relay.accept. The relay passes the bstr items of both duplex calls on
// unchanged; inside runs a complete Alligator connection, encrypted end to end.
//
// The byte stream over items (R7): chunks of at most 16 KiB, an empty bstr ends one
// direction (like FIN in TCP).

import (
	"context"
	"errors"
	"io"
	"iter"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

// RelayIDs are the default IDs (SPEC 7.1; 61 and 62 are for node.nat.punch and node.nat.sync).
var RelayIDs = struct{ Reserve, Connect, Accept uint64 }{63, 64, 65}

const (
	// RelayMaxReservations and RelayMaxConnections are the limits of a relay (SPEC 9.2).
	RelayMaxReservations = 128
	// RelayMaxConnections: at most this many relayed connections at once, without those of guests (SPEC 9.2).
	RelayMaxConnections = 256
	// RelayWishes that wait for the holder of a reservation; above it the caller gets ERROR 429 (RL5).
	RelayWishes = 16
	// RelayTake: a holder that takes no wish for this long loses its reservation (RL5).
	RelayTake = 10 * time.Second
	// RelayAccepts: at most this many relayed connections a node takes from one relay at once (RL2, RL4).
	RelayAccepts = 56
	// RelayAcceptRate: at most this many wishes a node takes from one relay per second; the others wait (RL2).
	RelayAcceptRate = 10
	// RelayRate: bytes per second and direction of a relayed connection (R6).
	RelayRate = 1_000_000
	// RelayReservation: a reservation ends after this long and is renewed (R3).
	RelayReservation = time.Hour
	// RelayAcceptTimeout: the target must accept within this time (R4).
	RelayAcceptTimeout = 10 * time.Second
	// RelayChunk is the largest item of the byte stream (R7).
	RelayChunk = 16 * 1024
)

type relayWish struct {
	id   uint64
	from PeerID
}

// relayHandover: the accepting side hands its input and output over and waits for the end.
type relayHandover struct {
	in   iter.Seq2[any, error]
	out  func(any) error
	done chan error
}

type relayPending struct {
	target PeerID
	ch     chan relayHandover
}

type relayReservation struct {
	gen      uint64
	ch       chan relayWish
	replaced chan struct{} // closed by a newer one
}

const (
	relayNoReservation = "no reservation"
	relayNotAccepted   = "not accepted"
)

type relayState struct {
	guests       *guestBook // limits of the guests (RF3, RF4)
	peers        *guestBook // and of the peers with the right (RL3)
	mu           sync.Mutex
	reservations map[PeerID]relayReservation
	pending      map[uint64]relayPending
	next         uint64
	take         time.Duration // RelayTake; tests set less
}

func relayErr(code uint64, m string) error { return NewCallError(code, m) }

func (st *relayState) reserve(ctx context.Context, r Request, out func(any) error) (any, error) {
	if len(r.Args) != 0 {
		return nil, relayErr(CodeBadRequest, "no arguments")
	}
	ch := make(chan relayWish, RelayWishes)
	st.mu.Lock()
	old, had := st.reservations[r.Peer]
	if !had && len(st.reservations) >= RelayMaxReservations {
		st.mu.Unlock()
		return nil, relayErr(CodeTooMany, "reservations")
	}
	st.next++
	gen := st.next
	replaced := make(chan struct{})
	st.reservations[r.Peer] = relayReservation{gen, ch, replaced}
	if had {
		close(old.replaced) // a new reservation replaces the old one, which ends with DONE
	}
	st.mu.Unlock()
	defer func() {
		st.mu.Lock()
		if cur, ok := st.reservations[r.Peer]; ok && cur.gen == gen {
			delete(st.reservations, r.Peer)
		}
		st.mu.Unlock()
	}()
	end := time.NewTimer(RelayReservation)
	defer end.Stop()
	// neither the end of the reservation nor its time waits for a holder that takes nothing (RL5)
	var sent chan error
	var late <-chan time.Time
	give := func(id uint64, from PeerID) {
		s := make(chan error, 1)
		sent, late = s, time.After(st.take)
		go func() { s <- out([]any{id, []byte(from)}) }()
	}
	// the first item confirms the reservation (PLANUNG U2); conn-id 0 is never a wish
	give(0, r.Peer)
	for {
		wishes := ch
		if sent != nil {
			wishes = nil // one after the other
		}
		select {
		case w := <-wishes:
			give(w.id, w.from)
		case err := <-sent:
			if err != nil {
				return nil, err
			}
			sent, late = nil, nil
		case <-late:
			return nil, relayErr(CodeTimeout, "wishes not taken")
		case <-replaced:
			return nil, nil
		case <-end.C:
			return nil, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// errGuestLimit ends the connection of a guest (RF3): too many bytes or too much time.
var errGuestLimit = NewCallError(CodeTooMany, "guest limit")

// relayPump passes the items of one direction on, at most RelayRate bytes per second (R6);
// budget (may be nil): the bytes a guest has left. Whoever sends nothing saves up one second at most (RL6).
// It ranges over the input itself (no iter.Pull2): a stop() from the handler would wait for
// a pump still blocked in reading, so the relayed connection would end only at the
// peer's hard close; this way the handler returns, its context ends and the pump with it.
func relayPump(in iter.Seq2[any, error], out func(any) error, budget *atomic.Int64) error {
	last, credit := time.Now(), float64(RelayRate)
	for v, err := range in {
		if err != nil {
			return relayErr(CodeUnreachable, "relayed connection")
		}
		b, isBytes := v.([]byte)
		if !isBytes {
			return relayErr(CodeBadRequest, "items must be bstr")
		}
		if budget != nil && budget.Add(-int64(len(b))) < 0 {
			return errGuestLimit
		}
		now := time.Now()
		credit = min(RelayRate, credit+now.Sub(last).Seconds()*RelayRate) - float64(len(b))
		last = now
		if credit < 0 { // back pressure by reading slower
			time.Sleep(time.Duration(-credit / RelayRate * float64(time.Second)))
		}
		if err := out(b); err != nil {
			return relayErr(CodeUnreachable, "relayed connection")
		}
	}
	return nil
}

func (st *relayState) connect(ctx context.Context, r Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
	if len(r.Args) != 1 {
		return nil, relayErr(CodeBadRequest, "one peer ID")
	}
	t, ok := r.Args[0].([]byte)
	if !ok {
		return nil, relayErr(CodeBadRequest, "one peer ID")
	}
	target, err := ParsePeerID(t)
	if err != nil {
		return nil, relayErr(CodeBadRequest, "one peer ID")
	}
	if target == r.Peer {
		return nil, relayErr(CodeBadRequest, "not to oneself")
	}
	// guests have their own places, so they never take one from a peer with the right (RF4);
	// every attempt counts, so that asking who has a reservation is slow (RF8)
	book, source, tooMany := st.peers, string(r.Peer), relayErr(CodeTooMany, "relayed connections")
	if r.guest != "" {
		book, source, tooMany = st.guests, r.guest, relayErr(CodeTooMany, "guests")
	}
	if !book.attempt(source, time.Now()) {
		return nil, tooMany
	}
	if r.guest != "" {
		// the admission deadline of a guest rests while its connection runs (8.10)
		restAdmission(r.Conn, RelayAcceptTimeout+st.guests.limits.Time)
		defer restDone(r.Conn)
	}
	ch := make(chan relayHandover, 1)
	st.mu.Lock()
	_, has := st.reservations[target]
	st.mu.Unlock()
	if !has {
		return nil, relayErr(CodeUnreachable, relayNoReservation)
	}
	leave := book.enterSoon(ctx, source, target)
	if leave == nil {
		return nil, tooMany
	}
	st.mu.Lock()
	res, has := st.reservations[target] // meanwhile another one, or none
	if !has {
		st.mu.Unlock()
		leave()
		return nil, relayErr(CodeUnreachable, relayNoReservation)
	}
	st.next++
	id := st.next
	select {
	case res.ch <- relayWish{id, r.Peer}:
	default:
		st.mu.Unlock()
		leave()
		return nil, tooMany
	}
	st.pending[id] = relayPending{target, ch}
	st.mu.Unlock()
	defer func() {
		leave()
		st.mu.Lock()
		delete(st.pending, id)
		st.mu.Unlock()
	}()
	var h relayHandover
	select {
	case h = <-ch:
	case <-time.After(RelayAcceptTimeout):
		return nil, relayErr(CodeUnreachable, relayNotAccepted)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	// the end of one side ends both (R6)
	first := make(chan error, 2)
	var budget *atomic.Int64
	var until <-chan time.Time
	if r.guest != "" {
		budget = new(atomic.Int64)
		budget.Store(int64(st.guests.limits.Bytes))
		t := time.NewTimer(st.guests.limits.Time)
		defer t.Stop()
		until = t.C
	}
	go func() { first <- relayPump(in, h.out, budget) }()
	go func() { first <- relayPump(h.in, out, budget) }()
	var res2 error
	select {
	case res2 = <-first:
	case <-until:
		res2 = errGuestLimit
	case <-ctx.Done():
		res2 = relayErr(CodeUnreachable, "relayed connection")
	}
	h.done <- res2
	return nil, res2
}

func (st *relayState) accept(ctx context.Context, r Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
	if len(r.Args) != 1 {
		return nil, relayErr(CodeBadRequest, "one conn-id")
	}
	id, ok := r.Args[0].(uint64)
	if !ok {
		return nil, relayErr(CodeBadRequest, "one conn-id")
	}
	st.mu.Lock()
	p, found := st.pending[id]
	if found && p.target == r.Peer {
		delete(st.pending, id)
	} else {
		found = false
	}
	st.mu.Unlock()
	if !found { // R5: not the own reservation, already taken or unknown
		return nil, relayErr(CodeNotFound, "conn-id")
	}
	done := make(chan error, 1)
	p.ch <- relayHandover{in, out, done}
	select {
	case err := <-done:
		return nil, err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

var relayDescribe = map[string]map[string]any{
	"node.relay.reserve": {"desc": "holds a reservation: every connection wish comes as an item [conn-id, from]; ends after 1 h (12.3)",
		"args": map[string]any{"t": "tuple", "elems": []any{}},
		"item": map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "uint"}, map[string]any{"t": "peer-id"}}}, "result": map[string]any{"t": "null"}},
	"node.relay.connect": {"desc": "connects to a peer with a reservation; items are the bytes of the inner connection (12.3)",
		"args":  map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "peer-id"}}},
		"input": map[string]any{"t": "bytes", "max": uint64(RelayChunk)}, "item": map[string]any{"t": "bytes"}, "result": map[string]any{"t": "null"}},
	"node.relay.accept": {"desc": "takes a connection wish of the own reservation (12.3)",
		"args":  map[string]any{"t": "tuple", "elems": []any{map[string]any{"t": "uint"}}},
		"input": map[string]any{"t": "bytes", "max": uint64(RelayChunk)}, "item": map[string]any{"t": "bytes"}, "result": map[string]any{"t": "null"}},
}

// RelayMethods: node.relay.reserve, node.relay.connect and node.relay.accept (R1) for a node
// with "relay": {"serve": true}.
func RelayMethods() []ServiceMethod {
	return RelayMethodsWith(RelayOptions{})
}

// RelayOptions are settings of RelayMethodsWith: with Guests peers without a right may connect
// too (RF1). Limits of zero are those of DefaultGuestLimits; others only for tests.
type RelayOptions struct {
	Guests bool
	Limits GuestLimits
	// book and peers: the counters of the guests and of the peers with the right, for a node that removes from
	// them what is over (13.3)
	book, peers *guestBook
}

// RelayMethodsWith is RelayMethods with settings.
func RelayMethodsWith(o RelayOptions) []ServiceMethod {
	if o.Limits == (GuestLimits{}) {
		o.Limits = DefaultGuestLimits
	}
	if o.book == nil {
		o.book = newGuestBook(o.Limits)
	}
	if o.peers == nil {
		o.peers = newGuestBook(relayPeerLimits)
	}
	return relayMethodsOf(newRelayState(o), o.Guests)
}

func newRelayState(o RelayOptions) *relayState {
	return &relayState{guests: o.book, peers: o.peers, reservations: map[PeerID]relayReservation{}, pending: map[uint64]relayPending{}, take: RelayTake}
}

func relayMethodsOf(st *relayState, guests bool) []ServiceMethod {
	return []ServiceMethod{
		{Name: "node.relay.reserve", ID: RelayIDs.Reserve, Kind: KindOutput, Describe: relayDescribe["node.relay.reserve"], Quiet: true,
			Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
				return st.reserve(ctx, r, out)
			}},
		{Name: "node.relay.connect", ID: RelayIDs.Connect, Kind: KindDuplex, Describe: relayDescribe["node.relay.connect"], Stream: st.connect, Guests: guests},
		{Name: "node.relay.accept", ID: RelayIDs.Accept, Kind: KindDuplex, Describe: relayDescribe["node.relay.accept"], Stream: st.accept},
	}
}

// relayAddr is the address of a relayed connection: it has no IP (R8). relay: the relay an accepted one
// came over (RL2), else empty.
type relayAddr struct{ relay PeerID }

func (relayAddr) Network() string { return "relay" }
func (relayAddr) String() string  { return "relay" }

// relayConn is a byte stream over the items of an own duplex call (R7).
type relayConn struct {
	s    *Stream
	recv chan []byte
	rest []byte
	mu   sync.Mutex
	rdl  time.Time
	wdl  time.Time
	sent bool // own end sent (empty item)
	got  bool // end of the other side received
	// setup: of a connection being set up, whose reason relayConnectThen waits for (RF6) as long
	// as nothing was heard from the other side; it ends the call then
	setup bool
	heard bool
	// from: the relay an accepted connection came over
	from   PeerID
	closed chan struct{}
	once   sync.Once
	// onEnd runs once the connection is closed and nothing comes in anymore
	onEnd    func()
	recvDone chan struct{}
}

func newRelayConn(s *Stream) *relayConn {
	c := &relayConn{s: s, recv: make(chan []byte, 8), closed: make(chan struct{}), recvDone: make(chan struct{})}
	go func() {
		defer close(c.recvDone)
		defer close(c.recv)
		for {
			v, err := StreamRecv(context.Background(), s)
			if err == nil {
				c.mu.Lock()
				c.heard = true
				c.mu.Unlock()
			}
			b, ok := v.([]byte)
			if err != nil || !ok || len(b) == 0 {
				if err == nil && ok {
					c.mu.Lock()
					c.got = true
					c.mu.Unlock()
					c.finish()
				}
				return
			}
			select {
			case c.recv <- b:
			case <-c.closed:
				return
			}
		}
	}()
	return c
}

// finish closes the own input with DONE once both directions are at an end (R7).
func (c *relayConn) finish() {
	c.mu.Lock()
	both := c.sent && c.got
	c.mu.Unlock()
	if both {
		StreamCloseSend(c.s)
	}
}

func deadlineCh(t time.Time) (<-chan time.Time, func()) {
	if t.IsZero() {
		return nil, func() {}
	}
	timer := time.NewTimer(time.Until(t))
	return timer.C, func() { timer.Stop() }
}

func (c *relayConn) Read(p []byte) (int, error) {
	if len(c.rest) == 0 {
		c.mu.Lock()
		dl := c.rdl
		c.mu.Unlock()
		ch, stop := deadlineCh(dl)
		defer stop()
		select {
		case b, ok := <-c.recv:
			if !ok {
				return 0, io.EOF
			}
			c.rest = b
		case <-ch:
			return 0, os.ErrDeadlineExceeded
		case <-c.closed:
			return 0, net.ErrClosed
		}
	}
	n := copy(p, c.rest)
	c.rest = c.rest[n:]
	return n, nil
}

func (c *relayConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	dl := c.wdl
	c.mu.Unlock()
	ctx := context.Background()
	if !dl.IsZero() {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, dl)
		defer cancel()
	}
	n := 0
	for n < len(p) {
		end := min(n+RelayChunk, len(p))
		if err := StreamSend(ctx, c.s, append([]byte(nil), p[n:end]...)); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return n, os.ErrDeadlineExceeded
			}
			return n, err
		}
		n = end
	}
	return n, nil
}

// CloseWrite sends the own end (empty item) and keeps reading (R7, half-close).
func (c *relayConn) CloseWrite() error {
	c.mu.Lock()
	if c.sent {
		c.mu.Unlock()
		return nil
	}
	c.sent = true
	c.mu.Unlock()
	err := StreamSend(context.Background(), c.s, []byte{})
	c.finish()
	return err
}

// closeAfterSending ends the own direction and waits, at most max, until the other side has
// ended too; then it closes. Close alone is a hard end (CANCEL): the relay drops what it has
// not passed on yet, while TCP still delivers what was written before.
func (c *relayConn) closeAfterSending(max time.Duration) {
	timer := time.AfterFunc(max, func() { c.Close() })
	defer timer.Stop()
	if c.CloseWrite() == nil {
		<-c.recvDone
	}
	c.Close()
}

func (c *relayConn) Close() error {
	c.once.Do(func() {
		close(c.closed)
		c.mu.Lock()
		keep := c.sent && c.got || c.setup && !c.heard
		c.mu.Unlock()
		if !keep {
			StreamCancel(c.s) // hard end: the relay ends the other side too
		}
		if c.onEnd != nil {
			go func() {
				<-c.recvDone
				c.onEnd()
			}()
		}
	})
	return nil
}

func (c *relayConn) LocalAddr() net.Addr  { return relayAddr{} }
func (c *relayConn) RemoteAddr() net.Addr { return relayAddr{c.from} }
func (c *relayConn) SetDeadline(t time.Time) error {
	c.SetReadDeadline(t)
	return c.SetWriteDeadline(t)
}
func (c *relayConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.rdl = t
	c.mu.Unlock()
	return nil
}
func (c *relayConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.wdl = t
	c.mu.Unlock()
	return nil
}

// RelayConnect connects through a relay to cfg.Remote (which must hold a reservation there)
// and returns the inner connection after the handshake with HELLOs (R8). Every attempt
// (pq: fetching the static key) is a new relayed connection.
func RelayConnect(ctx context.Context, relay *RPCConn, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return relayConnect(ctx, relay, cfg, local, false)
}

// RelayConnectOwned is RelayConnect over an own connection to the relay, which is closed
// with the inner connection or on failure (PLANUNG U7).
func RelayConnectOwned(ctx context.Context, relay *RPCConn, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return relayConnect(ctx, relay, cfg, local, true)
}

func relayConnect(ctx context.Context, relay *RPCConn, cfg HandshakeConfig, local Hello, owned bool) (*SecureConn, error) {
	var after func()
	if owned {
		after = func() { CloseRPC(relay) }
	}
	return relayConnectThen(ctx, relay, cfg, local, after)
}

// relayConnectThen is RelayConnect; after (may be nil) runs once when the attempt failed or
// its inner connection has ended.
func relayConnectThen(ctx context.Context, relay *RPCConn, cfg HandshakeConfig, local Hello, after func()) (*SecureConn, error) {
	var mu sync.Mutex
	active, finished, fired := 0, false, false
	fire := func() bool { // c.mu is locked
		if after == nil || fired {
			return false
		}
		fired = true
		return true
	}
	release := func() {
		mu.Lock()
		active--
		run := finished && active == 0 && fire()
		mu.Unlock()
		if run {
			after()
		}
	}
	var last *Stream // of the last attempt; nil while it does not run
	sc, err := dialHelloWith(ctx, func(ctx context.Context) (net.Conn, error) {
		last = nil
		// a relay in closed mode may stay silent until its admission deadline (8.10)
		octx, cancel := context.WithTimeout(ctx, HandshakeTimeout)
		defer cancel()
		s, err := openRelayed(octx, relay, cfg.Remote)
		if err != nil {
			return nil, err
		}
		last = s
		c := newRelayConn(s)
		mu.Lock()
		active++
		mu.Unlock()
		c.onEnd = release
		c.mu.Lock()
		c.setup = true
		c.mu.Unlock()
		return c, nil
	}, cfg, local)
	if err != nil {
		// if the relay did not connect, the error says why (RF6), perhaps a moment later
		at := err
		if last != nil {
			at = lateError(ctx, last)
		}
		if why := relayRefusal(relay, at); why != nil {
			err = why
		}
	}
	mu.Lock()
	finished = true
	run := (err != nil || active == 0) && fire()
	mu.Unlock()
	if run {
		after()
	}
	return sc, err
}

// relayListener hands the accepted wishes of a reservation over as connections.
type relayListener struct {
	conns  chan net.Conn
	done   chan struct{}
	once   sync.Once
	cancel context.CancelFunc
	mu     sync.Mutex
	err    error
}

// openReservation calls node.relay.reserve, quiet from the start like a hold (VM10): nothing goes
// over an idle connection to the relay.
func openReservation(ctx context.Context, relay *RPCConn) (*Stream, error) {
	ms, err := RemoteManifest(ctx, relay)
	if err != nil {
		return nil, err
	}
	m, ok := FindMethod(ms, "node.relay.reserve")
	if !ok {
		return nil, NewCallError(CodeNotFound, "node.relay.reserve")
	}
	e, err := openCallWith(ctx, relay, m.ID, KindOutput, nil, true, true)
	if err != nil {
		return nil, err
	}
	return &Stream{c: relay, e: e}, nil
}

// RelayListen holds a reservation at a relay; the returned listener yields every accepted
// wish as a connection without IP (R8), e.g. for ServeListener (limits, admission,
// rights). onReserved (may be nil) runs once the relay confirms the reservation (U2).
// Accept fails once the reservation ends (after 1 h, replacement or error); the node
// renews it (U4).
func RelayListen(ctx context.Context, relay *RPCConn, onReserved func()) (net.Listener, error) {
	ctx, cancel := context.WithCancel(ctx)
	r, err := openReservation(ctx, relay)
	if err != nil {
		cancel()
		return nil, err
	}
	l := &relayListener{conns: make(chan net.Conn, 8), done: make(chan struct{}), cancel: cancel}
	go func() {
		defer l.Close()
		var second time.Time
		n := 0
		for {
			v, err := StreamRecv(ctx, r)
			if err != nil {
				if errors.Is(err, io.EOF) {
					_, err = StreamResult(ctx, r)
				}
				if err == nil {
					err = net.ErrClosed
				}
				l.mu.Lock()
				l.err = err
				l.mu.Unlock()
				return
			}
			w, ok := v.([]any)
			if !ok || len(w) < 1 {
				continue
			}
			if id, isUint := w[0].(uint64); isUint && id == 0 {
				if onReserved != nil {
					onReserved()
				}
				continue
			}
			// a relay that lies gets no more calls and connections than one that does not (RL4)
			if relay.accepting.Add(1) > RelayAccepts {
				relay.accepting.Add(-1)
				continue
			}
			// above the rate the wishes wait, first here and then at the relay (RL2)
			if time.Since(second) >= time.Second {
				second, n = time.Now(), 0
			}
			if n++; n > RelayAcceptRate {
				select {
				case <-time.After(time.Until(second.Add(time.Second))):
				case <-ctx.Done():
				}
				second, n = time.Now(), 1
			}
			go func(id any) {
				defer relay.accepting.Add(-1)
				s, err := OpenStreamName(ctx, relay, "node.relay.accept", []any{id})
				if err != nil {
					return
				}
				c := newRelayConn(s)
				c.from = relay.SC.RemotePeerID
				select {
				case l.conns <- c:
					_, _ = StreamResult(context.Background(), s) // the end of the connection
				case <-l.done:
					StreamCancel(s)
				}
			}(w[0])
		}
	}()
	return l, nil
}

func (l *relayListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *relayListener) Close() error {
	l.once.Do(func() {
		close(l.done)
		l.cancel()
	})
	return nil
}

func (l *relayListener) Addr() net.Addr { return relayAddr{} }
