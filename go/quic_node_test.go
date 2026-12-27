package alligator

// Nodes over QUIC (SPEC 3.2, 11.4, 12.1): "listen", "connect", the race against TCP, UDP that is blocked,
// one port with the DHT, relays, and the end of a node.

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"
)

// quicListenNode listens over TCP and QUIC on 127.0.0.1 and takes everybody with the token.
func quicListenNode(t *testing.T, seed byte, entries map[string]any) *RunningNode {
	t.Helper()
	all := map[string]any{"listen": []string{"/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/udp/0/quic-v1"}}
	for k, v := range entries {
		all[k] = v
	}
	return findNode(t, seed, all, `right("echo"); right_prefix("admin."); right_prefix("node.");`, RunOptions{DialLoopback: true})
}

func tcpAddrOf(t *testing.T, n *RunningNode) []byte {
	return SocketMultiaddr(netip.MustParseAddrPort(n.Addresses[0]))
}

func quicAddrOf(t *testing.T, n *RunningNode) []byte {
	return quicMultiaddr(netip.MustParseAddrPort(n.QUIC[0]))
}

// silentUDP is a UDP port that never answers, as behind a firewall that drops UDP.
func silentUDP(t *testing.T) []byte {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return quicMultiaddr(c.LocalAddr().(*net.UDPAddr).AddrPort())
}

func connectVia(t *testing.T, n *RunningNode, peer PeerID, addrs ...[]byte) (*RPCConn, time.Duration) {
	t.Helper()
	t0 := time.Now()
	c, err := NodeConnect(context.Background(), n, peer, ConnectOptions{Addrs: addrs})
	if err != nil {
		t.Fatal(err)
	}
	return c, time.Since(t0)
}

func echoOver(t *testing.T, c *RPCConn) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if v, err := InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal(v, err)
	}
}

func TestQUICNodes(t *testing.T) {
	a, b := quicListenNode(t, 1, nil), quicListenNode(t, 2, map[string]any{"listen": []string{}})
	if len(a.QUIC) != 1 || len(b.QUIC) != 0 {
		t.Fatal(a.QUIC, b.QUIC)
	}
	// both ways to the same IP address: QUIC begins, whatever the order of the hints
	c, _ := connectVia(t, b, a.PeerID, tcpAddrOf(t, a), quicAddrOf(t, a))
	if TransportOf(c) != "quic" {
		t.Fatal(TransportOf(c))
	}
	echoOver(t, c)
	for _, n := range []*RunningNode{a, b} {
		n.Admin.mu.Lock()
		v := PeerValue(n.Admin.conns[0], 0)
		n.Admin.mu.Unlock()
		if v["transport"] != "quic" || v["via"] != "direct" {
			t.Fatal(v)
		}
	}
	// the other side names the address over UDP
	v, err := AskObserved(context.Background(), c)
	if at, ok := v.([]byte); err != nil || !ok || !isQUICAddr(at) {
		t.Fatal(v, err)
	}
	// a node that dials keeps one port for it
	b.quic.mu.Lock()
	defer b.quic.mu.Unlock()
	if len(b.quic.dial) != 1 {
		t.Fatal(b.quic.dial)
	}
}

func TestQUICOnly(t *testing.T) {
	a := quicListenNode(t, 1, map[string]any{"listen": []string{"/ip4/127.0.0.1/udp/0/quic-v1"}})
	b := quicListenNode(t, 2, nil)
	c, _ := connectVia(t, b, a.PeerID, quicAddrOf(t, a))
	echoOver(t, c)
	// it dials from the port it listens on
	if at := c.SC.Conn.LocalAddr().String(); at != b.QUIC[0] {
		t.Fatal(at, b.QUIC)
	}
	// invitations name it, too
	if got := addrTexts(t, a.Admin.InviteCandidates()); !slices.Equal(got, addrTexts(t, [][]byte{quicAddrOf(t, a)})) {
		t.Fatal(got)
	}
}

