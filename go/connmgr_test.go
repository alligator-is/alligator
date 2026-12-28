package alligator

// Connection manager in the node (step 4f.2, PLANUNG VM1, VM2, VM6b, VM6c, VM21).

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// connNode runs a node with seed byte seed; code (may be "") gives it an own token in held/.
func connNode(t *testing.T, extra string, seed byte, code string, onPeer func(PeerID, string)) *RunningNode {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := nodeDir(t, `, "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["`+RootIDText(rootID)+`"], "limits": {"datalogTimeMs": 1000}`+extra, "")
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat(fmt.Sprintf("%02x", seed), 32)+"\n"), 0o600)
	if code != "" {
		if err := saveHeld(HeldDir(filepath.Join(dir, "node.json")), nodeToken(t, seedOf(7), peerOf(seed), code)); err != nil {
			t.Fatal(err)
		}
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{OnPeer: onPeer, Methods: []ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	return n
}

func addrOfNode(t *testing.T, n *RunningNode) []byte {
	return mustMA(t, "/ip4/127.0.0.1/tcp/"+n.Addresses[0][strings.LastIndex(n.Addresses[0], ":")+1:])
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); !cond(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal(what)
		}
	}
}

// countingProxy forwards TCP to n and counts the connections (one dial = one connection).
func countingProxy(t *testing.T, n *RunningNode) ([]byte, *atomic.Int32) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	var count atomic.Int32
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			count.Add(1)
			up, err := net.Dial("tcp4", n.Addresses[0])
			if err != nil {
				c.Close()
				continue
			}
			go func() { io.Copy(up, c); up.Close() }()
			go func() { io.Copy(c, up); c.Close() }()
		}
	}()
	return mustMA(t, "/ip4/127.0.0.1/tcp/"+fmt.Sprint(ln.Addr().(*net.TCPAddr).Port)), &count
}

func TestConcurrentNodeConnectDialsOnce(t *testing.T) {
	ctx := context.Background()
	b := connNode(t, "", 2, `right("echo");`, nil)
	var mu sync.Mutex
	var states []string
	a := connNode(t, "", 3, `right("echo");`, func(_ PeerID, s string) {
		mu.Lock()
		states = append(states, s)
		mu.Unlock()
	})
	proxy, count := countingProxy(t, b)
	conns := make([]*RPCConn, 5)
	var wg sync.WaitGroup
	for i := range conns {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{Addrs: [][]byte{proxy}})
			if err != nil {
				t.Error(err)
			}
			conns[i] = c
		}()
	}
	wg.Wait()
	for _, c := range conns {
		if c != conns[0] {
			t.Fatal("not the same connection")
		}
	}
	if count.Load() != 1 {
		t.Fatal("dials:", count.Load())
	}
	if c, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{}); err != nil || c != conns[0] {
		t.Fatal("later:", c, err)
	}
	if v, err := NodeCall(ctx, a, b.PeerID, "echo", []any{"hi"}, ConnectOptions{}); err != nil || v != "hi" {
		t.Fatal("call:", v, err)
	}
	if count.Load() != 1 {
		t.Fatal("dials:", count.Load())
	}
	mu.Lock()
	if !slices.Equal(states, []string{PeerConnecting, PeerDirect}) {
		t.Fatal("states:", states)
	}
	mu.Unlock()
	if _, err := NodeConnect(ctx, a, PeerID(peerOf(9)), ConnectOptions{}); !errors.Is(err, ErrNoAddress) {
		t.Fatal("without an address:", err)
	}
}

func TestBothSidesDialAndKeepTheSame(t *testing.T) {
	ctx := context.Background()
	a := connNode(t, "", 2, `right("echo");`, nil)
	b := connNode(t, "", 3, `right("echo");`, nil)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); NodeDial(ctx, a, b.PeerID, [][]byte{addrOfNode(t, b)}) }()
	go func() { defer wg.Done(); NodeDial(ctx, b, a.PeerID, [][]byte{addrOfNode(t, a)}) }()
	wg.Wait()
	// each side sees that of the other one a moment later than its own
	var x, y *RPCConn
	eventually(t, "the same connection left on both sides", func() bool {
		as, bs := NodeConns(a, b.PeerID), NodeConns(b, a.PeerID)
		if len(as) != 1 || len(bs) != 1 {
			return false
		}
		x, y = as[0], bs[0]
		return x.SC.Conn.LocalAddr().String() == y.SC.Conn.RemoteAddr().String()
	})
	smaller := x
	if bytes.Compare([]byte(b.PeerID), []byte(a.PeerID)) < 0 {
		smaller = y
	}
	if !smaller.SC.Initiator {
		t.Fatal("the smaller peer ID did not dial the one kept (5.2)")
	}
	if v, err := NodeCall(ctx, a, b.PeerID, "echo", []any{"x"}, ConnectOptions{}); err != nil || v != "x" {
		t.Fatal("call:", v, err)
	}
}

