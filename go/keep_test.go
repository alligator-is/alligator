package alligator

// Kept peers and holding without bytes (step 4f.5, PLANUNG VM9, VM10, VM18).

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

const keepRights = `right("echo"); right("admin.status"); right("admin.peers");`

// keepLimits are the limits of findNode with more entries.
func keepLimits(more map[string]any) map[string]any {
	l := map[string]any{"datalogTimeMs": 1000}
	for k, v := range more {
		l[k] = v
	}
	return l
}

func ticketOf(t *testing.T, n *RunningNode) string {
	s, err := TicketText(Ticket{PeerID: n.PeerID, Addrs: [][]byte{addrOfNode(t, n)}})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func portOfNode(n *RunningNode) int {
	p, _ := strconv.Atoi(n.Addresses[0][strings.LastIndex(n.Addresses[0], ":")+1:])
	return p
}

// liveConn: an open connection of n to peer that does not go away, if any.
func liveConn(n *RunningNode, peer PeerID) *RPCConn {
	for _, c := range NodeConns(n, peer) {
		if !Closed(c) && !GoingAway(c) {
			return c
		}
	}
	return nil
}

// heldConn: the other side holds c (an incoming quiet call).
func heldConn(c *RPCConn) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, e := range c.in {
		if e.quiet {
			return true
		}
	}
	return false
}

func waitLong(t *testing.T, what string, d time.Duration, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(d); !cond(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal(what)
		}
	}
}