func TestQUICSwitchedOff(t *testing.T) {
	a := quicListenNode(t, 1, nil)
	b := quicListenNode(t, 2, map[string]any{"connect": map[string]any{"quic": false}})
	c, _ := connectVia(t, b, a.PeerID, quicAddrOf(t, a), tcpAddrOf(t, a))
	if TransportOf(c) != "tcp" {
		t.Fatal(TransportOf(c))
	}
	d := quicListenNode(t, 3, map[string]any{"connect": map[string]any{"quic": false}})
	if _, err := NodeConnect(context.Background(), d, a.PeerID, ConnectOptions{Addrs: [][]byte{quicAddrOf(t, a)}}); err == nil || !strings.Contains(err.Error(), "not dialable") {
		t.Fatal(err)
	}
	// "connect": false only means that the node does not search
	e := quicListenNode(t, 4, map[string]any{"connect": false})
	if c, _ := connectVia(t, e, a.PeerID, quicAddrOf(t, a)); TransportOf(c) != "quic" {
		t.Fatal(TransportOf(c))
	}
}

// UDP is blocked: TCP wins, 250 ms later at most, and begins the next time.
func TestQUICBlocked(t *testing.T) {
	a := quicListenNode(t, 1, map[string]any{"listen": []string{"/ip4/127.0.0.1/tcp/0"}})
	b := quicListenNode(t, 2, nil)
	addrs := [][]byte{silentUDP(t), tcpAddrOf(t, a)}
	c, d := connectVia(t, b, a.PeerID, addrs...)
	if TransportOf(c) != "tcp" || d < HappyEyeballsDelay || d > 5*time.Second {
		t.Fatal(TransportOf(c), d)
	}
	if !managerTCPFirst(b.mgr, a.PeerID) {
		t.Fatal("QUIC would begin again")
	}
	if got, ok := managerAttempts(b.mgr, a.PeerID); !ok || got.tcpUntil.IsZero() {
		t.Fatal("access (13.4) does not name it")
	}
	CloseRPC(c)
	for until := time.Now().Add(5 * time.Second); PoolPeek(b.mgr.pool, a.PeerID) != nil && time.Now().Before(until); {
		time.Sleep(5 * time.Millisecond)
	}
	var started []string
	q := NewDialQueue(nil)
	q.quic = quicDialing(b, a.PeerID)
	QueueAdd(q, addrs, true)
	for _, x := range drainQueue(q) {
		started = append(started, addrTexts(t, [][]byte{x})[0])
	}
	if !strings.Contains(started[0], "/tcp/") {
		t.Fatal(started)
	}
	if c, _ := connectVia(t, b, a.PeerID, addrs...); TransportOf(c) != "tcp" {
		t.Fatal(TransportOf(c))
	}
	// another network: QUIC begins again
	managerNetChanged(b.mgr)
	if managerTCPFirst(b.mgr, a.PeerID) {
		t.Fatal("still TCP first")
	}
	// and so it does after 30 minutes
	managerQUICBlocked(b.mgr, a.PeerID)
	now := time.Now()
	b.mgr.now = func() time.Time { return now.Add(TCPFirstFor) }
	if managerTCPFirst(b.mgr, a.PeerID) {
		t.Fatal("longer than 30 minutes")
	}
	sweepTCPFirst(b.mgr)
	if len(b.mgr.tcpFirst) != 0 {
		t.Fatal("not forgotten")
	}
}

func TestQUICOrderInTheQueue(t *testing.T) {
	all := []string{"/ip4/203.0.113.1/tcp/1", "/ip4/203.0.113.2/tcp/1", "/ip4/203.0.113.1/udp/1/quic-v1", "/ip4/203.0.113.3/udp/1/quic-v1", "/ip4/203.0.113.3/tcp/1/ws"}
	for _, x := range []struct {
		tcpFirst bool
		want     []int
	}{{false, []int{2, 0, 1, 3, 4}}, {true, []int{0, 1, 2, 4, 3}}} {
		var addrs [][]byte
		var want []string
		for _, s := range all {
			addrs = append(addrs, mustMA(t, s))
		}
		for _, i := range x.want {
			want = append(want, all[i])
		}
		for _, hint := range []bool{false, true} {
			q := NewDialQueue(nil)
			q.quic = &QUICDialing{TCPFirst: x.tcpFirst}
			QueueAdd(q, addrs, hint)
			if got := addrTexts(t, drainQueue(q)); !slices.Equal(got, want) {
				t.Fatal(x.tcpFirst, hint, got)
			}
		}
	}
}

