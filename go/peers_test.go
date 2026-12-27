package alligator

// Other nodes by name: "peers" in node.json (SPEC 11.4, PLANUNG PF5) and NamedPeer. Same as
// js/src/peers.test.ts.

import (
	"context"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const peersRights = `right("echo"); right("admin.config.get");`

// namedOf is the peer ID of a seed of findNode.
func namedOf(seed byte) PeerID { return PeerID(peerOf(seed)) }

func ticketAt(t *testing.T, peer PeerID, addrs ...string) string {
	t.Helper()
	var raw [][]byte
	for _, a := range addrs {
		b, err := ParseMultiaddr(a)
		if err != nil {
			t.Fatal(err)
		}
		raw = append(raw, b)
	}
	s, err := TicketText(Ticket{PeerID: peer, Addrs: raw})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestNamedPeer(t *testing.T) {
	ctx := context.Background()
	b := findNode(t, 3, nil, peersRights, RunOptions{})
	// "connect": false searches nothing: only hints lead there
	peers := map[string]any{"images": ticketOf(t, b), "later": PeerIDText(namedOf(9))}
	a := findNode(t, 2, map[string]any{"connect": false, "peers": peers}, peersRights, RunOptions{})
	images, err := NamedPeer(a, "images")
	if err != nil || images != b.PeerID {
		t.Fatal(images, err)
	}
	later, err := NamedPeer(a, "later")
	if err != nil || later != namedOf(9) {
		t.Fatal(later, err)
	}
	if v, err := NodeCall(ctx, a, images, "echo", []any{"hi"}, ConnectOptions{}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	// a peer ID without addresses is a name, nothing more
	if _, err := NodeConnect(ctx, a, later, ConnectOptions{}); !errors.Is(err, ErrNoAddress) {
		t.Fatal(err)
	}
	for _, name := range []string{"video", ""} {
		if _, err := NamedPeer(a, name); !errors.Is(err, ErrPeerName) || !strings.Contains(err.Error(), `"`+name+`"`) {
			t.Fatal(name, err)
		}
	}
	// shown by admin.config.get
	cfg, err := NodeCall(ctx, b, a.PeerID, "admin.config.get", nil, ConnectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.(map[any]any)["peers"]; !reflect.DeepEqual(got, map[any]any{"images": peers["images"], "later": peers["later"]}) {
		t.Fatal(got)
	}
}

// A handler calls another service with the node of its call (PLANUNG SA1).
func TestHandlerCallsWithItsNode(t *testing.T) {
	ctx := context.Background()
	rights := peersRights + `right("ask");`
	b := findNode(t, 3, nil, rights, RunOptions{})
	ask := ServiceMethod{Name: "ask", ID: 9, Handler: func(ctx context.Context, r Request) (any, error) {
		peer, err := NamedPeer(r.Node, r.Args[0].(string))
		if err != nil {
			return nil, err
		}
		return NodeCall(ctx, r.Node, peer, "echo", []any{r.Node.Peer}, ConnectOptions{})
	}}
	a := findNode(t, 2, map[string]any{"connect": false, "peers": map[string]any{"images": ticketOf(t, b)}}, rights, RunOptions{Methods: []ServiceMethod{ask}})
	at := ConnectOptions{Addrs: [][]byte{addrOfNode(t, a)}}
	if v, err := NodeCall(ctx, b, a.PeerID, "ask", []any{"images"}, at); err != nil || v != a.Peer {
		t.Fatal(v, err)
	}
	var ce *CallError
	if _, err := NodeCall(ctx, b, a.PeerID, "ask", []any{"video"}, at); !errors.As(err, &ce) || ce.Code != CodeInternal {
		t.Fatal(err)
	}
	// a service that runs without RunNode
	if _, err := NamedPeer(nil, "images"); !errors.Is(err, ErrNoNode) {
		t.Fatal(err)
	}
	if _, err := NodeCall(ctx, nil, b.PeerID, "echo", nil, ConnectOptions{}); !errors.Is(err, ErrNoNode) {
		t.Fatal(err)
	}
}

// A call that comes during the start waits for the node; a canceled one does not run (SA1).
func TestCallDuringTheStart(t *testing.T) {
	s := newNodeSlot()
	got := make(chan *RunningNode, 2)
	m := methodWithNode(ServiceMethod{Name: "x", ID: 8, Handler: func(_ context.Context, r Request) (any, error) {
		got <- r.Node
		return nil, nil
	}}, s)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := m.Handler(ctx, Request{}); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	done := make(chan error)
	go func() {
		_, err := m.Handler(context.Background(), Request{})
		done <- err
	}()
	select {
	case <-got:
		t.Fatal("ran before the node was there")
	case <-time.After(20 * time.Millisecond):
	}
	n := &RunningNode{}
	setNode(s, n)
	if err := <-done; err != nil || <-got != n || len(got) != 0 {
		t.Fatal(err)
	}
}

func TestNamedPeerHintsAfterTheGivenOnes(t *testing.T) {
	ctx := context.Background()
	const dead = "/ip4/127.0.0.1/tcp/1"
	deadAddr, _ := ParseMultiaddr(dead)
	b := findNode(t, 3, nil, peersRights, RunOptions{})
	a := findNode(t, 2, map[string]any{"connect": false, "peers": map[string]any{"images": ticketOf(t, b), "gone": ticketAt(t, namedOf(9), dead)}}, peersRights, RunOptions{})
	if _, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{Addrs: [][]byte{deadAddr}}); err != nil {
		t.Fatal(err)
	}
	if _, err := NodeConnect(ctx, a, namedOf(9), ConnectOptions{}); err == nil {
		t.Fatal("connected to a dead address")
	}
	// both count for the waiting time: no new address, no new attempt
	for _, addrs := range [][][]byte{nil, {deadAddr}} {
		if _, err := NodeConnect(ctx, a, namedOf(9), ConnectOptions{Addrs: addrs}); !errors.Is(err, ErrBackoff) {
			t.Fatal(err)
		}
	}
}

func TestTwoNamesForOnePeer(t *testing.T) {
	b := findNode(t, 3, nil, peersRights, RunOptions{})
	a := findNode(t, 2, map[string]any{
		"connect": map[string]any{"keep": []string{PeerIDText(b.PeerID)}, "pkarr": false, "lookup": false},
		"peers":   map[string]any{"x": ticketAt(t, b.PeerID, "/ip4/127.0.0.1/tcp/1"), "y": ticketOf(t, b)},
	}, peersRights, RunOptions{})
	waitLong(t, "kept over an address from peers", 8*time.Second, func() bool { return liveConn(a, b.PeerID) != nil })
	x, errX := NamedPeer(a, "x")
	y, errY := NamedPeer(a, "y")
	if x != y || errX != nil || errY != nil {
		t.Fatal(errX, errY)
	}
}

func TestOwnPeerIDUnderPeers(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "node.json")
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat("02", 32)+"\n"), 0o600)
	os.WriteFile(path, []byte(`{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "mdns": false, "peers": {"b": "`+
		PeerIDText(namedOf(3))+`", "me": "`+PeerIDText(namedOf(2))+`"}}`), 0o600)
	if _, err := RunNode(path, RunOptions{}); err == nil || !strings.HasPrefix(err.Error(), "peers.me: the own peer ID") {
		t.Fatal(err)
	}
}