// A reservation at a relay sends nothing while idle, also no $ping (12.3).
func TestReservationSendsNothingWhileIdle(t *testing.T) {
	fast := RunOptions{PingAfter: 100 * time.Millisecond}
	r := findNode(t, 2, map[string]any{"relay": map[string]any{"serve": true}}, keepRights, fast)
	use := "/ip4/127.0.0.1/tcp/" + strconv.Itoa(portOfNode(r)) + "/alg-relay/" + r.Peer
	b := findNode(t, 3, map[string]any{"relay": map[string]any{"use": []string{use}}}, keepRights+` right("node.relay.reserve");`, fast)
	reserved := func() bool {
		c := liveConn(r, b.PeerID)
		if c == nil {
			return false
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		return len(c.in) == 1
	}
	waitLong(t, "B holds its reservation", 8*time.Second, reserved)
	cr, cb := liveConn(r, b.PeerID), liveConn(b, r.PeerID)
	if cb == nil {
		t.Fatal("no connection at B")
	}
	time.Sleep(300 * time.Millisecond) // the first messages after the handshake, and the confirmation
	sr, _ := SentStats(cr)
	sb, _ := SentStats(cb)
	time.Sleep(1500 * time.Millisecond)
	if !reserved() || Closed(cb) {
		t.Fatal("no longer reserved")
	}
	nr, _ := SentStats(cr)
	nb, _ := SentStats(cb)
	if nr != sr || nb != sb {
		t.Fatal("sent while idle: relay", nr-sr, "B", nb-sb)
	}
}

func TestHeldConnectionStaysOpenWithoutBytes(t *testing.T) {
	ctx := context.Background()
	// A closes idle connections after 1 s; both send $ping after 100 ms of silence with open calls
	a := findNode(t, 2, map[string]any{"limits": keepLimits(map[string]any{"idleTimeoutS": 1})}, keepRights, RunOptions{PingAfter: 100 * time.Millisecond})
	b := findNode(t, 3, map[string]any{"connect": map[string]any{"keep": []string{ticketOf(t, a)}}}, keepRights, RunOptions{PingAfter: 100 * time.Millisecond})
	waitLong(t, "B dials A by itself and holds the connection", 8*time.Second, func() bool { return heldConn(liveConn(a, b.PeerID)) })
	ca, cb := liveConn(a, b.PeerID), liveConn(b, a.PeerID)
	if cb == nil {
		t.Fatal("no connection at B")
	}
	time.Sleep(300 * time.Millisecond) // the first messages after the handshake ($manifest, $revocations)
	sa, _ := SentStats(ca)
	sb, _ := SentStats(cb)
	time.Sleep(2500 * time.Millisecond)
	if Closed(ca) || Closed(cb) {
		t.Fatal("closed within 2.5 s")
	}
	if liveConn(a, b.PeerID) != ca {
		t.Fatal("another connection at A")
	}
	if na, _ := SentStats(ca); na != sa {
		t.Fatal("A sent while held:", na-sa)
	}
	if nb, _ := SentStats(cb); nb != sb {
		t.Fatal("B sent while held:", nb-sb)
	}
	// admin.status and admin.peers of B show the kept peer (VM18)
	st, err := NodeCall(ctx, a, b.PeerID, "admin.status", nil, ConnectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	keep, _ := st.(map[any]any)["keep"].([]any)
	if len(keep) != 1 {
		t.Fatal("keep:", st)
	}
	if k := keep[0].(map[any]any); k["peer"] != a.Peer || k["state"] != PeerDirect {
		t.Fatal(k)
	}
	s, err := OpenStreamName(ctx, ca, "admin.peers", []any{false})
	if err != nil {
		t.Fatal(err)
	}
	var keeps []any
	for {
		v, err := StreamRecv(ctx, s)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		keeps = append(keeps, v.(map[any]any)["keep"])
	}
	if !slices.Equal(keeps, []any{true}) {
		t.Fatal("the connection to A is not kept:", keeps)
	}
	// A has no keep: no "keep" in its admin.status
	st, err = NodeCall(ctx, b, a.PeerID, "admin.status", nil, ConnectOptions{})
	if _, has := st.(map[any]any)["keep"]; err != nil || has {
		t.Fatal(st, err)
	}
}

func TestKeptConnectionBackAfterRestart(t *testing.T) {
	first := findNode(t, 2, nil, `right("echo");`, RunOptions{})
	port := portOfNode(first)
	b := findNode(t, 3, map[string]any{"connect": map[string]any{"keep": []string{ticketOf(t, first)}}}, `right("echo");`,
		RunOptions{Random: func() float64 { return 0.5 }})
	waitLong(t, "kept", 8*time.Second, func() bool { return heldConn(liveConn(first, b.PeerID)) })
	CloseNode(first)
	waitLong(t, "lost", 8*time.Second, func() bool { return liveConn(b, first.PeerID) == nil })
	time.Sleep(500 * time.Millisecond) // meanwhile B tries and waits (1 s, 2 s …)
	again := findNode(t, 2, map[string]any{"listen": []string{"/ip4/127.0.0.1/tcp/" + strconv.Itoa(port)}}, `right("echo");`, RunOptions{})
	waitLong(t, "back without anyone asking", 10*time.Second, func() bool { return heldConn(liveConn(again, b.PeerID)) })
	if v, err := NodeCall(context.Background(), again, b.PeerID, "echo", []any{"back"}, ConnectOptions{}); err != nil || v != "back" {
		t.Fatal(v, err)
	}
}

// A kept peer that takes every connection for a duplicate is dialed once a second, not
// without pause (4f.8).
func TestKeptDuplicateWaits(t *testing.T) {
	a := findNode(t, 2, nil, keepRights, RunOptions{})
	b := findNode(t, 3, map[string]any{"connect": map[string]any{"keep": []string{ticketOf(t, a)}}}, keepRights, RunOptions{Random: func() float64 { return 0.5 }})
	// two seconds between the first and the third; on a busy computer it may take longer, never less
	refused := []time.Time{}
	for end := time.Now().Add(20 * time.Second); len(refused) < 3; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%d connections in 20 s", len(refused))
		}
		c := liveConn(a, b.PeerID)
		if !heldConn(c) {
			continue
		}
		GoawayRPC(c, GoawayDuplicate, 0, 0)
		refused = append(refused, time.Now())
	}
	if took := refused[2].Sub(refused[0]); took < 1500*time.Millisecond {
		t.Fatalf("three connections in %v", took)
	}
	waitLong(t, "back", 8*time.Second, func() bool { return heldConn(liveConn(a, b.PeerID)) })
}

