package alligator

// Connections per peer ID (Phase 2, step 2.6; SPEC 5.2 and 9.2).
//
// A pool holds all connections of a node, own and accepted ones. Per peer exactly
// one counts as preferred: a direct one before one over a relay (PLANUNG VM6b), then the
// one whose initiator has the bytewise smaller peer ID (SPEC 5.2). Both sides compute this the same way without coordinating.
// Connections over the local transport (11.1) stand outside this rule: they are never drained
// and preferred only when there is no other (PLANUNG 4f.3, finding of 4c.8). New calls
// go over the preferred one; every other one is drained (DrainRPC) and closes as soon
// as it has no open calls left. Concurrent PoolGet to the same peer dial only
// once.
//
//	pool := alligator.NewPool(selfID, dialPeer, 0)
//	alligator.ServeListener(ctx, ln, svc, alligator.NodeConfig{…, OnConn: func(c *alligator.RPCConn) { alligator.PoolAdd(pool, c) }})
//	conn, err := alligator.PoolGet(ctx, pool, peerID)

import (
	"context"
	"errors"
	"sync"
	"time"
)

// ErrPoolClosed: the pool no longer accepts connections.
var ErrPoolClosed = errors.New("alligator: pool closed")

// DialFunc establishes a connection to the peer (handshake and ServeRPC).
type DialFunc func(ctx context.Context, peer PeerID) (*RPCConn, error)

// Pool holds the connections of a node, grouped by peer ID.
type Pool struct {
	Self       PeerID
	Dial       DialFunc
	DrainGrace time.Duration // 0 = DefaultDrainGrace

	mu      sync.Mutex
	conns   map[string][]*RPCConn // in the order they were added
	dialing map[string]*poolDial
	closed  bool
}

type poolDial struct {
	done chan struct{}
	err  error
}

// RelayedConn says whether a connection runs over a relay; both sides know it, without an
// IP address (PLANUNG VM6b).
func RelayedConn(c *RPCConn) bool {
	a := c.SC.Conn.RemoteAddr()
	return a != nil && a.Network() == "relay"
}

// NewPool creates an empty pool.
func NewPool(self PeerID, dial DialFunc, drainGrace time.Duration) *Pool {
	return &Pool{Self: self, Dial: dial, DrainGrace: drainGrace, conns: map[string][]*RPCConn{}, dialing: map[string]*poolDial{}}
}

// smallerInitiated: did the smaller peer ID dial this connection?
func smallerInitiated(p *Pool, c *RPCConn) bool {
	if c.SC.Initiator {
		return p.Self < c.Peer // Go compares strings bytewise
	}
	return c.Peer < p.Self
}

// LocalConn says whether a connection runs over the local transport (named pipe, Unix
// socket; 11.1): not over a relay and without an IP address. Such one is an admin channel of
// the same machine, e.g. of the app next to a network connection of the same identity.
func LocalConn(c *RPCConn) bool {
	a := c.SC.Conn.RemoteAddr()
	return !RelayedConn(c) && (a == nil || isLocalAddr(a))
}

// preferred picks among the open, non-draining connections a network one before one over
// the local transport, a direct one before one over a relay (VM6b), then the one per SPEC
// 5.2; if there are several with the same initiator (reconnect), the newest.
func preferred(p *Pool, list []*RPCConn) *RPCConn {
	var open, remote []*RPCConn
	for _, c := range list {
		if Closed(c) || Draining(c) {
			continue
		}
		open = append(open, c)
		if !LocalConn(c) {
			remote = append(remote, c)
		}
	}
	if len(remote) > 0 {
		return preferredOf(p, remote)
	}
	return preferredOf(p, open)
}

func preferredOf(p *Pool, list []*RPCConn) *RPCConn {
	var best *RPCConn
	for _, c := range list {
		if best != nil && RelayedConn(c) != RelayedConn(best) {
			if !RelayedConn(c) {
				best = c
			}
			continue
		}
		if best == nil || smallerInitiated(p, c) || !smallerInitiated(p, best) {
			best = c
		}
	}
	return best
}

// settle applies SPEC 5.2 (p.mu is locked): everything except the preferred one is drained.
func settle(p *Pool, key string) {
	var list []*RPCConn
	for _, c := range p.conns[key] {
		if !Closed(c) {
			list = append(list, c)
		}
	}
	if len(list) == 0 {
		delete(p.conns, key)
		return
	}
	p.conns[key] = list
	// only network connections compete; local ones stay (finding of 4c.8)
	var remote []*RPCConn
	for _, c := range list {
		if !LocalConn(c) && !Draining(c) {
			remote = append(remote, c)
		}
	}
	best := preferredOf(p, remote)
	if best == nil {
		return
	}
	for _, c := range remote {
		if c == best {
			continue
		}
		// over a relay against a direct one: reason 4 (VM11), otherwise 2
		reason := uint64(GoawayDuplicate)
		if RelayedConn(c) && !RelayedConn(best) {
			reason = GoawayDirect
		}
		GoawayRPC(c, reason, p.DrainGrace, 0)
	}
}

// PoolAdd adds a connection (own or accepted).
func PoolAdd(p *Pool, c *RPCConn) {
	key := string(c.Peer)
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		CloseRPC(c)
		return
	}
	p.conns[key] = append(p.conns[key], c)
	settle(p, key)
	p.mu.Unlock()
	go func() {
		<-c.done
		p.mu.Lock()
		settle(p, key)
		p.mu.Unlock()
	}()
}

// PoolPeek returns the preferred open connection to the peer, without dialing.
func PoolPeek(p *Pool, peer PeerID) *RPCConn {
	p.mu.Lock()
	defer p.mu.Unlock()
	return preferred(p, p.conns[string(peer)])
}

// PoolGet returns the preferred open connection to the peer or establishes one.
// Concurrent calls to the same peer dial only once.
func PoolGet(ctx context.Context, p *Pool, peer PeerID) (*RPCConn, error) {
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
			c, err := p.Dial(ctx, peer)
			if err == nil {
				PoolAdd(p, c)
			}
			p.mu.Lock()
			delete(p.dialing, key)
			p.mu.Unlock()
			d.err = err
			close(d.done)
		}
		select {
		case <-d.done:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		if d.err != nil {
			return nil, d.err
		}
		// next round returns the preferred one (possibly one accepted meanwhile)
	}
}

// PoolConns returns all open connections to the peer (for tests and tools).
func PoolConns(p *Pool, peer PeerID) []*RPCConn {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []*RPCConn
	for _, c := range p.conns[string(peer)] {
		if !Closed(c) {
			out = append(out, c)
		}
	}
	return out
}

// PoolAll returns all open connections of the pool.
func PoolAll(p *Pool) []*RPCConn {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []*RPCConn
	for _, l := range p.conns {
		for _, c := range l {
			if !Closed(c) {
				out = append(out, c)
			}
		}
	}
	return out
}

// PoolClose closes all connections; later PoolAdd close immediately.
func PoolClose(p *Pool) {
	p.mu.Lock()
	p.closed = true
	var all []*RPCConn
	for _, l := range p.conns {
		all = append(all, l...)
	}
	p.conns = map[string][]*RPCConn{}
	p.mu.Unlock()
	for _, c := range all {
		CloseRPC(c)
	}
}
