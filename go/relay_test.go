package alligator

// Relay (step 4b.3, PLANUNG R1–R9): a caller reaches a target through a relay node; inside
// runs a complete connection over the items of two duplex calls.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// streamCode opens a stream and returns the code it ends with.
func streamCode(t *testing.T, c *RPCConn, m string, args ...any) uint64 {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	s, err := OpenStreamName(ctx, c, m, args)
	if err != nil {
		return callCodeOf(err)
	}
	_, err = StreamRecv(ctx, s)
	return callCodeOf(err)
}

func TestCallThroughTheRelay(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, dial := loadNode(t, `, "relay": {"serve": true}`)
	// the target B (seed 31): a node without IP of its own that only serves echo
	bRel := dial(31, `right("node.relay.reserve"); right("node.relay.accept");`)
	ln, err := RelayListen(ctx, bRel, nil)
	if err != nil {
		t.Fatal(err)
	}
	svc, _ := NewService([]ServiceMethod{{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }}})
	ac := AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(31)}, FailureDelay: -1}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: ac})

	aRel := dial(32, `right("node.relay.connect");`)
	hc := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(32), Remote: PeerID(peerOf(31))}
	var sc *SecureConn
	for range 100 { // until the reservation is there
		if sc, err = RelayConnect(ctx, aRel, hc, Hello{}); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	if sc.Conn.RemoteAddr().Network() != "relay" {
		t.Fatal("no IP inside (R8)")
	}
	inner := ServeRPC(sc, nil, RPCConfig{})
	// 40 KB there and back: several items of at most 16 KiB
	big := make([]byte, 40_000)
	for i := range big {
		big[i] = byte(i)
	}
	v, err := InvokeName(ctx, inner, "echo", []any{big})
	if err != nil || !bytes.Equal(v.([]byte), big) {
		t.Fatal("echo:", err)
	}
	// graceful close works over the relay (empty item = end of a direction, R7)
	CloseRPCGracefully(inner, 2*time.Second)

	// errors (R2, R4, R5)
	if code := streamCode(t, aRel, "node.relay.connect", []byte(peerOf(33))); code != CodeUnreachable {
		t.Fatal("no reservation:", code)
	}
	if code := streamCode(t, aRel, "node.relay.connect", []byte(peerOf(32))); code != CodeBadRequest {
		t.Fatal("to oneself:", code)
	}
	if code := streamCode(t, bRel, "node.relay.accept", uint64(999)); code != CodeNotFound {
		t.Fatal("unknown conn-id:", code)
	}
	if code := streamCode(t, dial(33, `right("admin.status");`), "node.relay.connect", []byte(peerOf(31))); code != CodeForbidden {
		t.Fatal("without a right:", code)
	}
	// a second reservation replaces the first, whose listener ends (R3)
	again, err := RelayListen(ctx, bRel, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	done := make(chan error, 1)
	go func() { _, err := ln.Accept(); done <- err }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("the first reservation is still open")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the first reservation did not end")
	}
}

