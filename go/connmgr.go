package alligator

// Connection manager of a running node (SPEC 13.1, PLANUNG VM1–VM3, VM6, VM16, VM21; step
// 4f.2): all connections of the node go into one pool (5.2, a direct one before one over a
// relay); NodeConnect returns the preferred connection to a peer or dials it once, also when
// several ask at the same time; NodeCall calls over it and tries once more on 421. Over a
// relay it reuses an open connection to the relay (VM6c). Without an open connection it
// collects addresses from all sources and dials them in the race with supply (4f.3,
// discover.go). Waiting times (4f.4) and kept peers (4f.5) follow in later steps.
//
// Same in TS (connmgr.ts) and Rust (connmgr.rs).

import (
	"context"
	"errors"
	"sync"
	"time"
)

// States of a peer as OnPeer reports them (PLANUNG, states of the connection manager).
const (
	PeerIdle       = "idle"
	PeerConnecting = "connecting"
	PeerDirect     = "direct"
	PeerRelayed    = "relayed"
	PeerClosing    = "closing"
)

const (
	// ConnectTimeout is the default deadline for setting up a connection (VM3, VM-F9).
	ConnectTimeout = 15 * time.Second
	// CloseNodeWait: how long closing the node waits for open calls.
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

// manager holds the pool of a node and what it dials.
type manager struct {
	pool *Pool
	// dial dials the hints and, with search, the addresses of all sources (VM4), and adds
	// the connection (with managerAdd).
	dial   func(ctx context.Context, peer PeerID, hints [][]byte, search bool) (*RPCConn, error)
	onPeer func(peer PeerID, state string)

	mu     sync.Mutex
	states map[PeerID]string
	outer  map[*RPCConn]*outerConn
}

func newManager(self PeerID, dial func(context.Context, PeerID, [][]byte, bool) (*RPCConn, error), onPeer func(PeerID, string)) *manager {
	noDial := func(context.Context, PeerID) (*RPCConn, error) { return nil, ErrNoAddress }
	return &manager{pool: NewPool(self, noDial, 0), dial: dial, onPeer: onPeer, states: map[PeerID]string{}, outer: map[*RPCConn]*outerConn{}}
}

// peerState: the state of a peer from the pool.
func peerState(m *manager, peer PeerID) string {
	p := m.pool
	p.mu.Lock()
	defer p.mu.Unlock()
	if best := preferred(p, p.conns[string(peer)]); best != nil {
		if RelayedConn(best) {
			return PeerRelayed
		}
		return PeerDirect
	}
	if _, ok := p.dialing[string(peer)]; ok {
		return PeerConnecting
	}
	for _, c := range p.conns[string(peer)] {
		if !Closed(c) {
			return PeerClosing
		}
	}
	return PeerIdle
}

// report tells OnPeer a changed state; one at a time.
func report(m *manager, peer PeerID) {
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
	peer := c.Peer
	c.mu.Lock()
	c.onGoingAway = func() { go report(m, peer) } // may come while the pool is locked
	c.mu.Unlock()
	PoolAdd(m.pool, c)
	report(m, peer)
	go func() {
		<-RPCDone(c)
		report(m, peer)
	}()
}

// managerConnect: the preferred connection to peer; an open one at once, otherwise it waits
// for a setup already running or collects addresses and dials once (VM3). Fails with
// ErrNoAddress when no source knows an address.
func managerConnect(ctx context.Context, m *manager, peer PeerID, o ConnectOptions) (*RPCConn, error) {
	return connectWith(ctx, m, peer, o, true)
}

func connectWith(ctx context.Context, m *manager, peer PeerID, o ConnectOptions, search bool) (*RPCConn, error) {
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
			d = &poolDial{done: make(chan struct{})}
			p.dialing[key] = d
		}
		p.mu.Unlock()
		if !waiting {
			report(m, peer)
			timeout := o.Timeout
			if timeout <= 0 {
				timeout = ConnectTimeout
			}
			dctx, cancel := context.WithTimeout(ctx, timeout)
			c, err := m.dial(dctx, peer, o.Addrs, search)
			cancel()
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

// managerCall calls name at peer over the preferred connection (VM16): once more over
// another one if the handler surely did not run (421).
func managerCall(ctx context.Context, m *manager, peer PeerID, name string, args []any, o ConnectOptions) (any, error) {
	for attempt := 0; ; attempt++ {
		c, err := managerConnect(ctx, m, peer, o)
		if err != nil {
			return nil, err
		}
		v, err := InvokeName(ctx, c, name, args)
		var ce *CallError
		if attempt == 0 && errors.As(err, &ce) && ce.Code == CodeGoingAway {
			continue
		}
		return v, err
	}
}

// managerRelay: a connection to a relay for dialing over it (VM6c), an open one of the node
// or a new one. A new one closes gently when its last inner connection ends; an existing one
// stays.
func managerRelay(ctx context.Context, m *manager, base []byte, relay PeerID) (*RPCConn, func(), error) {
	had := PoolPeek(m.pool, relay)
	// the relay at its address, without searching (VM6c)
	conn, err := connectWith(ctx, m, relay, ConnectOptions{Addrs: [][]byte{base}}, false)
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

// managerClose closes all connections gently: $goaway (0), at most 2 s for open calls
// (VM12); returns when they are closed.
func managerClose(m *manager) {
	p := m.pool
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	all := PoolAll(p)
	for _, c := range all {
		GoawayRPC(c, GoawayEnd, 0, CloseNodeWait)
	}
	for _, c := range all {
		select {
		case <-RPCDone(c):
		case <-time.After(2 * CloseNodeWait):
			CloseRPC(c)
		}
	}
}

// NodeConnect returns the preferred connection of the node to peer (13.1, PLANUNG VM2): an
// open one, also one the peer dialed or one over a relay, otherwise it dials the hints in
// o.Addrs and the addresses of all sources once (race with supply, 4f.3), also when several
// ask at the same time.
func NodeConnect(ctx context.Context, n *RunningNode, peer PeerID, o ConnectOptions) (*RPCConn, error) {
	return managerConnect(ctx, n.mgr, peer, o)
}

// NodeCall is NodeConnect and a call by name; once more on 421 (the handler did not run,
// VM16).
func NodeCall(ctx context.Context, n *RunningNode, peer PeerID, name string, args []any, o ConnectOptions) (any, error) {
	return managerCall(ctx, n.mgr, peer, name, args, o)
}

// NodeConns returns all open connections of the node to peer, also those being closed (for
// tools and tests; 5.2 leaves one).
func NodeConns(n *RunningNode, peer PeerID) []*RPCConn {
	return PoolConns(n.mgr.pool, peer)
}
