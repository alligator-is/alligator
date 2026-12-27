package alligator

// Connection manager of a running node (SPEC 12.1, PLANUNG VM1–VM3, VM6, VM16, VM21; step
// 4f.2): all connections of the node go into one pool (5.2, a direct one before one over a
// relay); NodeConnect returns the preferred connection to a peer or dials it once, also when
// several ask at the same time; NodeCall calls over it and repeats after 421. Over a
// relay it reuses an open connection to the relay (VM6c). Without an open connection it
// collects addresses from all sources and dials them in the race with supply (4f.3,
// discover.go). After a failed setup it waits per peer, 1 s doubled up to 5 min ±20 %, and
// answers with a *BackoffError without network traffic until then, unless there are new
// hints (4f.4, VM8). Kept peers (4f.5, VM9, VM10; connmgr_keep.go) are set up at once, held
// with node.conn.hold and set up again after a loss: after 1 s ±20 %, at once when the other
// node ends, after a failure when the waiting time is over. Over a relay the initiator starts hole
// punching by itself (4f.6, VM7; connmgr_punch.go); after a failure it waits 30 min, doubled
// up to 24 h (punch_wait.go). A network change ends every waiting time and sets kept peers up
// anew (4f.7, VM14; connmgr_net.go).
//
// Same in TS (connmgr.ts) and Rust (connmgr.rs).

