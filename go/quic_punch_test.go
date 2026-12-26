package alligator

// Hole punching over QUIC (SPEC 12.4, PLANUNG QU4i), checks of the own QUIC address (12.2) and what a
// network change does to a connection over QUIC (12.1, QU4j). Real routers: interop/docker-nat.ts.

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

// punchPair: B is reachable through a relay, A has dialed it there; neither punches by itself.
func punchPair(t *testing.T, a, b map[string]any) (na, nb *RunningNode, relayed *RPCConn) {
	t.Helper()
	r := quicListenNode(t, 1, map[string]any{"relay": map[string]any{"serve": true}})
	use := addrTexts(t, [][]byte{quicAddrOf(t, r), tcpAddrOf(t, r)})
	hints := make([][]byte, len(use))
	for i := range use {
		use[i] += "/alg-relay/" + r.Peer
		hints[i] = mustMA(t, use[i])
	}
	with := func(own, more map[string]any) map[string]any {
		for k, v := range own {
			more[k] = v
		}
		return more
	}
	nb = quicListenNode(t, 2, with(b, map[string]any{"relay": map[string]any{"use": use}}))
	dhtUntil(t, "B has a reservation", func() bool { return slices.Equal(nb.Admin.Reserved(), []bool{true, true}) })
	na = quicListenNode(t, 3, with(a, map[string]any{"connect": map[string]any{"punch": false}}))
	relayed, err := NodeDial(context.Background(), na, nb.PeerID, hints)
	if err != nil {
		t.Fatal(err)
	}
	return na, nb, relayed
}

func TestPunchOverQUIC(t *testing.T) {
	onlyTCP := map[string]any{"listen": []string{"/ip4/127.0.0.1/tcp/0"}}
	onlyQUIC := map[string]any{"listen": []string{"/ip4/127.0.0.1/udp/0/quic-v1"}}
	noQUIC := map[string]any{"connect": map[string]any{"quic": false, "punch": false}}
	for _, x := range []struct {
		name string
		a, b map[string]any
		want string
	}{
		{"both", nil, nil, "quic"},
		{"only QUIC", onlyQUIC, onlyQUIC, "quic"},
		{"A without QUIC", onlyTCP, nil, "tcp"},
		{"B without QUIC", nil, onlyTCP, "tcp"},
		{"B does not know the addresses", nil, noQUIC, "tcp"},
		{"A does not dial over QUIC", noQUIC, nil, "tcp"},
	} {
		t.Run(x.name, func(t *testing.T) {
			a, b, relayed := punchPair(t, x.a, x.b)
			c, err := HolePunch(context.Background(), a, relayed)
			if err != nil {
				t.Fatal(err)
			}
			if TransportOf(c) != x.want || c.Peer != b.PeerID {
				t.Fatal(TransportOf(c), "want", x.want)
			}
			echoOver(t, c)
			if x.want == "quic" {
				// both sides use the port they listen at, which the routers know
				at := netip.MustParseAddrPort(a.QUIC[0]).Port()
				if in := liveConns(b, a.PeerID); len(in) == 0 || !slices.ContainsFunc(in, func(c *RPCConn) bool {
					from, ok := directRemote(c)
					return ok && from.Port() == at
				}) {
					t.Fatal("not from the port A listens at")
				}
			}
		})
	}
}

// Nothing gets through over UDP: TCP follows in the same attempt.
func TestPunchFallsBackToTCP(t *testing.T) {
	a, b, relayed := punchPair(t, nil, nil)
	silent, _ := quicTarget(silentUDP(t))
	b.punch.mu.Lock() // B names an address where nothing gets through
	b.punch.listen.quic = []netip.AddrPort{silent}
	b.punch.mu.Unlock()
	t0 := time.Now()
	c, err := HolePunch(context.Background(), a, relayed)
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); TransportOf(c) != "tcp" || d < PunchTCPAfter || d > PunchTimeout {
		t.Fatal(TransportOf(c), d)
	}
}