// First contact in profile pq over a relay (4.1, 12.3): the first connection only fetches the
// static key. Its end must not overtake HELLO_R with the key (found in 4c.9: a hard close sent
// CANCEL at once, and the relay dropped what it had not passed on yet).
func TestKeyFetchThroughTheRelay(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	hc := func(seed byte, remote PeerID) HandshakeConfig {
		return HandshakeConfig{Profile: ProfilePQ, AppKey: "test", Seed: seedOf(seed), Remote: remote, Keys: NewKeyCache(0)}
	}
	pqPeer := func(seed byte) PeerID {
		id, err := NewIdentity(seedOf(seed), ProfilePQ)
		if err != nil {
			t.Fatal(err)
		}
		return id.PeerID
	}
	serve := func(ln net.Listener, seed byte, methods []ServiceMethod) {
		svc, err := NewService(methods)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ln.Close() })
		go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: hc(seed, ""), FailureDelay: -1}})
	}
	tcp, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	serve(tcp, 30, RelayMethods()) // the relay, without checking rights
	dial := func(seed byte) *RPCConn {
		sc, err := DialHello(ctx, "tcp", tcp.Addr().String(), hc(seed, pqPeer(30)), Hello{})
		if err != nil {
			t.Fatal(err)
		}
		c := ServeRPC(sc, nil, RPCConfig{})
		t.Cleanup(func() { CloseRPC(c) })
		return c
	}
	reserved := make(chan struct{})
	ln, err := RelayListen(ctx, dial(31), func() { close(reserved) })
	if err != nil {
		t.Fatal(err)
	}
	serve(ln, 31, nil)
	<-reserved
	aRel := dial(32)
	for i := range 5 { // each time with an empty key cache
		sc, err := RelayConnect(ctx, aRel, hc(32, pqPeer(31)), Hello{})
		if err != nil {
			t.Fatalf("first contact %d: %v", i, err)
		}
		sc.Conn.Close()
	}
}

func TestRelayOffByDefault(t *testing.T) {
	_, dial := loadNode(t, "")
	c := dial(31, `right("node.relay.reserve");`)
	if code := streamCode(t, c, "node.relay.reserve"); code != CodeNotFound {
		t.Fatal(code)
	}
}

func TestNodeReachableOnlyThroughItsRelay(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	r, _ := loadNode(t, `, "relay": {"serve": true}`)
	relayAddr := "/ip4/127.0.0.1/tcp/" + r.Addresses[0][strings.LastIndex(r.Addresses[0], ":")+1:] + "/alg-relay/" + r.Peer
	// B (seed 31) holds a reservation; its token for the relay lies in held/ (U4)
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := nodeDir(t, `, "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["`+RootIDText(rootID)+`"], "limits": {"datalogTimeMs": 1000}, "relay": {"use": ["`+relayAddr+`"]}`, "")
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat("1f", 32)+"\n"), 0o600)
	if err := saveHeld(HeldDir(filepath.Join(dir, "node.json")), nodeToken(t, seedOf(7), peerOf(31), `right("node.relay.reserve"); right("node.relay.accept");`)); err != nil {
		t.Fatal(err)
	}
	b, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(b) })
	// A dials only the relay address; its token is good at the relay and at B
	tokens := []TokenBundle{nodeToken(t, seedOf(7), peerOf(32), `right("node.relay.connect"); right("echo"); right("admin.status"); right("admin.peers");`)}
	hc := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(32), Remote: b.PeerID}
	ra, _ := ParseMultiaddr(relayAddr)
	var sc *SecureConn
	for range 50 { // until the reservation holds
		if sc, err = DialAddrsWith(ctx, [][]byte{ra}, hc, Hello{TokenRefs: TokenRefsOf(tokens)}, DialOptions{Tokens: tokens}); err == nil {
			break
		}
		time.Sleep(300 * time.Millisecond) // the relay refuses an IP above ten a second
	}
	if err != nil {
		t.Fatal("over the relay:", err)
	}
	inner := ServeRPC(sc, nil, RPCConfig{Tokens: tokens})
	if v, err := InvokeName(ctx, inner, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal("echo:", v, err)
	}
	// admin.status: the relay is reserved, its address is in the record (U6, U8)
	st, err := InvokeName(ctx, inner, "admin.status", nil)
	if err != nil {
		t.Fatal(err)
	}
	relays, _ := get1(st, "relays").([]any)
	if len(relays) != 1 || get1(relays[0], "address") != relayAddr || get1(relays[0], "reserved") != true {
		t.Fatal("relays:", relays)
	}
	if addrs, _ := get1(st, "addresses").([]any); !slices.Contains(addrs, any(relayAddr)) {
		t.Fatal("addresses:", addrs)
	}
	// admin.peers: A came in over the relay (U5), B's own connection to the relay goes out
	s, err := OpenStreamName(ctx, inner, "admin.peers", []any{false})
	if err != nil {
		t.Fatal(err)
	}
	in, out := false, false
	for {
		p, err := StreamRecv(ctx, s)
		if err != nil {
			break
		}
		in = in || get1(p, "direction") == "in" && get1(p, "address") == "relay"
		out = out || get1(p, "direction") == "out"
	}
	if !in || !out {
		t.Fatal("peers: in over relay", in, "out", out)
	}
	CloseRPCGracefully(inner, 2*time.Second)
}

