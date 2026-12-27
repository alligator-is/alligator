package alligator

// Calls by the name of a service (SPEC 11.4, 12.1, PLANUNG SA5): a name under "peers" in node.json
// stands for one node or for several instances of a service. NamedCall calls the one, or spreads the
// calls over the instances (12.5). Same in js/src/named-call.ts and rust/src/named_call.rs.

import (
	"context"
	"errors"
	"sync"
)

// namedBalancers of a node by the name they are for: they keep what they learned about the instances.
type namedBalancers struct {
	mu   sync.Mutex
	byID map[string]*Balancer
}

// NamedBalancer is the balancer over the instances of a name under "peers", the same for every call:
// for streams and NOTIFY by name (BalancedSource, BalancedNotify …). Its connections belong to the node.
func NamedBalancer(n *RunningNode, name string) (*Balancer, error) {
	peers, err := NamedPeers(n, name)
	if err != nil {
		return nil, err
	}
	n.named.mu.Lock()
	defer n.named.mu.Unlock()
	if b := n.named.byID[name]; b != nil && !balancerClosed(b) {
		return b, nil
	}
	b := NewBalancer(BalancerOptions{
		Providers: peers,
		Conns: func() []*RPCConn {
			var open []*RPCConn
			for _, p := range peers {
				open = append(open, NodeConns(n, p)...)
			}
			return open
		},
		Dial:   func(ctx context.Context, p PeerID) (*RPCConn, error) { return NodeConnect(ctx, n, p, ConnectOptions{}) },
		Shared: true,
		Only:   true,
	})
	if n.named.byID == nil {
		n.named.byID = map[string]*Balancer{}
	}
	n.named.byID[name] = b
	return b, nil
}

func balancerClosed(b *Balancer) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.closed
}

// NamedCall calls a method of the service with this name under "peers" in node.json (11.4), where
// `alligator allow` enters it. With one instance this is NodeCall; with several it picks one for each
// call and goes to another one if that one is down (12.5). Needs counts with one instance too: if that
// one does not fit, the call ends with 503.
//
//	v, err := NamedCall(ctx, r.Node, "images", "images.resize", []any{uint64(800)}, BalanceOptions{})
func NamedCall(ctx context.Context, n *RunningNode, name, method string, args []any, o BalanceOptions) (any, error) {
	peers, err := NamedPeers(n, name)
	if err != nil {
		return nil, err
	}
	if len(peers) == 1 && o.Needs == nil {
		if o.OnChoose != nil {
			o.OnChoose(peers[0])
		}
		return NodeCall(ctx, n, peers[0], method, args, ConnectOptions{})
	}
	b, err := NamedBalancer(n, name)
	if err != nil {
		return nil, err
	}
	asked, told := peers, o.OnChoose
	o.OnChoose = func(p PeerID) {
		asked = []PeerID{p}
		if told != nil {
			told(p)
		}
	}
	v, err := BalancedCall(ctx, b, method, args, o)
	if err != nil {
		return v, whyNot(n, asked, method, err)
	}
	return v, nil
}

// whyNot names the reason if this node has no token for the instances (PLANUNG SA3).
func whyNot(n *RunningNode, asked []PeerID, method string, err error) error {
	var ce *CallError
	if !errors.As(err, &ce) || n.mgr.noToken == nil {
		return err
	}
	nobody := ce.Code == CodeUnreachable && ce.Message == "no provider for "+method
	refused := ce.Message == "" && (ce.Code == CodeForbidden || ce.Code == CodeConnectionLost)
	if !nobody && !refused {
		return err
	}
	why := ""
	for _, p := range asked {
		w := n.mgr.noToken(p)
		if w == "" {
			return err
		}
		if why == "" {
			why = w
		}
	}
	if nobody {
		why = ce.Message + ": " + why
	}
	return NewCallError(ce.Code, why)
}