// What B sends to a candidate of A after node.nat.sync: small packets that are not QUIC, from the port at
// which it listens, and none any more once A is there.
func TestPunchOpens(t *testing.T) {
	a, b, relayed := punchPair(t, nil, nil)
	s, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	v, err := InvokeName(ctx, relayed, "node.nat.punch", []any{[]any{quicMultiaddr(s.LocalAddr().(*net.UDPAddr).AddrPort())}})
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := punchTargets(v, a.punch.listen, true); !ok || len(got.quic) != 1 || got.quic[0].String() != b.QUIC[0] || len(got.tcp) != 1 {
		t.Fatal("the answer:", got, ok)
	}
	if err := Notify(ctx, relayed, "node.nat.sync"); err != nil {
		t.Fatal(err)
	}
	read := func(d time.Duration) (int, []byte, string) {
		p := make([]byte, 2000)
		s.SetReadDeadline(time.Now().Add(d))
		n, from, err := s.ReadFromUDPAddrPort(p)
		if err != nil {
			return 0, nil, err.Error()
		}
		return n, p[:n], unmapped(from).String()
	}
	for range 2 {
		n, p, from := read(3 * time.Second)
		if n != 16 || p[0]&0xc0 != 0 || from != b.QUIC[0] {
			t.Fatal(n, p, from)
		}
	}
	if c, err := HolePunch(ctx, a, relayed); err != nil || TransportOf(c) != "quic" {
		t.Fatal(err)
	}
	time.Sleep(2 * PunchOpenEvery)
	for n := 1; n > 0; { // what has arrived until now
		n, _, _ = read(10 * time.Millisecond)
	}
	if n, _, _ := read(3 * PunchOpenEvery); n != 0 {
		t.Fatal("B still sends")
	}
}

func TestPunchCandidatesForQUIC(t *testing.T) {
	ap, ip := netip.MustParseAddrPort, netip.MustParseAddr
	list := func(texts ...string) []any {
		var out []any
		for _, x := range texts {
			out = append(out, mustMA(t, x))
		}
		return out
	}
	many := func(n int, format string) []string {
		var out []string
		for i := range n {
			out = append(out, fmt.Sprintf(format, i+1))
		}
		return out
	}
	listen := punchAddrs{tcp: []netip.AddrPort{ap("192.0.2.9:4100")}, quic: []netip.AddrPort{ap("192.0.2.9:4200")}}
	seen := punchSeen{ips: []netip.Addr{ip("203.0.113.7")}, quic: []netip.AddrPort{ap("203.0.113.7:61000")}}
	want := list("/ip4/203.0.113.7/udp/61000/quic-v1", "/ip4/192.0.2.9/udp/4200/quic-v1", "/ip4/203.0.113.7/udp/4200/quic-v1",
		"/ip4/192.0.2.9/tcp/4100", "/ip4/203.0.113.7/tcp/4100")
	if got := punchValue(punchOwn(listen, seen, true)); !reflect.DeepEqual(got, want) {
		t.Fatal(addrTexts(t, anyBytes(got)))
	}
	if got := punchValue(punchOwn(listen, seen, false)); !reflect.DeepEqual(got, want[3:]) {
		t.Fatal("for a node without QUIC:", addrTexts(t, anyBytes(got)))
	}
	tcp8, quic8 := many(8, "/ip4/203.0.113.%d/tcp/1"), many(8, "/ip4/203.0.113.%d/udp/1/quic-v1")
	for _, x := range []struct {
		texts     []string
		quic, ok  bool
		tcp, over int
	}{
		{slices.Concat(tcp8, quic8), true, true, 8, 8},
		{slices.Concat(tcp8, []string{"/ip4/203.0.113.9/tcp/1"}), true, false, 0, 0},
		{slices.Concat(quic8, []string{"/ip4/203.0.113.9/udp/1/quic-v1"}), true, false, 0, 0},
		{quic8[:1], false, false, 0, 0}, // as a node without QUIC answers: 400
		{[]string{"/ip4/203.0.113.1/udp/1"}, true, false, 0, 0},
		{[]string{"/dns4/example.org/udp/1/quic-v1"}, true, false, 0, 0},
		// loopback only if the node listens nowhere else, with TCP and QUIC
		{[]string{"/ip4/127.0.0.1/tcp/1", "/ip4/127.0.0.1/udp/1/quic-v1"}, true, true, 0, 0},
	} {
		listen := punchAddrs{tcp: []netip.AddrPort{ap("127.0.0.1:1")}, quic: []netip.AddrPort{ap("0.0.0.0:1")}}
		got, ok := punchTargets(list(x.texts...), listen, x.quic)
		if ok != x.ok || ok && (len(got.tcp) != x.tcp || len(got.quic) != x.over) {
			t.Fatal(x.texts, ok, got)
		}
	}
}

func anyBytes(v []any) [][]byte {
	var out [][]byte
	for _, x := range v {
		out = append(out, x.([]byte))
	}
	return out
}