// heldNode runs a node with seed byte seed and an own token in held/ (U4).
func heldNode(t *testing.T, extra string, seed byte, code string) *RunningNode {
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := nodeDir(t, `, "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["`+RootIDText(rootID)+`"], "limits": {"datalogTimeMs": 1000}`+extra, "")
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat(fmt.Sprintf("%02x", seed), 32)+"\n"), 0o600)
	if err := saveHeld(HeldDir(filepath.Join(dir, "node.json")), nodeToken(t, seedOf(7), peerOf(seed), code)); err != nil {
		t.Fatal(err)
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "slow", ID: 9, Handler: func(context.Context, Request) (any, error) { time.Sleep(time.Second); return "done", nil }},
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	return n
}

// Hole punching (12.4, PLANUNG P1–P9): A and B know each other only over the relay; after
// HolePunch A has a direct TCP connection to B and the relayed one closes.
func TestHolePunchGivesADirectConnection(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	r, _ := loadNode(t, `, "relay": {"serve": true}`)
	relayAddr := "/ip4/127.0.0.1/tcp/" + r.Addresses[0][strings.LastIndex(r.Addresses[0], ":")+1:] + "/alg-relay/" + r.Peer
	b := heldNode(t, `, "relay": {"use": ["`+relayAddr+`"]}`, 31, `right("node.relay.reserve"); right("node.relay.accept");`)
	code := `right("node.relay.connect"); right("echo"); right("slow");`
	// hole punching by hand here (HolePunch), not by the manager (VM7)
	a := heldNode(t, `, "connect": {"punch": false}`, 32, code)
	// A dials as a node, with its own tokens from held/ (D4)
	ra, _ := ParseMultiaddr(relayAddr)
	var relayed *RPCConn
	var err error
	for range 50 {
		if relayed, err = NodeDial(ctx, a, b.PeerID, [][]byte{ra}); err == nil {
			break
		}
		time.Sleep(300 * time.Millisecond) // the relay refuses an IP above ten a second
	}
	if err != nil {
		t.Fatal("over the relay:", err)
	}
	// node.nat.sync without a right: B dials the candidate it got (finding in 4b.6)
	probe, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Close()
	pa := mustMA(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(probe.Addr().(*net.TCPAddr).Port))
	if _, err := InvokeName(ctx, relayed, "node.nat.punch", []any{[]any{pa}}); err != nil {
		t.Fatal("punch:", err)
	}
	if err := Notify(ctx, relayed, "node.nat.sync"); err != nil {
		t.Fatal(err)
	}
	got := make(chan error, 1)
	go func() {
		c, err := probe.Accept()
		if err == nil {
			c.Close()
		}
		got <- err
	}()
	select {
	case err := <-got:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("B did not dial after node.nat.sync")
	}
	// a call that runs over the relay meanwhile still gets its answer (12.4; finding of 4c.9)
	slow := make(chan error, 1)
	go func() { _, err := InvokeName(ctx, relayed, "slow", nil); slow <- err }()
	time.Sleep(50 * time.Millisecond)
	direct, err := HolePunch(ctx, a, relayed)
	if err != nil {
		t.Fatal("hole punch:", err)
	}
	if _, ok := directRemote(direct); !ok || direct.SC.RemotePeerID != b.PeerID {
		t.Fatal("not direct to B:", direct.SC.Conn.RemoteAddr())
	}
	if v, err := InvokeName(ctx, direct, "echo", []any{"direct"}); err != nil || v != "direct" {
		t.Fatal("echo:", v, err)
	}
	if err := <-slow; err != nil {
		t.Fatal("the call over the relay:", err)
	}
	select { // the relayed connection is closed gently (P7): at once, nothing is open on it
	case <-RPCDone(relayed):
	case <-time.After(2 * time.Second):
		t.Fatal("relayed connection still open")
	}
	CloseRPC(direct)
}