// A token bound with .from but without .root goes only to that peer and is not renewed (11.4).
func TestTokenBoundToAPeer(t *testing.T) {
	b := findNode(t, 3, nil, peersRights, RunOptions{})
	a := findNode(t, 2, map[string]any{"peers": map[string]any{"images": ticketOf(t, b)}}, peersRights, RunOptions{})
	dir := HeldDir(a.Setup.Path)
	held, err := LoadHeld(dir)
	if err != nil || len(held) != 1 {
		t.Fatal(held, err)
	}
	from := filepath.Join(dir, hex.EncodeToString(TokenRef(held[0].Token))+".from")
	if err := os.WriteFile(from, []byte(PeerIDText(b.PeerID)+" 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if to, other := HeldFor(a.Setup, b.PeerID), HeldFor(a.Setup, namedOf(4)); len(to) != 1 || len(other) != 0 {
		t.Fatal(len(to), len(other))
	}
	if v, err := NodeCall(context.Background(), a, b.PeerID, "echo", []any{"hi"}, ConnectOptions{}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
	if n := RenewInvites(context.Background(), a, time.Now().Add(365*24*time.Hour)); n != 0 {
		t.Fatal(n)
	}
	if held, _ := LoadHeld(dir); len(held) != 1 {
		t.Fatal("the token is gone")
	}
}