// A proxy takes only TCP: the node does not go past it.
func TestQUICNotPastAProxy(t *testing.T) {
	opts := DialOptions{QUIC: &QUICDialing{}, Proxy: "http://proxy.example:3128"}
	for text, want := range map[string]bool{"/ip4/203.0.113.1/udp/1/quic-v1": false, "/ip4/127.0.0.1/udp/1/quic-v1": true, "/ip4/203.0.113.1/tcp/1": true} {
		if err := dialFault(mustMA(t, text), opts); (err == nil) != want {
			t.Fatal(text, err)
		}
	}
	if err := dialFault(relayAddrOf(t, "/ip4/203.0.113.1/udp/1/quic-v1", 21), opts); err == nil {
		t.Fatal("over a relay")
	}
}

// QUIC and the DHT share one port, also when the DHT names none; found over the DHT, called over QUIC.
func TestQUICAndDHTOnOnePort(t *testing.T) {
	node := func(seed byte, dht map[string]any) (*RunningNode, int) {
		port := dhtFreePort(t)
		at := []string{"/ip4/127.0.0.1/tcp/0", fmt.Sprintf("/ip4/127.0.0.1/udp/%d/quic-v1", port)}
		return findNode(t, seed, map[string]any{"listen": at, "announce": at[1:], "connect": map[string]any{"lookup": false}, "dht": dht},
			`right("echo");`, RunOptions{DialLoopback: true, DHTTest: DHTTest{Tick: 50 * time.Millisecond}}), port
	}
	a, port := node(1, map[string]any{"mode": "server"})
	if a.DHTPort != port || a.DHTPortTaken != 0 {
		t.Fatal(a.DHTPort, a.DHTPortTaken, port)
	}
	boot := map[string]any{"mode": "server", "bootstrap": []string{fmt.Sprintf("/ip4/127.0.0.1/udp/%d", port)}}
	b, _ := node(2, boot)
	c, _ := node(3, boot)
	dhtUntil(t, "B is published", func() bool { return dhtNodeLookup(t, a, b.PeerID) != "none" })
	// C has just started: it may not have heard from A yet
	dhtUntil(t, "C finds B", func() bool { return dhtNodeLookup(t, c, b.PeerID) != "none" })
	conn, _ := connectVia(t, c, b.PeerID)
	if TransportOf(conn) != "quic" {
		t.Fatal(TransportOf(conn))
	}
	echoOver(t, conn)
	// the port belongs to QUIC: without the DHT the connection goes on
	CloseNodeDHT(b.dht)
	echoOver(t, conn)
}