// node.nat.punch only over a relay (P1), with checked candidates (P3).
func TestHolePunchRules(t *testing.T) {
	_, dial := loadNode(t, "")
	c := dial(33, `right("echo");`)
	arg := []any{[]any{mustMA(t, "/ip4/127.0.0.1/tcp/4100")}}
	if _, err := InvokeName(context.Background(), c, "node.nat.punch", arg); !isCode(err, CodeForbidden) {
		t.Fatal("over TCP:", err)
	}
	lo := netip.MustParseAddrPort("127.0.0.1:4100")
	anyAddr := netip.MustParseAddrPort("0.0.0.0:4100")
	pub := netip.MustParseAddr("203.0.113.7")
	if got := PunchCandidates([]netip.AddrPort{lo}, []netip.Addr{pub}); !slices.Equal(got, []netip.AddrPort{lo, netip.MustParseAddrPort("203.0.113.7:4100")}) {
		t.Fatal("candidates:", got)
	}
	list := func(ts ...string) []any {
		out := []any{}
		for _, x := range ts {
			out = append(out, mustMA(t, x))
		}
		return out
	}
	check := func(v any, listen netip.AddrPort, want []netip.AddrPort, wantOK bool) {
		t.Helper()
		got, ok := punchTargets(v, punchAddrs{tcp: []netip.AddrPort{listen}}, false)
		if ok != wantOK || ok && !slices.Equal(got.tcp, want) {
			t.Fatal("targets:", v, got, ok)
		}
	}
	// loopback only when the node itself listens only on loopback
	check(list("/ip4/127.0.0.1/tcp/1"), anyAddr, []netip.AddrPort{}, true)
	check(list("/ip4/127.0.0.1/tcp/1"), lo, []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:1")}, true)
	// multicast, link-local, port 0 are left out; dns, an empty list, 9 entries are wrong
	check(list("/ip4/224.0.0.1/tcp/1", "/ip6/fe80::1/tcp/1", "/ip4/203.0.113.7/tcp/0"), anyAddr, []netip.AddrPort{}, true)
	check(list("/dns4/example.org/tcp/1"), anyAddr, nil, false)
	check(list(), anyAddr, nil, false)
	nine := []string{}
	for range 9 {
		nine = append(nine, "/ip4/1.2.3.4/tcp/1")
	}
	check(list(nine...), anyAddr, nil, false)
}

func mustMA(t *testing.T, s string) []byte {
	t.Helper()
	b, err := ParseMultiaddr(s)
	if err != nil {
		t.Fatal(s, err)
	}
	return b
}

func isCode(err error, code uint64) bool {
	var ce *CallError
	return errors.As(err, &ce) && ce.Code == code
}

func TestRelayAddresses(t *testing.T) {
	relay := PeerIDText(PeerID(peerOf(31)))
	ra := mustMa(t, "/dns4/relay.example.org/tcp/443/alg-relay/"+relay)
	base, id, ok := RelayBase(ra)
	if text, _ := MultiaddrText(base); !ok || text != "/dns4/relay.example.org/tcp/443" || PeerIDText(id) != relay {
		t.Fatal(text, ok)
	}
	if _, _, ok := RelayBase(mustMa(t, "/ip4/1.2.3.4/alg-relay/"+relay)); ok {
		t.Fatal("a relay address without tcp")
	}
}

func get1(v any, k string) any {
	x, _ := mapGet(v, k)
	return x
}