// relayedSetup: relay R and targets with a reservation at R; returns R, the targets and the
// relay address.
func relayedSetup(t *testing.T, targets ...byte) (*RunningNode, []*RunningNode, []byte) {
	r := connNode(t, `, "relay": {"serve": true}`, 20, "", nil)
	relayAddr := "/ip4/127.0.0.1/tcp/" + r.Addresses[0][strings.LastIndex(r.Addresses[0], ":")+1:] + "/alg-relay/" + r.Peer
	var ts []*RunningNode
	for _, s := range targets {
		ts = append(ts, connNode(t, `, "relay": {"use": ["`+relayAddr+`"]}`, s, `right("node.relay.reserve"); right("node.relay.accept"); right("echo");`, nil))
	}
	return r, ts, mustMA(t, relayAddr)
}

func dialOverRelay(t *testing.T, a, b *RunningNode, ra []byte) *RPCConn {
	t.Helper()
	var c *RPCConn
	var err error
	for range 100 { // until the reservation holds
		if c, err = NodeDial(context.Background(), a, b.PeerID, [][]byte{ra}); err == nil {
			return c
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("over the relay:", err)
	return nil
}

func TestDirectWinsOverRelayed(t *testing.T) {
	ctx := context.Background()
	_, ts, ra := relayedSetup(t, 31)
	b := ts[0]
	// without hole punching by itself (VM7): the direct one comes from NodeDial here
	a := connNode(t, `, "connect": {"punch": false}`, 32, `right("node.relay.connect"); right("echo");`, nil)
	viaRelay := dialOverRelay(t, a, b, ra)
	if !RelayedConn(viaRelay) {
		t.Fatal("not relayed")
	}
	if v, err := NodeCall(ctx, a, b.PeerID, "echo", []any{"r"}, ConnectOptions{}); err != nil || v != "r" {
		t.Fatal("call:", v, err)
	}
	eventually(t, "B sees it over the relay", func() bool { return slices.ContainsFunc(NodeConns(b, a.PeerID), RelayedConn) })
	direct, err := NodeDial(ctx, a, b.PeerID, [][]byte{addrOfNode(t, b)})
	if err != nil {
		t.Fatal(err)
	}
	if c, _ := NodeConnect(ctx, a, b.PeerID, ConnectOptions{}); c != direct {
		t.Fatal("A does not prefer the direct one")
	}
	select {
	case <-RPCDone(viaRelay):
	case <-time.After(5 * time.Second):
		t.Fatal("the relayed one stays open")
	}
	viaRelay.mu.Lock()
	reason := viaRelay.recvReason
	viaRelay.mu.Unlock()
	if !viaRelay.goawaySent || reason != GoawayEnd && reason != GoawayDirect {
		t.Fatal("goaway:", viaRelay.goawaySent, reason)
	}
	eventually(t, "B keeps only the direct one", func() bool {
		cs := NodeConns(b, a.PeerID)
		return len(cs) == 1 && !RelayedConn(cs[0])
	})
	if v, err := NodeCall(ctx, a, b.PeerID, "echo", []any{"d"}, ConnectOptions{}); err != nil || v != "d" {
		t.Fatal("call:", v, err)
	}
}

func TestTwoDialsOverOneRelayConnection(t *testing.T) {
	ctx := context.Background()
	r, ts, ra := relayedSetup(t, 31, 33)
	// without hole punching by itself (VM7): the connections stay relayed
	a := connNode(t, `, "connect": {"punch": false}`, 32, `right("node.relay.connect"); right("echo");`, nil)
	c1 := dialOverRelay(t, a, ts[0], ra)
	c2 := dialOverRelay(t, a, ts[1], ra)
	for i, x := range ts {
		if v, err := NodeCall(ctx, a, x.PeerID, "echo", []any{i}, ConnectOptions{}); err != nil || v != any(int64(i)) && v != any(uint64(i)) {
			t.Fatal("call:", v, err)
		}
	}
	if n := len(NodeConns(r, a.PeerID)); n != 1 {
		t.Fatal("connections from A at the relay:", n)
	}
	if n := len(NodeConns(a, r.PeerID)); n != 1 {
		t.Fatal("connections of A to the relay:", n)
	}
	// the inner ones end: the connection to the relay, opened for them, closes too
	CloseRPC(c1)
	CloseRPC(c2)
	eventually(t, "the connection to the relay closes", func() bool { return len(NodeConns(a, r.PeerID)) == 0 })
}

func TestOverRelayOnePlaceIsEnough(t *testing.T) {
	_, ts, ra := relayedSetup(t, 31)
	other := connNode(t, `, "connect": false`, 34, `right("node.relay.connect"); right("echo");`, nil)
	dialOverRelay(t, other, ts[0], ra) // the reservation holds
	a := connNode(t, `, "connect": false, "limits": {"datalogTimeMs": 1000, "dials": 1}`, 32, `right("node.relay.connect"); right("echo");`, nil)
	// dialing the relay takes no place of its own (VM17)
	c, err := NodeConnect(context.Background(), a, ts[0].PeerID, ConnectOptions{Addrs: [][]byte{ra}})
	if err != nil {
		t.Fatal(err)
	}
	if !RelayedConn(c) {
		t.Fatal("not relayed")
	}
}

// An own dial to a relay needs no place once an attempt over the relay waits for it (4f.9, finding 5).
func TestDialToARelayNeedsNoPlaceOnceAwaited(t *testing.T) {
	ctx := context.Background()
	r, ts, ra := relayedSetup(t, 31)
	other := connNode(t, `, "connect": false`, 34, `right("node.relay.connect"); right("echo");`, nil)
	dialOverRelay(t, other, ts[0], ra) // the reservation holds
	a := connNode(t, `, "connect": false, "limits": {"datalogTimeMs": 1000, "dials": 1}`, 32, `right("node.relay.connect"); right("echo");`, nil)
	// somebody has the only place; then the way over the relay waits for it, then the dial to the relay
	release, err := AcquireDial(ctx, a.dialLimits)
	if err != nil {
		t.Fatal(err)
	}
	waiting := func(n int) func() bool {
		return func() bool {
			a.dialLimits.mu.Lock()
			defer a.dialLimits.mu.Unlock()
			return len(a.dialLimits.waiting) == n
		}
	}
	type result struct {
		c   *RPCConn
		err error
	}
	connect := func(peer PeerID, addr []byte) chan result {
		ch := make(chan result, 1)
		go func() {
			c, err := NodeConnect(ctx, a, peer, ConnectOptions{Addrs: [][]byte{addr}})
			ch <- result{c, err}
		}()
		return ch
	}
	over := connect(ts[0].PeerID, ra)
	eventually(t, "the way over the relay waits", waiting(1))
	own := connect(r.PeerID, addrOfNode(t, r))
	eventually(t, "the dial to the relay waits", waiting(2))
	start := time.Now()
	release()
	if x := <-over; x.err != nil || !RelayedConn(x.c) {
		t.Fatal("over the relay:", x.err)
	}
	if x := <-own; x.err != nil || Closed(x.c) {
		t.Fatal("the relay:", x.err)
	}
	if d := time.Since(start); d > 10*time.Second {
		t.Fatal("only at the deadline:", d)
	}
	if n := len(NodeConns(a, r.PeerID)); n != 1 || !waiting(0)() {
		t.Fatal("connections to the relay:", n)
	}
}

func TestDialedConnectionStaysOpenInClosedMode(t *testing.T) {
	// B holds no tokens: A has nothing to fetch from it; without NAT help A sends nothing
	b := connNode(t, `, "limits": {"datalogTimeMs": 1000, "admissionS": 1}`, 2, "", nil)
	a := connNode(t, `, "nat": false`, 3, `right("echo");`, nil)
	// A also polls the revocations at once, so the check holds also without VM21 here
	c, err := NodeDial(context.Background(), a, b.PeerID, [][]byte{addrOfNode(t, b)})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2500 * time.Millisecond)
	if Closed(c) {
		t.Fatal("closed after the admission deadline of 1 s")
	}
	if v, err := NodeCall(context.Background(), a, b.PeerID, "echo", []any{"late"}, ConnectOptions{}); err != nil || v != "late" {
		t.Fatal("call:", v, err)
	}
}

// node.nat.punch only with a TCP address to listen on (12.4, P1).
func TestPunchOnlyWithListener(t *testing.T) {
	ctx := context.Background()
	a := connNode(t, "", 35, `right("echo");`, nil)
	b := connNode(t, `, "listen": []`, 36, `right("echo");`, nil)
	out, err := NodeDial(ctx, b, a.PeerID, [][]byte{addrOfNode(t, a)})
	if err != nil {
		t.Fatal(err)
	}
	if v, err := InvokeName(ctx, out, "echo", []any{"x"}); v != "x" {
		t.Fatal(v, err) // admitted on both sides
	}
	in, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for c, want := range map[*RPCConn]bool{out: true, in: false} {
		m, err := RemoteManifest(ctx, c)
		if err != nil {
			t.Fatal(err)
		}
		offers := func(name string) bool { return slices.ContainsFunc(m, func(x Method) bool { return x.Name == name }) }
		if !offers("node.nat.observed") || offers("node.nat.punch") != want || offers("node.nat.sync") != want {
			t.Fatal(want, m)
		}
	}
}

// closingNode has seed byte 9 and says $goaway at once on the first closing connections; it counts
// them and the calls that ran.
func closingNode(t *testing.T, closing int32) (addr []byte, count, ran *atomic.Int32) {
	t.Helper()
	count, ran = new(atomic.Int32), new(atomic.Int32)
	var ends sync.Map // *RPCConn → does it close?
	svc, err := NewService([]ServiceMethod{{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) {
		// on a slow computer the call may come before the $goaway: then the answer is the same (PLANUNG CI29)
		closes, known := ends.Load(c.Conn)
		for ; !known; closes, known = ends.Load(c.Conn) {
			time.Sleep(time.Millisecond)
		}
		if closes == true {
			return nil, NewCallError(CodeGoingAway, "")
		}
		ran.Add(1)
		return c.Args[0], nil
	}}})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go ServeListener(ctx, ln, svc, NodeConfig{
		Accept: AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(9)}, FailureDelay: -1},
		OnConn: func(c *RPCConn) {
			closes := count.Add(1) <= closing
			if closes {
				GoawayRPC(c, GoawayDuplicate, 0, 0)
			}
			ends.Store(c, closes)
		},
	})
	return mustMA(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)), count, ran
}