// node.nat.dialback for QUIC: from another port than that of the open connection.
func TestDialbackOverQUIC(t *testing.T) {
	a, h := quicListenNode(t, 1, nil), quicListenNode(t, 2, nil)
	tcpOnly := quicListenNode(t, 3, map[string]any{"connect": map[string]any{"quic": false}})
	ctx := context.Background()
	c, _ := connectVia(t, a, h.PeerID, quicAddrOf(t, h))
	ask := func(c *RPCConn, ma []byte) any {
		v, err := InvokeName(ctx, c, "node.nat.dialback", []any{ma})
		if err != nil {
			return err.(*CallError).Code
		}
		return v
	}
	before := len(NodeConns(a, h.PeerID))
	if got := ask(c, quicAddrOf(t, a)); got != true {
		t.Fatal("reachable:", got)
	}
	if got := ask(c, quicAddrOf(t, a)); got != uint64(CodeTooMany) {
		t.Fatal("again:", got)
	}
	if got := ask(c, silentUDP(t)); got != false {
		t.Fatal("not reachable:", got)
	}
	if got := ask(c, mustMA(t, "/ip4/203.0.113.1/udp/1/quic-v1")); got != uint64(CodeForbidden) {
		t.Fatal("another IP:", got)
	}
	if after := len(NodeConns(a, h.PeerID)); after != before || Closed(c) {
		t.Fatal("the probe took the place of the connection:", before, after)
	}
	d, _ := connectVia(t, a, tcpOnly.PeerID, tcpAddrOf(t, tcpOnly))
	if got := ask(d, quicAddrOf(t, a)); got != uint64(CodeBadRequest) {
		t.Fatal("a node that does not dial over QUIC:", got)
	}
}

