package alligator

// Calls by the name of a service with several instances (SPEC 11.4, 12.1, PLANUNG SA5). Same as
// js/src/named-call.test.ts.

import (
	"context"
	"errors"
	"net"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const whoRights = `right("who");`

// instance is a node that answers who with its peer ID; rights are those of its token.
func instance(t *testing.T, seed byte, extra map[string]any, rights string) *RunningNode {
	t.Helper()
	who := ServiceMethod{Name: "who", ID: 9, Describe: map[string]any{"desc": "names the instance", "idempotent": true},
		Handler: func(_ context.Context, r Request) (any, error) { return r.Node.Peer, nil }}
	c := map[string]any{"connect": map[string]any{"pkarr": false, "lookup": false}, "limits": map[string]any{"admissionS": 1}}
	for k, v := range extra {
		c[k] = v
	}
	return findNode(t, seed, c, rights, RunOptions{Methods: []ServiceMethod{who}})
}

func TestNamedCallOverInstances(t *testing.T) {
	ctx := context.Background()
	a, b := instance(t, 1, nil, whoRights), instance(t, 2, nil, whoRights)
	// nobody answers there: the connection does not fail, it never comes about
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	silent := ticketAt(t, namedOf(9), "/ip4/127.0.0.1/tcp/"+l.Addr().String()[len("127.0.0.1:"):])
	c := instance(t, 3, map[string]any{"peers": map[string]any{
		"who": []any{ticketOf(t, a), silent, ticketOf(t, b)}, "one": []any{ticketOf(t, b)}}}, whoRights)
	if all, err := NamedPeers(c, "who"); err != nil || !reflect.DeepEqual(all, []PeerID{a.PeerID, namedOf(9), b.PeerID}) {
		t.Fatal(all, err)
	}
	if p, err := NamedPeer(c, "who"); err != nil || p != a.PeerID {
		t.Fatal(p, err)
	}
	start, seen := time.Now(), map[any]bool{}
	for range 6 {
		v, err := NamedCall(ctx, c, "who", "who", nil, BalanceOptions{Mode: "roundRobin"})
		if err != nil {
			t.Fatal(err)
		}
		seen[v] = true
	}
	if !reflect.DeepEqual(seen, map[any]bool{a.Peer: true, b.Peer: true}) {
		t.Fatal(seen)
	}
	if d := time.Since(start); d > 8*time.Second {
		t.Fatal("the silent instance held the calls up:", d)
	}

	// one name, one instance: like NodeCall, with the peer in OnChoose
	var chosen []PeerID
	v, err := NamedCall(ctx, c, "one", "who", nil, BalanceOptions{OnChoose: func(p PeerID) { chosen = append(chosen, p) }})
	if err != nil || v != b.Peer || !reflect.DeepEqual(chosen, []PeerID{b.PeerID}) {
		t.Fatal(v, err, chosen)
	}
	// Needs counts there too: no token of b proves the group
	_, err = NamedCall(ctx, c, "one", "who", nil, BalanceOptions{Needs: &Needs{Must: &Requirement{Groups: [][]string{{"zone:ch"}}}}})
	var ce *CallError
	if !errors.As(err, &ce) || ce.Code != 503 || !strings.Contains(ce.Message, "zone:ch") {
		t.Fatal(err)
	}
	if _, err := NamedCall(ctx, c, "nobody", "who", nil, BalanceOptions{}); !errors.Is(err, ErrPeerName) {
		t.Fatal(err)
	}

	// an instance goes away: the calls go to the other one
	CloseNode(a)
	for range 4 {
		if v, err := NamedCall(ctx, c, "who", "who", nil, BalanceOptions{}); err != nil || v != b.Peer {
			t.Fatal(v, err)
		}
	}
	// the balancer is the same for every call, and its connections are those of the node
	own, err := NamedBalancer(c, "who")
	if again, _ := NamedBalancer(c, "who"); err != nil || again != own {
		t.Fatal("another balancer", err)
	}
	CloseBalancer(own)
	if n := len(NodeConns(c, b.PeerID)); n != 1 {
		t.Fatal("connections:", n)
	}
	if v, err := NamedCall(ctx, c, "who", "who", nil, BalanceOptions{}); err != nil || v != b.Peer {
		t.Fatal(v, err)
	}
}

func TestNamedCallWithoutAToken(t *testing.T) {
	a, b := instance(t, 1, nil, whoRights), instance(t, 2, nil, whoRights)
	c := instance(t, 3, map[string]any{"peers": map[string]any{"who": []any{ticketOf(t, a), ticketOf(t, b)}}}, "")
	_, err := NamedCall(context.Background(), c, "who", "who", nil, BalanceOptions{})
	var ce *CallError
	if !errors.As(err, &ce) || !strings.Contains(ce.Message, "has no token for this peer") {
		t.Fatal(err)
	}
}

func TestBalancerSharesASetup(t *testing.T) {
	a, c := instance(t, 1, nil, whoRights), instance(t, 3, nil, whoRights)
	var dials atomic.Int32
	b := NewBalancer(BalancerOptions{Providers: []PeerID{a.PeerID}, Only: true, Dial: func(ctx context.Context, p PeerID) (*RPCConn, error) {
		dials.Add(1)
		return NodeConnect(ctx, c, p, ConnectOptions{Addrs: ticketAddrs(t, a)})
	}})
	var wg sync.WaitGroup
	for range 3 {
		wg.Go(func() {
			if v, err := BalancedCall(context.Background(), b, "who", nil, BalanceOptions{}); err != nil || v != a.Peer {
				t.Error(v, err)
			}
		})
	}
	wg.Wait()
	if n := dials.Load(); n != 1 {
		t.Fatal("dials:", n)
	}
	CloseBalancer(b)
	if n := len(NodeConns(c, a.PeerID)); n != 0 {
		t.Fatal("connections:", n)
	}
}

func ticketAddrs(t *testing.T, n *RunningNode) [][]byte {
	t.Helper()
	k, err := ParseTicket(ticketOf(t, n))
	if err != nil {
		t.Fatal(err)
	}
	return k.Addrs
}