// NodeCall repeats after 421 until a connection stays (QU4zzj).
func TestNodeCallRepeatsUntilAConnectionStays(t *testing.T) {
	addr, count, ran := closingNode(t, 3)
	a := connNode(t, "", 1, "", nil)
	v, err := NodeCall(context.Background(), a, PeerID(peerOf(9)), "echo", []any{"x"}, ConnectOptions{Addrs: [][]byte{addr}})
	if err != nil || v != "x" {
		t.Fatal(v, err)
	}
	if count.Load() != 4 || ran.Load() != 1 {
		t.Fatal("connections:", count.Load(), "ran:", ran.Load())
	}
}

// NodeCall ends with 421 once the deadline has passed, with pauses in between (QU4zzj).
func TestNodeCallEndsWith421AfterTheDeadline(t *testing.T) {
	addr, count, ran := closingNode(t, math.MaxInt32)
	a := connNode(t, "", 1, "", nil)
	start := time.Now()
	_, err := NodeCall(context.Background(), a, PeerID(peerOf(9)), "echo", []any{"x"}, ConnectOptions{Addrs: [][]byte{addr}, Timeout: 1500 * time.Millisecond})
	var ce *CallError
	if !errors.As(err, &ce) || ce.Code != CodeGoingAway {
		t.Fatal(err)
	}
	if d := time.Since(start); d < 1400*time.Millisecond || d > 5*time.Second {
		t.Fatal("after", d)
	}
	if n := count.Load(); n < 4 || n > 6 || ran.Load() != 0 {
		t.Fatal("connections:", n, "ran:", ran.Load())
	}
	// the caller gives up earlier
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	b := connNode(t, "", 2, "", nil)
	start = time.Now()
	if _, err := NodeCall(ctx, b, PeerID(peerOf(9)), "echo", []any{"x"}, ConnectOptions{Addrs: [][]byte{addr}}); !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 1400*time.Millisecond {
		t.Fatal(err, time.Since(start))
	}
}