// A relay with an address for QUIC and one for TCP holds one reservation, also while UDP is blocked.
func TestQUICRelay(t *testing.T) {
	ctx := context.Background()
	r := quicListenNode(t, 1, map[string]any{"relay": map[string]any{"serve": true}})
	over := func(base []byte) string { return addrTexts(t, [][]byte{base})[0] + "/alg-relay/" + r.Peer }
	for seed, x := range map[byte]struct {
		quic []byte
		want string
	}{21: {quicAddrOf(t, r), "quic"}, 31: {silentUDP(t), "tcp"}} {
		use := []string{over(tcpAddrOf(t, r)), over(x.quic)}
		b := findNode(t, seed, map[string]any{"listen": []string{}, "relay": map[string]any{"use": use}}, `right("node.relay.reserve"); right("node.relay.accept");`, RunOptions{DialLoopback: true})
		dhtUntil(t, "B has a reservation", func() bool { return slices.Equal(b.Admin.Reserved(), []bool{true, true}) })
		toRelay := PoolPeek(b.mgr.pool, r.PeerID)
		if TransportOf(toRelay) != x.want {
			t.Fatal(TransportOf(toRelay), x.want)
		}
		a := findNode(t, seed+1, map[string]any{"listen": []string{}}, `right("node.relay.connect"); right("echo");`, RunOptions{DialLoopback: true})
		c, d := connectVia(t, a, b.PeerID, mustMA(t, use[0]), mustMA(t, use[1]))
		if TransportOf(c) != "relay" || d > 5*time.Second {
			t.Fatal(TransportOf(c), d)
		}
		if v, err := InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
			t.Fatal(v, err)
		}
		if got := TransportOf(PoolPeek(a.mgr.pool, r.PeerID)); got != x.want {
			t.Fatal(got, x.want)
		}
		// one reservation, which nobody replaces
		time.Sleep(300 * time.Millisecond)
		if n := len(PoolAll(b.mgr.pool)); n != 2 || !slices.Equal(b.Admin.Reserved(), []bool{true, true}) {
			t.Fatal(n, b.Admin.Reserved())
		}
	}
}

// The limits of 9.2 count TCP and QUIC together.
func TestQUICLimitsTogetherWithTCP(t *testing.T) {
	a := quicListenNode(t, 1, map[string]any{"limits": map[string]any{"datalogTimeMs": 1000, "connectionsPerIp": 1}})
	b, c := quicListenNode(t, 2, nil), quicListenNode(t, 3, nil)
	conn, _ := connectVia(t, b, a.PeerID, quicAddrOf(t, a))
	echoOver(t, conn)
	for _, at := range [][]byte{quicAddrOf(t, a), tcpAddrOf(t, a)} {
		if _, err := NodeDial(context.Background(), c, a.PeerID, [][]byte{at}); err == nil {
			t.Fatal("a second connection from this address")
		}
	}
	CloseRPC(conn)
	dhtUntil(t, "there is room again", func() bool {
		_, err := NodeDial(context.Background(), c, a.PeerID, [][]byte{quicAddrOf(t, a)})
		return err == nil
	})
}

// The end of a node: the other side learns of it at once, and the port is free.
func TestQUICNodeEnds(t *testing.T) {
	a, b := quicListenNode(t, 1, nil), quicListenNode(t, 2, nil)
	c, _ := connectVia(t, b, a.PeerID, quicAddrOf(t, a))
	echoOver(t, c)
	at := a.quic.listen[0].Addr
	t0 := time.Now()
	CloseNode(a)
	if d := time.Since(t0); d > 3*time.Second {
		t.Fatal(d)
	}
	select {
	case <-RPCDone(c):
	case <-time.After(2 * time.Second):
		t.Fatal("B does not know that A has ended")
	}
	s, err := net.ListenUDP("udp4", at)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
}

// A node that breaks off and starts again tells the others that their connections are over (RFC 9000
// 10.3); without its seed they would notice after 60 s.
func TestQUICRestart(t *testing.T) {
	for _, seed := range [][]byte{seedOf(1), nil} {
		open := func(addr string) *QUICEndpoint {
			e, err := OpenQUIC(QUICOptions{Addr: addr, Listen: true, Seed: seed})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { CloseQUICEndpoint(e) })
			return e
		}
		from, to := openTestQUIC(t, QUICOptions{}), open("127.0.0.1:0")
		c, _ := quicPair(t, from, to, ProfileClassic)
		to.socket.Close() // as after kill -9: no word to anybody
		again := open(to.Addr.String())
		over := false
		for range 20 {
			Send(c.Control, []byte("are you there?"))
			time.Sleep(50 * time.Millisecond)
			over = over || QUICClosed(c)
		}
		if over != (seed != nil) {
			t.Fatalf("seed %v, over %v, at %v", seed != nil, over, again.Addr)
		}
	}
}