// A call finds a kept peer by the addresses of its ticket, right after the start and while the
// loop of the kept peers waits (NA1).
func TestCallUsesTheTicketInKeep(t *testing.T) {
	ctx := context.Background()
	a := findNode(t, 2, nil, `right("echo");`, RunOptions{})
	b := findNode(t, 3, map[string]any{"connect": map[string]any{"keep": []string{ticketOf(t, a)}, "pkarr": false, "lookup": false}}, `right("echo");`,
		RunOptions{Random: func() float64 { return 0.5 }})
	if v, err := NodeCall(ctx, b, a.PeerID, "echo", []any{"start"}, ConnectOptions{}); err != nil || v != "start" {
		t.Fatal(v, err)
	}
	waitLong(t, "held", 8*time.Second, func() bool { return heldConn(liveConn(a, b.PeerID)) })
	// lost without $goaway: the loop dials again only after 1 s, a call does not wait for it
	CloseRPC(liveConn(b, a.PeerID))
	if v, err := NodeCall(ctx, b, a.PeerID, "echo", []any{"lost"}, ConnectOptions{}); err != nil || v != "lost" {
		t.Fatal(v, err)
	}
}

func TestHoldLimits(t *testing.T) {
	ctx := context.Background()
	a := findNode(t, 2, map[string]any{"limits": keepLimits(map[string]any{"holds": 1})}, `right("echo");`, RunOptions{})
	b := findNode(t, 3, nil, `right("echo");`, RunOptions{})
	c := findNode(t, 4, nil, `right("echo");`, RunOptions{})
	cb, err := NodeConnect(ctx, b, a.PeerID, ConnectOptions{Addrs: [][]byte{addrOfNode(t, a)}})
	if err != nil {
		t.Fatal(err)
	}
	h := OpenHold(cb)
	waitLong(t, "held", 5*time.Second, func() bool { return heldConn(liveConn(a, b.PeerID)) })
	if r := HoldResult(OpenHold(cb)); r != HoldRefused {
		t.Fatal("a second one on the same connection:", r)
	}
	cc, err := NodeConnect(ctx, c, a.PeerID, ConnectOptions{Addrs: [][]byte{addrOfNode(t, a)}})
	if err != nil {
		t.Fatal(err)
	}
	if r := HoldResult(OpenHold(cc)); r != HoldRefused {
		t.Fatal("beyond limits.holds:", r)
	}
	// $goaway ends the hold, so the connection can close
	GoawayRPC(cb, GoawayEnd, 0, 0)
	if r := HoldResult(h); r != HoldEnded {
		t.Fatal("after $goaway:", r)
	}
	select {
	case <-RPCDone(cb):
	case <-time.After(5 * time.Second):
		t.Fatal("the connection stays open")
	}
	none := findNode(t, 5, map[string]any{"limits": keepLimits(map[string]any{"holds": 0})}, `right("echo");`, RunOptions{})
	cn, err := NodeConnect(ctx, b, none.PeerID, ConnectOptions{Addrs: [][]byte{addrOfNode(t, none)}})
	if err != nil {
		t.Fatal(err)
	}
	if r := HoldResult(OpenHold(cn)); r != HoldRefused {
		t.Fatal("limits.holds 0:", r)
	}
}

func TestOwnPeerIDInKeepStopsTheStart(t *testing.T) {
	dir := t.TempDir()
	cfg := `{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
		"connect": {"keep": ["` + PeerIDText(PeerID(peerOf(2))) + `"]}}`
	os.WriteFile(filepath.Join(dir, "node.json"), []byte(cfg), 0o600)
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat("02", 32)+"\n"), 0o600)
	if _, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{}); err == nil || !strings.Contains(err.Error(), "connect.keep[0]: the own peer ID") {
		t.Fatal(err)
	}
}