// Closing connections that still count for connectionsPerPeer do not end the repeating (9.2).
func TestNodeCallRepeatsBeyondTheOwnLimit(t *testing.T) {
	addr, _, ran := closingNode(t, 3)
	a := findNode(t, 1, map[string]any{"limits": map[string]any{"datalogTimeMs": 1000, "connectionsPerPeer": 1}}, "", RunOptions{})
	v, err := NodeCall(context.Background(), a, PeerID(peerOf(9)), "echo", []any{"x"}, ConnectOptions{Addrs: [][]byte{addr}})
	if err != nil || v != "x" || ran.Load() != 1 {
		t.Fatal(v, err, ran.Load())
	}
}

// losingNode has seed byte 9 and offers safe (idempotent) and once; the first losing runs of them cut
// the connection. How "deaf": every connection ends before it answers anything, as for a caller that is
// not let in; then ran counts the connections. How "wrong": its answer to $manifest is wrong, which
// costs whoever asks the connection.
func losingNode(t *testing.T, losing int32, how string) (addr []byte, ran *atomic.Int32) {
	t.Helper()
	ran = new(atomic.Int32)
	h := func(_ context.Context, c Request) (any, error) {
		if ran.Add(1) <= losing {
			CloseRPC(c.Conn)
		}
		return c.Args[0], nil
	}
	svc, err := NewService([]ServiceMethod{
		{Name: "safe", ID: 8, Describe: map[string]any{"idempotent": true}, Handler: h},
		{Name: "once", ID: 9, Handler: h},
	})
	if err != nil {
		t.Fatal(err)
	}
	if how == "wrong" {
		svc.ManifestBytes = []byte{0x80}
	}
	var rpc RPCConfig
	if how == "deaf" {
		rpc.Access = newAccess(t, false, "", 5*time.Second) // it answers nothing before the end, on a slow computer either
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go ServeListener(ctx, ln, svc, NodeConfig{
		Accept: AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(9)}, FailureDelay: -1},
		RPC:    rpc,
		OnConn: func(c *RPCConn) {
			if how == "deaf" {
				ran.Add(1)
				CloseRPC(c)
			}
		},
	})
	return mustMA(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)), ran
}