// Only TCP makes a node public (12.2), and only helpers with QUIC are asked for QUIC.
func TestReachOverQUIC(t *testing.T) {
	m := func(s string) []byte { return mustMA(t, s) }
	listen := []netip.AddrPort{netip.MustParseAddrPort("0.0.0.0:4001")}
	quic := []netip.AddrPort{netip.MustParseAddrPort("0.0.0.0:4002"), netip.MustParseAddrPort("[::]:4003")}
	record := [][]byte{m("/ip4/203.0.113.5/udp/4002/quic-v1"), m("/ip4/203.0.113.5/tcp/4001")}
	observed := [][]byte{m("/ip4/198.51.100.7/udp/61000/quic-v1")}
	want := []string{"/ip4/203.0.113.5/tcp/4001", "/ip4/198.51.100.7/tcp/4001", "/ip4/203.0.113.5/udp/4002/quic-v1", "/ip4/198.51.100.7/udp/4002/quic-v1"}
	if got := addrTexts(t, ReachCandidates(record, observed, listen, quic)); !slices.Equal(got, want) {
		t.Fatal(got)
	}

	a := quicListenNode(t, 1, nil)
	var helpers []*RPCConn
	for seed := byte(2); seed < 5; seed++ {
		h := quicListenNode(t, seed, nil)
		c, _ := connectVia(t, a, h.PeerID, quicAddrOf(t, h))
		echoOver(t, c)
		helpers = append(helpers, c)
	}
	ctx := context.Background()
	seen := ObservedAddrs(ctx, helpers)
	closed := m(fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", freePort(t)))
	for _, x := range []struct {
		name  string
		addrs [][]byte
		want  string
	}{
		{"QUIC, but not TCP", [][]byte{closed, quicAddrOf(t, a)}, ReachPrivate},
		{"only QUIC, not reachable", [][]byte{silentUDP(t)}, ReachPrivate},
		{"TCP, but not QUIC", [][]byte{tcpAddrOf(t, a), silentUDP(t)}, ReachPublic},
		{"nothing decided about TCP", [][]byte{closed, silentUDP(t)}, ReachUnknown}, // the same address again: 429
	} {
		r := CheckReach(ctx, helpers, seen, x.addrs, &a.heard)
		if r.State != x.want {
			t.Fatalf("%s: %+v", x.name, r)
		}
		if x.name == "QUIC, but not TCP" && (len(r.Reachable) != 1 || !isQUICAddr(r.Reachable[0])) {
			t.Fatal("the address over QUIC goes into the record:", addrTexts(t, r.Reachable))
		}
	}
	// a handshake over the other transport proves nothing
	a.heard.begin(false)
	a.heard.addQUIC(helpers[0].Peer)
	a.heard.add(helpers[1].Peer)
	if got := a.heard.end(); len(got) != 1 || !got[helpers[1].Peer] {
		t.Fatal("heard for TCP:", got)
	}
	for _, c := range helpers {
		c.SC.RemoteHello.Features &^= FeatureQUIC
	}
	if got := helpersFor(helpers, seen, silentUDP(t)); len(got) != 0 {
		t.Fatal("helpers without QUIC:", len(got))
	}
	if got := helpersFor(helpers, seen, closed); len(got) != 3 {
		t.Fatal("helpers for TCP:", len(got))
	}
}

// The router also forwards the port for QUIC, once if the DHT has the same.
func TestPortMapForQUIC(t *testing.T) {
	g := startIGD(t, &fakeIGD{external: testExternal})
	ctx, cancel := context.WithCancel(context.Background())
	m := &portMapper{done: make(chan struct{}), test: g.test}
	go portMapLoop(ctx, m, []uint16{4100}, []uint16{4100, 4200}, []uint16{4100, 4300})
	untilOK(t, "mapped", func() bool { return len(m.mapped()) == 3 })
	wantEqual(t, "addresses", mappedTexts(m), []string{"/ip4/203.0.113.2/tcp/4100", "/ip4/203.0.113.2/udp/4100/quic-v1", "/ip4/203.0.113.2/udp/4200/quic-v1"})
	wantEqual(t, "requests", portsOf(g.of("AddPortMapping")), []string{"4100", "4100", "4200", "4300"})
	cancel()
	<-m.done
	wantEqual(t, "deleted", portsOf(g.of("DeletePortMapping")), []string{"4100", "4100", "4200", "4300"})
}

// After a network change a connection this node has dialed over QUIC goes on, the one of a kept peer without
// a new setup. The other side cannot do that, and nobody can with TCP.
func TestNetChangeOverQUIC(t *testing.T) {
	b := quicListenNode(t, 1, nil)
	keep := func(seed byte, at []byte) (*RunningNode, *RPCConn) {
		tk, err := TicketText(Ticket{PeerID: b.PeerID, Addrs: [][]byte{at}})
		if err != nil {
			t.Fatal(err)
		}
		a := findNode(t, seed, map[string]any{"connect": map[string]any{"keep": []string{tk}}}, `right("echo");`, RunOptions{DialLoopback: true})
		until(t, "A keeps B", func() bool { return liveConn(a, b.PeerID) != nil })
		return a, liveConn(a, b.PeerID)
	}
	for seed, at := range map[byte][]byte{2: quicAddrOf(t, b), 3: tcpAddrOf(t, b)} {
		a, c := keep(seed, at)
		quic := isQUICAddr(at)
		if (TransportOf(c) == "quic") != quic {
			t.Fatal(TransportOf(c))
		}
		managerNetChanged(a.mgr)
		if quic {
			time.Sleep(500 * time.Millisecond)
		} else {
			until(t, "a new connection", func() bool { n := liveConn(a, b.PeerID); return n != nil && n != c })
		}
		if n := liveConn(a, b.PeerID); (n == c) != quic || quic && Closed(c) {
			t.Fatal("over QUIC:", quic, "the same connection:", n == c)
		}
		in := liveConns(b, a.PeerID)
		if len(in) == 0 || goesOn(in[0]) {
			t.Fatal("the dialed side has no way to go on")
		}
	}
}

// No way to the other side for a moment ends no connection.
func TestQUICSocketWithoutAWay(t *testing.T) {
	for _, e := range noWay {
		if !isNoWay(&net.OpError{Op: "write", Err: fmt.Errorf("sendmsg: %w", e)}) {
			t.Fatal(e)
		}
	}
	if isNoWay(nil) || isNoWay(net.ErrClosed) || isNoWay(syscall.Errno(0)) {
		t.Fatal("other errors stay")
	}
	s, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	// from loopback there is no way into another network
	to := &net.UDPAddr{IP: net.IPv4(203, 0, 113, 1), Port: 1}
	if _, err := s.WriteTo([]byte("x"), to); err != nil && isNoWay(err) {
		if n, err := (quicSocket{s}).WriteTo([]byte("x"), to); n != 1 || err != nil {
			t.Fatal(n, err)
		}
		if n, _, err := (quicSocket{s}).WriteMsgUDP([]byte("x"), nil, to); n != 1 || err != nil {
			t.Fatal(n, err)
		}
	} else if strings.Contains(fmt.Sprint(err), "unreachable") {
		t.Fatal("not recognized:", err)
	}
}
