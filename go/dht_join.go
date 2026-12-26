package alligator

// node.dht.join (SPEC 2.3, PLANUNG DH14): two nodes with "verify" show each other over a direct
// connection that they hold a token with the right to it. Same behaviour as js/src/dht-join.ts and
// rust/src/dht_join.rs.
//
//   - The callee looks at the tokens of the caller, then calls node.dht.join on the same connection
//     itself, and answers null after that. So one call verifies both sides.
//   - Whoever has a call of its own open on this connection answers without calling back: there is
//     no loop, and two that check each other at the same time do not wait for each other.

import (
	"context"
	"fmt"
	"net/netip"
	"sync"
	"time"
)

const (
	DHTJoinName = "node.dht.join"
	// DHTJoinTimeout is the deadline of the call back; the caller waits longer (DHTCheckTime).
	DHTJoinTimeout = 5 * time.Second
	// DHTCheckIdle: a connection opened only for a check closes after this long without use.
	DHTCheckIdle = 10 * time.Second
	// DHTJoinAhead: so far ahead the end of a token is looked for: longer than a contact stays
	// verified (DHTVerified), so that the end of the day is told from the end of the token.
	DHTJoinAhead = 25 * time.Hour
)

var dhtJoinDescribe = map[string]any{
	"desc":   "shows the right to take part in the DHT; the callee calls back on the same connection",
	"args":   map[string]any{"t": "tuple", "elems": []any{}},
	"result": map[string]any{"t": "null"},
}

// DHTJoinOptions is what node.dht.join needs from the node.
type DHTJoinOptions struct {
	Authorizer *Authorizer
	// Services returns the DHT, around a switch of the network key one service per key (2.6); empty
	// until it has started.
	Services func() []*DHTService
	// Peek returns the preferred open connection to a peer, or nil.
	Peek func(peer PeerID) *RPCConn
	// Dial opens a connection to the TCP port of a contact, only for the check.
	Dial func(ctx context.Context, node DHTNode) (*RPCConn, error)
}

// DHTJoin is node.dht.join of a node in both directions; calls: own open calls per connection.
type DHTJoin struct {
	DHTJoinOptions
	mu    sync.Mutex
	calls map[*RPCConn]int
}

// NewDHTJoin: no call is open.
func NewDHTJoin(o DHTJoinOptions) *DHTJoin {
	return &DHTJoin{DHTJoinOptions: o, calls: map[*RPCConn]int{}}
}

func dhtCallJoin(ctx context.Context, j *DHTJoin, c *RPCConn) error {
	j.mu.Lock()
	j.calls[c]++
	j.mu.Unlock()
	defer func() {
		j.mu.Lock()
		defer j.mu.Unlock()
		if j.calls[c]--; j.calls[c] <= 0 {
			delete(j.calls, c)
		}
	}()
	_, err := InvokeName(ctx, c, DHTJoinName, []any{})
	return err
}

// dhtJoin is Join of DHTVerifyOptions: calls at a contact, over the open direct connection or a new
// one.
func dhtJoin(ctx context.Context, j *DHTJoin, node DHTNode) (bool, error) {
	c := j.Peek(node.PeerID)
	if c != nil {
		if _, direct := directRemote(c); !direct {
			c = nil
		}
	}
	if c == nil {
		var err error
		if c, err = j.Dial(ctx, node); err != nil {
			return false, err
		}
	}
	// who presents no token has no right to show
	if len(c.SC.RemoteHello.TokenRefs) == 0 && PeerTokenCount(j.Authorizer, []byte(node.PeerID)) == 0 {
		return false, nil
	}
	leaving := func() bool { return Draining(c) || Closed(c) }
	if err := dhtCallJoin(ctx, j, c); err != nil && (ctx.Err() != nil || !leaving()) {
		return false, err
	}
	return leaving(), nil
}

// DHTJoinMethod is the method for peers with the right to it (8.5); not over the local transport or
// a relay.
func DHTJoinMethod(j *DHTJoin, id uint64) ServiceMethod {
	return ServiceMethod{Name: DHTJoinName, ID: id, Describe: dhtJoinDescribe, Handler: func(ctx context.Context, r Request) (any, error) {
		if len(r.Args) != 0 {
			return nil, badRequest("no arguments")
		}
		if _, direct := directRemote(r.Conn); !direct || r.Peer == "" {
			return nil, NewCallError(CodeForbidden, "only over a direct connection")
		}
		services := j.Services()
		if len(services) == 0 {
			return nil, NewCallError(CodeUnreachable, "the DHT is not running yet")
		}
		first := services[0]
		// the decision for the call may be up to a minute old
		grant, ok := NewTokenGrant(j.Authorizer, []byte(r.Peer), DHTJoinName, dhtNow(first), DHTJoinAhead)
		if !ok {
			return nil, NewCallError(CodeForbidden, "")
		}
		for _, s := range services {
			dhtGrant(s, r.Peer, DHTGrant{Until: grant.Until, Holds: func() bool { return grant.Holds(dhtNow(first)) }})
		}
		j.mu.Lock()
		own := j.calls[r.Conn] > 0
		j.mu.Unlock()
		if !own {
			// what comes back does not change the answer: the other side hears of it by our call
			ctx, cancel := context.WithTimeout(ctx, DHTJoinTimeout)
			defer cancel()
			dhtCallJoin(ctx, j, r.Conn)
		}
		return nil, nil
	}}
}

// newNodeDHTJoin is node.dht.join of a running node. A check goes only to the address of the
// contact, with attempts per IP of its own, so that contacts nobody knows cannot use up those of
// the application; the connection closes again soon if nobody else uses it. n returns the node, which
// is there before the first call; limits are those of the checks.
func newNodeDHTJoin(n func() *RunningNode, setup *NodeSetup, services func() []*DHTService, limits *DialLimits) *DHTJoin {
	return NewDHTJoin(DHTJoinOptions{
		Authorizer: setup.Authorizer,
		Services:   services,
		Peek:       func(peer PeerID) *RPCConn { return PoolPeek(n().mgr.pool, peer) },
		Dial: func(ctx context.Context, node DHTNode) (*RPCConn, error) {
			n := n()
			ip, _ := netip.AddrFromSlice(node.IP)
			at := SocketMultiaddr(netip.AddrPortFrom(ip, node.TCPPort))
			if !OwnConnAllowed(n.nc.Gate, node.PeerID) || !TakeDialIP(limits, at) {
				return nil, fmt.Errorf("%w: connection limit reached", ErrLimit)
			}
			d := nodeDialSetup(n, node.PeerID)
			attempt, err := dialAttempt(at, d.cfg, d.hello, d.opts)
			if err != nil {
				return nil, err
			}
			sc, err := attempt(ctx)
			if err != nil {
				return nil, err
			}
			d.rpc.IdleTimeout = DHTCheckIdle
			return adoptConn(n, sc, d.rpc), nil
		},
	})
}