// NodeCall repeats after 502 once, and only an idempotent method (VM16).
func TestNodeCallRepeatsIdempotentAfter502(t *testing.T) {
	call := func(a *RunningNode, addr []byte, name string) (any, error) {
		return NodeCall(context.Background(), a, PeerID(peerOf(9)), name, []any{"x"}, ConnectOptions{Addrs: [][]byte{addr}})
	}
	lost := func(err error) bool {
		var ce *CallError
		return errors.As(err, &ce) && ce.Code == CodeConnectionLost
	}
	addr, ran := losingNode(t, 1, "")
	if v, err := call(connNode(t, "", 1, "", nil), addr, "safe"); err != nil || v != "x" || ran.Load() != 2 {
		t.Fatal("safe:", v, err, ran.Load())
	}
	addr, ran = losingNode(t, 1, "")
	if _, err := call(connNode(t, "", 2, "", nil), addr, "once"); !lost(err) || ran.Load() != 1 {
		t.Fatal("once:", err, ran.Load())
	}
	// the second connection is lost too
	addr, ran = losingNode(t, math.MaxInt32, "")
	if _, err := call(connNode(t, "", 3, "", nil), addr, "safe"); !lost(err) || ran.Load() != 2 {
		t.Fatal("lost twice:", err, ran.Load())
	}
	// no answer before the loss: the peer never let this side in (8.10)
	addr, conns := losingNode(t, 0, "deaf")
	if _, err := call(connNode(t, "", 4, "", nil), addr, "safe"); !lost(err) || conns.Load() != 1 {
		t.Fatal("without an answer:", err, conns.Load())
	}
}

// A node asks for the manifest of a peer once, not once per connection (VM23).
func TestManifestOncePerNode(t *testing.T) {
	ctx := context.Background()
	a := connNode(t, "", 1, "", nil)
	for _, c := range []struct {
		losing int32
		how    string
		want   int32
	}{
		{0, "", 1},
		{0, "wrong", 1},
		// the first call of a connection is lost: repeated, though nothing has come over it before (VM16)
		{1, "wrong", 2},
	} {
		addr, ran := losingNode(t, c.losing, c.how)
		v, err := NodeCall(ctx, a, PeerID(peerOf(9)), "safe", []any{"x"}, ConnectOptions{Addrs: [][]byte{addr}})
		if err != nil || v != "x" || ran.Load() != c.want {
			t.Fatal(c, v, err, ran.Load())
		}
		conn, err := NodeConnect(ctx, a, PeerID(peerOf(9)), ConnectOptions{})
		if err != nil {
			t.Fatal(err)
		}
		CloseRPC(conn)
		<-conn.done
	}
}

// A lost connection without an answer: whether the peer had let this side in (8.10).
func TestWasLetIn(t *testing.T) {
	for _, c := range []struct {
		answered, known bool
		open            time.Duration
		want            bool
	}{
		{true, false, 10 * time.Second, true},
		{false, false, 100 * time.Millisecond, false},
		{false, false, 90 * time.Second, false},
		{false, true, 100 * time.Millisecond, true},
		{false, true, 10 * time.Second, false},
		{false, true, 60 * time.Second, false},
		{false, true, 90 * time.Second, true},
	} {
		if wasLetIn(c.answered, c.known, c.open) != c.want {
			t.Error(c)
		}
	}
}