import (
	"context"
	"errors"
	"maps"
	"math/rand/v2"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

// States of a peer as OnPeer reports them (PLANUNG, states of the connection manager).
const (
	PeerIdle = "idle"
	// PeerConnecting: no usable connection yet, a dial to the peer is running.
	PeerConnecting = "connecting"
	// PeerDirect: the preferred connection to the peer is direct.
	PeerDirect = "direct"
	// PeerRelayed: the preferred connection to the peer goes over a relay (12.3).
	PeerRelayed = "relayed"
	// PeerPunching: the preferred connection goes over a relay and this node is trying a
	// direct one by hole punching (12.4, PLANUNG VM7).
	PeerPunching = "punching"
	// PeerBackoff: no usable connection; a dial to the peer failed, and the next one waits
	// until its waiting time is over (12.1).
	PeerBackoff = "backoff"
	// PeerClosing: no usable connection left; the remaining ones are still closing.
	PeerClosing = "closing"
)

const (
	// ConnectTimeout is the default deadline for setting up a connection (VM3, VM-F9).
	ConnectTimeout = 15 * time.Second
	// CloseNodeWait: how long closing the node waits for open calls; limits.closeWaitS sets another
	// time for those of the application (PLANUNG KP3).
	CloseNodeWait = 2 * time.Second
)

// ErrNoAddress: no open connection to the peer and no source knows an address
// (unreachable).
var ErrNoAddress = errors.New("alligator: no address known for the peer")

// ConnectOptions for NodeConnect and NodeCall.
type ConnectOptions struct {
	// Addrs are hints of the application (e.g. from a ticket), dialed first.
	Addrs [][]byte
	// Timeout for the whole setup; 0 = ConnectTimeout.
	Timeout time.Duration
}

type outerConn struct {
	inner int
	own   bool
}

// dialHow is how the manager dials: search asks all sources (VM4), off with "connect": false
// (VM19); slot: each attempt takes a place among limits.dials (VM17). Dialing a relay has
// neither: an attempt over it already holds a place, and so do others that wait for the relay.
type dialHow struct {
	search, slot bool
	// more: hints of callers that join the running dial
	more <-chan [][]byte
	// waive is closed once an attempt over this peer, a relay, waits for the running dial: it needs no
	// places any more
	waive <-chan struct{}
}

// managerDial dials the hints and, with how.search, the addresses of all sources (VM4), and
// adds the connection (with managerAdd).
type managerDial func(ctx context.Context, peer PeerID, hints [][]byte, how dialHow) (*RPCConn, error)

// manager holds the pool of a node and what it dials.
type manager struct {
	pool   *Pool
	dial   managerDial
	onPeer func(peer PeerID, state string)

	mu     sync.Mutex
	states map[PeerID]string
	outer  map[*RPCConn]*outerConn

	// waiting time per peer after a failed setup (VM8); locked after mu and the pool's
	bmu     sync.Mutex
	backoff map[PeerID]*backoffEntry
	// until when TCP begins with a peer, because QUIC did not get through (QU4k); under bmu
	tcpFirst map[PeerID]time.Time
	// clock and random of the waiting times (VM20); time.Now compares by its monotonic
	// reading (CI13)
	now    func() time.Time
	random func() float64
	// seqOf: seq of the peer's record in the address book, if any (a newer one lifts the
	// waiting time)
	seqOf func(PeerID) (uint64, bool)
	// search addresses (VM4); off with "connect": false: only the application's hints (VM19)
	search bool

	// kept peers (VM9) in the order of connect.keep; locked before the pool's, bmu and the
	// connections' locks
	kmu       sync.Mutex
	keep      map[PeerID]*kept
	keepOrder []*kept
	// tickets: addresses from the tickets in node.json, connect.keep (VM9) and peers (11.4); set
	// before use
	tickets map[PeerID][][]byte

	// punch: hole punching over a relayed connection (HolePunch); nil without
	// "nat": {"punch": true} and "connect": {"punch": true} (VM7)
	punch func(ctx context.Context, relayed *RPCConn) (*RPCConn, error)
	// noToken: see managerOptions
	noToken func(PeerID) string
	// pmu locks the rest, after all other locks: waiting times of hole punching per peer
	// after failures, the running ones and the timers of kept peers for the next one
	pmu         sync.Mutex
	punchWaits  map[PeerID]PunchWait
	netChanged  time.Time // of the last network change (NW3)
	punching    map[PeerID]context.CancelFunc
	punchTimers map[PeerID]*time.Timer
	punchClosed bool

	// ending: the node ends (managerDrain); kept peers are not set up again
	ending atomic.Bool
}

// backoffEntry is the waiting time of a peer (VM8): failures in a row, until when, what was
// known then, and what a relay said at the last attempt (RF17).
type backoffEntry struct {
	failures int
	until    time.Time
	hints    map[string]bool
	seq      uint64
	hasSeq   bool
	reason   error
	timer    *time.Timer
}

// managerOptions are the optional parts of a manager; nil = none, time.Now, rand.Float64.
type managerOptions struct {
	onPeer func(PeerID, string)
	now    func() time.Time
	random func() float64
	seqOf  func(PeerID) (uint64, bool)
	// noSearch: "connect": false, only the application's hints (VM19)
	noSearch bool
	// punch: hole punching by itself over a relay (VM7); nil = off
	punch func(ctx context.Context, relayed *RPCConn) (*RPCConn, error)
	// noToken: why a peer may not let this node in, no token for it or one that has ended (PLANUNG
	// SA3); empty = not the reason. nil = unknown
	noToken func(PeerID) string
}

func newManager(self PeerID, dial managerDial, o managerOptions) *manager {
	noDial := func(context.Context, PeerID) (*RPCConn, error) { return nil, ErrNoAddress }
	m := &manager{pool: NewPool(self, noDial, 0), dial: dial, onPeer: o.onPeer, states: map[PeerID]string{}, outer: map[*RPCConn]*outerConn{},
		backoff: map[PeerID]*backoffEntry{}, tcpFirst: map[PeerID]time.Time{}, now: o.now, random: o.random, seqOf: o.seqOf, search: !o.noSearch, keep: map[PeerID]*kept{}, tickets: map[PeerID][][]byte{},
		punch: o.punch, noToken: o.noToken, punchWaits: map[PeerID]PunchWait{}, punching: map[PeerID]context.CancelFunc{}, punchTimers: map[PeerID]*time.Timer{}}
	if m.now == nil {
		m.now = time.Now
	}
	if m.random == nil {
		m.random = rand.Float64
	}
	if m.seqOf == nil {
		m.seqOf = func(PeerID) (uint64, bool) { return 0, false }
	}
	return m
}

// waitingFor: the running waiting time of a peer, if any.
func waitingFor(m *manager, peer PeerID) *backoffEntry {
	m.bmu.Lock()
	defer m.bmu.Unlock()
	if b := m.backoff[peer]; b != nil && m.now().Before(b.until) {
		return b
	}
	return nil
}

// failed: after a failed setup wait twice as long as last time (VM8); reason: what a relay
// said, or nil (RF17).
func failed(m *manager, peer PeerID, hints [][]byte, reason error) {
	seq, hasSeq := m.seqOf(peer)
	m.bmu.Lock()
	defer m.bmu.Unlock()
	old := m.backoff[peer]
	b := &backoffEntry{failures: 1, hints: map[string]bool{}, seq: seq, hasSeq: hasSeq, reason: reason}
	if old != nil {
		old.timer.Stop()
		b.failures = old.failures + 1
		for h := range old.hints {
			b.hints[h] = true
		}
	}
	for _, h := range hints {
		b.hints[string(h)] = true
	}
	delay := BackoffDelay(b.failures, m.random)
	b.until = m.now().Add(delay)
	// report idle once the waiting time is over; a kept peer then sets up again (VM9). A timer
	// that comes before it by the clock (set back, an injected clock; CI13) waits for the rest.
	var fire func()
	fire = func() {
		m.bmu.Lock()
		if left := b.until.Sub(m.now()); left > 0 && m.backoff[peer] == b {
			b.timer = time.AfterFunc(left+time.Millisecond, fire)
			m.bmu.Unlock()
			return
		}
		m.bmu.Unlock()
		report(m, peer)
	}
	b.timer = time.AfterFunc(delay+time.Millisecond, fire)
	m.backoff[peer] = b
}

// succeeded: a connection to the peer came about, the next failure waits 1 s again (VM8).
func succeeded(m *manager, peer PeerID) {
	m.bmu.Lock()
	defer m.bmu.Unlock()
	if b := m.backoff[peer]; b != nil {
		b.timer.Stop()
		delete(m.backoff, peer)
	}
}

// managerTCPFirst: should TCP begin with this peer, because QUIC did not get through lately (QU4k)?
func managerTCPFirst(m *manager, peer PeerID) bool {
	m.bmu.Lock()
	defer m.bmu.Unlock()
	return m.now().Before(m.tcpFirst[peer])
}

// managerQUICBlocked: TCP has won although QUIC had begun before; for TCPFirstFor it is the other way
// round.
func managerQUICBlocked(m *manager, peer PeerID) {
	m.bmu.Lock()
	defer m.bmu.Unlock()
	m.tcpFirst[peer] = m.now().Add(TCPFirstFor)
}

// sweepTCPFirst forgets what no longer counts (13.3).
func sweepTCPFirst(m *manager) {
	m.bmu.Lock()
	defer m.bmu.Unlock()
	now := m.now()
	maps.DeleteFunc(m.tcpFirst, func(_ PeerID, until time.Time) bool { return !now.Before(until) })
}

// attempts: what the node keeps about failed setups with a peer (VM8) and failed hole punchings
// (VM7), each in a row, and until when TCP begins because QUIC did not get through (QU4k).
type attempts struct {
	dial, punch int
	addrs       [][]byte
	tcpUntil    time.Time // zero without
}

// managerAttempts: failed attempts with a peer and the addresses tried, for access (13.4);
// false without any.
func managerAttempts(m *manager, peer PeerID) (attempts, bool) {
	var a attempts
	m.bmu.Lock()
	b := m.backoff[peer]
	if b != nil {
		a.dial = b.failures
		for _, h := range slices.Sorted(maps.Keys(b.hints)) {
			a.addrs = append(a.addrs, []byte(h))
		}
	}
	if until := m.tcpFirst[peer]; m.now().Before(until) {
		a.tcpUntil = until
	}
	m.bmu.Unlock()
	m.pmu.Lock()
	w, waits := m.punchWaits[peer]
	a.punch = w.Failures
	m.pmu.Unlock()
	return a, b != nil || waits || !a.tcpUntil.IsZero()
}

// managerForget forgets the failed attempts with a peer (deletion, 13.4); false without any.
// The next one waits as after a first failure; a kept peer is set up again at once.
func managerForget(m *manager, peer PeerID) bool {
	if _, ok := managerAttempts(m, peer); !ok {
		return false
	}
	succeeded(m, peer)
	m.bmu.Lock()
	delete(m.tcpFirst, peer)
	m.bmu.Unlock()
	m.pmu.Lock()
	PunchSucceeded(m.punchWaits, peer)
	m.pmu.Unlock()
	report(m, peer)
	return true
}

// newHints: new hints lift a running waiting time, an address not known before or a newer
// record (VM8).
func newHints(m *manager, peer PeerID, b *backoffEntry, hints [][]byte) bool {
	for _, h := range hints {
		if !b.hints[string(h)] {
			return true
		}
	}
	seq, ok := m.seqOf(peer)
	return ok && (!b.hasSeq || seq > b.seq)
}

// peerState: the state of a peer from the pool.
func peerState(m *manager, peer PeerID) string {
	p := m.pool
	p.mu.Lock()
	defer p.mu.Unlock()
	if best := preferred(p, p.conns[string(peer)]); best != nil {
		if !RelayedConn(best) {
			return PeerDirect
		}
		m.pmu.Lock()
		_, punching := m.punching[peer]
		m.pmu.Unlock()
		if punching {
			return PeerPunching
		}
		return PeerRelayed
	}
	if _, ok := p.dialing[string(peer)]; ok {
		return PeerConnecting
	}
	for _, c := range p.conns[string(peer)] {
		if !Closed(c) {
			return PeerClosing
		}
	}
	if waitingFor(m, peer) != nil {
		return PeerBackoff
	}
	return PeerIdle
}

// report tells OnPeer a changed state; one at a time. A kept peer looks whether it must act.
func report(m *manager, peer PeerID) {
	m.kmu.Lock()
	k := m.keep[peer]
	m.kmu.Unlock()
	if k != nil {
		go keepTick(m, k)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	s := peerState(m, peer)
	last, ok := m.states[peer]
	if !ok {
		last = PeerIdle
	}
	if last == s {
		return
	}
	if s == PeerIdle {
		delete(m.states, peer)
	} else {
		m.states[peer] = s
	}
	if m.onPeer != nil {
		m.onPeer(peer, s)
	}
}

// managerAdd adds a connection of the node (incoming, own, over a relay; VM1).
func managerAdd(m *manager, c *RPCConn) {
	if ProbeConn(c) {
		PoolAdd(m.pool, c) // only so that it closes with the node
		return
	}
	peer := c.Peer
	c.mu.Lock()
	c.onGoingAway = func() { go report(m, peer) } // may come while the pool is locked
	c.mu.Unlock()
	succeeded(m, peer)
	PoolAdd(m.pool, c)
	report(m, peer)
	go func() {
		if !c.SC.Initiator {
			select {
			case <-c.live:
				report(m, peer) // it may be preferred from now on (5.2)
			case <-RPCDone(c):
			}
		}
		<-RPCDone(c)
		report(m, peer)
	}()
	if RelayedConn(c) {
		go autoPunch(m, peer)
	}
}

// managerConnect: the preferred connection to peer; an open one at once, otherwise it waits
// for a setup already running or collects addresses and dials once (VM3). Fails with
// ErrNoAddress when no source knows an address.
func managerConnect(ctx context.Context, m *manager, peer PeerID, o ConnectOptions) (*RPCConn, error) {
	o.Addrs = withTickets(m, peer, o.Addrs)
	return connectWith(ctx, m, peer, o, dialHow{search: m.search, slot: true})
}

func connectWith(ctx context.Context, m *manager, peer PeerID, o ConnectOptions, how dialHow) (*RPCConn, error) {
	p := m.pool
	key := string(peer)
	for {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return nil, ErrPoolClosed
		}
		if c := preferred(p, p.conns[key]); c != nil {
			p.mu.Unlock()
			return c, nil
		}
		d, waiting := p.dialing[key]
		if !waiting {
			// during a waiting time: an error at once, without network traffic (VM3, VM8)
			if b := waitingFor(m, peer); b != nil {
				if !newHints(m, peer, b, o.Addrs) {
					p.mu.Unlock()
					return nil, &BackoffError{RetryIn: b.until.Sub(m.now()), Reason: b.reason}
				}
				succeeded(m, peer) // new hints: back to 1 s
			}
			d = &poolDial{done: make(chan struct{}), hints: o.Addrs, more: make(chan [][]byte, dialJoins), waive: make(chan struct{})}
			p.dialing[key] = d
		} else {
			joinDial(d, o.Addrs)
			// whoever waits here holds a place: the dial must not wait for one itself (4f.9, finding 5)
			if !how.slot {
				waivePlace(d)
			}
		}
		p.mu.Unlock()
		if !waiting {
			report(m, peer)
			timeout := o.Timeout
			if timeout <= 0 {
				timeout = ConnectTimeout
			}
			dctx, cancel := context.WithTimeout(ctx, timeout)
			how.more, how.waive = d.more, d.waive
			c, err := m.dial(dctx, peer, o.Addrs, how)
			cancel()
			p.mu.Lock()
			closed, hints := p.closed, d.hints
			p.mu.Unlock()
			// cancelled by the caller: no failure of the peer
			if err != nil && ctx.Err() == nil && !closed && !errors.Is(err, ErrLimit) {
				failed(m, peer, hints, relayReason(err))
			}
			p.mu.Lock()
			delete(p.dialing, key)
			p.mu.Unlock()
			d.err = err
			close(d.done)
			report(m, peer)
			if err != nil {
				return nil, err
			}
			if best := PoolPeek(p, peer); best != nil {
				return best, nil // meanwhile another one may be preferred
			}
			return c, nil
		}
		select {
		case <-d.done:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		if d.err != nil {
			return nil, d.err
		}
	}
}

// managerCall calls name at peer (VM16): after 421 again and again, see callRepeating. If the
// connection was lost (502), the handler may have run; then once more if $describe says that this
// does no harm ("idempotent": true). Not if the peer probably never let this side in: it would only wait
// for the same end again.
func managerCall(ctx context.Context, m *manager, peer PeerID, name string, args []any, o ConnectOptions) (any, error) {
	v, c, err := callRepeating(ctx, m, peer, name, args, o)
	var ce *CallError
	if !errors.As(err, &ce) {
		return v, err
	}
	if ce.Code == CodeForbidden {
		return nil, withReason(m, peer, ce)
	}
	if c == nil || ce.Code != CodeConnectionLost {
		return v, err
	}
	c.mu.Lock()
	letIn := wasLetIn(c.answered, c.known, time.Since(c.opened))
	c.mu.Unlock()
	if !letIn {
		return nil, withReason(m, peer, ce)
	}
	if !mayRunTwice(ctx, m, peer, name, o, c) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return v, err
	}
	v, _, err = callRepeating(ctx, m, peer, name, args, o)
	return v, err
}

// withReason is the same error, and why, if this node has no token for the peer or none that still
// holds (PLANUNG SA3).
func withReason(m *manager, peer PeerID, e *CallError) *CallError {
	if e.Message == "" && m.noToken != nil {
		if why := m.noToken(peer); why != "" {
			return NewCallError(e.Code, why)
		}
	}
	return e
}

const (
	// lostSoon: a connection that ended sooner did not end because the peer does not let this side in:
	// admissionS is 10 s by default.
	lostSoon = 5 * time.Second
	// lostLate: one that was open for longer neither, admissionS is at most 60 s (11.4).
	lostLate = time.Minute
)

// wasLetIn: had the peer let this side in over a lost connection (8.10)? Surely if it answered a call.
// If its manifest came from the cache of the node, that answer is missing, but it has let this side in
// before; then the time tells whether this was the end of its deadline.
func wasLetIn(answered, known bool, open time.Duration) bool {
	return answered || known && (open < lostSoon || open > lostLate)
}

// mayRunTwice: does no harm come from running name twice? $describe says so: that of the lost
// connection if it is known, otherwise asked over the next one, within the deadline for a setup.
func mayRunTwice(ctx context.Context, m *manager, peer PeerID, name string, o ConnectOptions, lost *RPCConn) bool {
	ctx, cancel := context.WithTimeout(ctx, setupTimeout(o))
	defer cancel()
	d, err := remoteDescription(ctx, lost, name)
	if err != nil {
		var c *RPCConn
		if c, err = managerConnect(ctx, m, peer, o); err == nil {
			d, err = remoteDescription(ctx, c, name)
		}
	}
	if err != nil {
		return false
	}
	v, _ := schemaGet(d, "idempotent")
	return v == true
}

// setupTimeout is the deadline for a setup.
func setupTimeout(o ConnectOptions) time.Duration {
	if o.Timeout > 0 {
		return o.Timeout
	}
	return ConnectTimeout
}

// callRepeating calls name at peer over the preferred connection (VM16), after 421 again over
// another one: the handler surely did not run. At once the first time, then with growing pauses,
// until the deadline for a setup has passed since the first 421 (QU4zzj): with several connections
// at the same time the next one may be closing too. Those that are closing still count for
// connectionsPerPeer (9.2), so the own ErrLimit ends the repeating only at the deadline. It returns
// the last connection too, nil without one.
func callRepeating(ctx context.Context, m *manager, peer PeerID, name string, args []any, o ConnectOptions) (any, *RPCConn, error) {
	var end time.Time
	for n := 1; ; n++ {
		var v any
		c, err := managerConnect(ctx, m, peer, o)
		if err == nil {
			v, err = InvokeName(ctx, c, name, args)
		}
		var ce *CallError
		away := errors.As(err, &ce) && ce.Code == CodeGoingAway
		if !away && !(n > 1 && errors.Is(err, ErrLimit)) {
			return v, c, err
		}
		if n == 1 {
			end = time.Now().Add(setupTimeout(o))
		} else if !time.Now().Before(end) {
			return v, c, err
		}
		select {
		case <-time.After(min(RepeatPause(n, m.random), time.Until(end))):
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		}
	}
}

// managerRelay: a connection to a relay for dialing over it (VM6c), an open one of the node
// or a new one, at one of its addresses. A new one closes gently when its last inner connection
// ends; an existing one stays.
func managerRelay(ctx context.Context, m *manager, relay PeerID, bases ...[]byte) (*RPCConn, func(), error) {
	had := PoolPeek(m.pool, relay)
	// the relay at its addresses, without searching and without a place of its own (VM6c, VM17)
	conn, err := connectWith(ctx, m, relay, ConnectOptions{Addrs: bases}, dialHow{})
	if err != nil {
		return nil, nil, err
	}
	m.mu.Lock()
	e := m.outer[conn]
	if e == nil {
		e = &outerConn{own: had != conn}
		m.outer[conn] = e
		go func() {
			<-RPCDone(conn)
			m.mu.Lock()
			if m.outer[conn] == e {
				delete(m.outer, conn)
			}
			m.mu.Unlock()
		}()
	}
	e.inner++
	m.mu.Unlock()
	var once sync.Once
	release := func() {
		once.Do(func() {
			m.mu.Lock()
			e.inner--
			last := e.inner == 0 && e.own
			if last && m.outer[conn] == e {
				delete(m.outer, conn)
			}
			m.mu.Unlock()
			if last {
				GoawayRPC(conn, GoawayEnd, 0, 0)
			}
		})
	}
	return conn, release, nil
}

// drainTick: how often managerDrain looks for running calls.
const drainTick = 20 * time.Millisecond

// managerDrain is the first part of ending a node (SPEC 6.6, PLANUNG KP3): $goaway (0) on the
// accepted connections, then it waits until no incoming call of the application runs anymore, at
// most until the given time. Meanwhile the handlers may still call other nodes, over connections
// this node has dialed or dials now; managerClose ends those.
func managerDrain(m *manager, until time.Time) {
	m.ending.Store(true)
	for {
		busy := false
		for _, c := range PoolAll(m.pool) {
			if !c.SC.Initiator {
				GoawayRPC(c, GoawayEnd, 0, 0)
			}
			busy = busy || appCalls(c) > 0
		}
		if !busy || !time.Now().Before(until) {
			return
		}
		time.Sleep(drainTick)
	}
}

// managerClose closes all connections gently: $goaway (0), at most wait and CloseNodeWait for
// open calls (VM12); returns when they are closed.
func managerClose(m *manager, wait time.Duration) {
	wait = min(max(wait, time.Millisecond), CloseNodeWait)
	p := m.pool
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	m.bmu.Lock()
	for _, b := range m.backoff {
		b.timer.Stop()
	}
	m.bmu.Unlock()
	m.kmu.Lock()
	for _, k := range m.keepOrder {
		if k.retry != nil {
			k.retry.Stop()
		}
		if k.hold != nil {
			k.hold.End()
		}
	}
	m.kmu.Unlock()
	m.pmu.Lock()
	m.punchClosed = true
	for _, t := range m.punchTimers {
		t.Stop()
	}
	for _, stop := range m.punching {
		stop()
	}
	m.pmu.Unlock()
	all := PoolAll(p)
	for _, c := range all {
		GoawayRPC(c, GoawayEnd, 0, wait)
	}
	for _, c := range all {
		select {
		case <-RPCDone(c):
		case <-time.After(2 * CloseNodeWait):
			CloseRPC(c)
		}
	}
}

// NodeConnect returns the preferred connection of the node to peer (12.1, PLANUNG VM2): an
// open one, also one the peer dialed or one over a relay, otherwise it dials the hints in
// o.Addrs and the addresses of all sources once (race with supply, 4f.3), also when several
// ask at the same time.
func NodeConnect(ctx context.Context, n *RunningNode, peer PeerID, o ConnectOptions) (*RPCConn, error) {
	if n == nil {
		return nil, ErrNoNode
	}
	return managerConnect(ctx, n.mgr, peer, o)
}

// NodeCall is NodeConnect and a call by name. After 421 (the handler did not run) it repeats the
// call over another connection, for at most o.Timeout since the first 421 (VM16). After 502 (the
// connection was lost, the handler may have run) it repeats once, only if the method is described as
// "idempotent": true.
func NodeCall(ctx context.Context, n *RunningNode, peer PeerID, name string, args []any, o ConnectOptions) (any, error) {
	if n == nil {
		return nil, ErrNoNode
	}
	return managerCall(ctx, n.mgr, peer, name, args, o)
}

// NodeConns returns all open connections of the node to peer, also those being closed (for
// tools and tests; 5.2 leaves one).
func NodeConns(n *RunningNode, peer PeerID) []*RPCConn {
	return PoolConns(n.mgr.pool, peer)
}
