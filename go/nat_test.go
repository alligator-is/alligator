package alligator

// Reachability help (step 4b.1, PLANUNG N1–N5): node.nat.observed and node.nat.dialback for
// every admitted peer without a right, only the own IP, once per minute.

import (
	"bytes"
	"context"
	"net"
	"net/netip"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

// natListener: a plain node with the identity of seed client that accepts handshakes.
func natListener(t *testing.T, client byte, heard func(PeerID)) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	svc, _ := NewService(nil)
	ac := AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(client)}, FailureDelay: -1}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: ac, Heard: heard})
	return ln.Addr().(*net.TCPAddr).Port
}

func TestNatObservedAndDialback(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	n, dial := loadNode(t, "")
	// admitted, but without a right for any application method
	c := dial(3, `right("admin.status");`)
	if code := callCode(c, "echo", "x"); code != CodeForbidden {
		t.Fatal("echo:", code)
	}
	v, err := InvokeName(ctx, c, "node.nat.observed", nil)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := v.([]byte)
	if text, err := MultiaddrText(b); err != nil || !strings.HasPrefix(text, "/ip4/127.0.0.1/tcp/") {
		t.Fatal("observed:", text, err)
	}
	if code := callCode(c, "node.nat.observed", nil); code != CodeBadRequest {
		t.Fatal("observed with argument:", code)
	}
	// checks before dialing: they use up nothing
	for _, x := range []struct {
		args []any
		code uint64
	}{
		{nil, CodeBadRequest},
		{[]any{mustMa(t, "/dns/localhost/tcp/1")}, CodeBadRequest},
		{[]any{mustMa(t, "/ip4/10.1.2.3/tcp/1")}, CodeForbidden},
	} {
		if code := callCode(c, "node.nat.dialback", x.args...); code != x.code {
			t.Fatal(x.args, code)
		}
	}
	port := natListener(t, 3, nil)
	target := mustMa(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(port))
	if v, err := InvokeName(ctx, c, "node.nat.dialback", []any{target}); err != nil || v != true {
		t.Fatal("dialback:", v, err)
	}
	if code := callCode(c, "node.nat.dialback", target); code != CodeTooMany {
		t.Fatal("second dialback:", code)
	}
	// another caller: there listens the identity of 3, not of 4 → false
	if v, err := InvokeName(ctx, dial(4, `right("admin.status");`), "node.nat.dialback", []any{target}); err != nil || v != false {
		t.Fatal("dialback to a foreign identity:", v, err)
	}
	// eight addresses in a minute (9.2)
	for range 7 {
		if v, err := InvokeName(ctx, c, "node.nat.dialback", []any{mustMa(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(natListener(t, 3, nil)))}); err != nil || v != true {
			t.Fatal("dialback:", v, err)
		}
	}
	if code := callCode(c, "node.nat.dialback", mustMa(t, "/ip4/127.0.0.1/tcp/1")); code != CodeTooMany {
		t.Fatal("ninth dialback:", code)
	}
	// the node counts them where it also removes them (13.3)
	n.dialbacks.mu.Lock()
	defer n.dialbacks.mu.Unlock()
	if len(n.dialbacks.last) != 2 {
		t.Fatal("counted elsewhere:", n.dialbacks.last)
	}
}

func TestNatFalseRemovesTheMethods(t *testing.T) {
	_, dial := loadNode(t, `, "nat": false`)
	c := dial(3, `right("admin.status");`)
	for _, m := range []string{"node.nat.observed", "node.nat.dialback", "node.nat.punch"} {
		if code := callCode(c, m); code != CodeNotFound {
			t.Fatal(m, code)
		}
	}
}

func TestNatPartsOnTheirOwn(t *testing.T) {
	_, dial := loadNode(t, `, "nat": {"dialback": false, "punch": false}`)
	c := dial(3, `right("admin.status");`)
	if code := callCode(c, "node.nat.observed"); code == CodeNotFound {
		t.Fatal("observed missing")
	}
	for _, m := range []string{"node.nat.dialback", "node.nat.punch"} {
		if code := callCode(c, m); code != CodeNotFound {
			t.Fatal(m, code)
		}
	}
}

func TestSocketMultiaddr(t *testing.T) {
	for in, want := range map[string]string{"[::ffff:192.0.2.7]:4001": "/ip4/192.0.2.7/tcp/4001", "[2001:db8::1]:4001": "/ip6/2001:db8::1/tcp/4001"} {
		if got, _ := MultiaddrText(SocketMultiaddr(netip.MustParseAddrPort(in))); got != want {
			t.Fatal(in, got)
		}
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func TestReachabilityByMajority(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	var conns []*RPCConn
	for range 3 {
		_, dial := loadNode(t, "")
		conns = append(conns, dial(3, `right("admin.status");`))
	}
	// the three nodes share a seed: one helper per peer ID (E1)
	if h := NatHelpers(ctx, conns); len(h) != 1 {
		t.Fatal("helpers:", len(h))
	}
	observed := ObservedAddrs(ctx, conns)
	if len(observed) != 3 || len(ReachCandidates(nil, observed, []netip.AddrPort{netip.MustParseAddrPort("0.0.0.0:4001")}, nil)) != 0 {
		t.Fatal("loopback is no candidate (E2)", len(observed))
	}
	var heard reachHeard
	own := natListener(t, 3, heard.add)
	a := mustMa(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(own))
	b := mustMa(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(freePort(t)))
	r := CheckReach(ctx, conns, observed, [][]byte{a, b}, &heard)
	if r.State != ReachPublic || len(r.Reachable) != 1 || !bytes.Equal(r.Reachable[0], a) || len(r.Unreachable) != 1 || !bytes.Equal(r.Unreachable[0], b) {
		t.Fatalf("%+v", r)
	}
	c := mustMa(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(freePort(t)))
	if r := CheckReach(ctx, conns, observed, [][]byte{c}, &heard); r.State != ReachPrivate {
		t.Fatalf("private: %+v", r)
	}
	// the same address again within a minute: 429 from every helper, so open (E6)
	if r := CheckReach(ctx, conns, observed, [][]byte{c}, &heard); r.State != ReachUnknown {
		t.Fatalf("again: %+v", r)
	}
	if r := CheckReach(ctx, conns[:2], observed, [][]byte{a}, &heard); r.State != ReachUnknown || len(r.Reachable)+len(r.Unreachable) != 0 {
		t.Fatalf("two helpers: %+v", r)
	}
	// the helpers say that they reach it, but nobody has come: the word alone does not count
	d := mustMa(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(natListener(t, 3, nil)))
	if r := CheckReach(ctx, conns, observed, [][]byte{d}, &heard); r.State != ReachUnknown || len(r.Reachable)+len(r.Unreachable) != 0 {
		t.Fatalf("nobody has come: %+v", r)
	}
	if heard.peers != nil {
		t.Fatal("kept after the check")
	}
}

func TestReachCandidatesAndRecord(t *testing.T) {
	m := func(s string) []byte { return mustMa(t, s) }
	record := [][]byte{m("/ip4/203.0.113.5/tcp/4001"), m("/ip4/192.168.1.9/tcp/4001")}
	observed := [][]byte{m("/ip4/198.51.100.7/tcp/53311"), m("/ip4/198.51.100.7/tcp/53999"), m("/ip4/10.0.0.2/tcp/1234")}
	want := [][]byte{m("/ip4/203.0.113.5/tcp/4001"), m("/ip4/198.51.100.7/tcp/4001"), m("/ip4/198.51.100.7/tcp/4002")}
	listen := []netip.AddrPort{netip.MustParseAddrPort("0.0.0.0:4001"), netip.MustParseAddrPort("0.0.0.0:4002"), netip.MustParseAddrPort("[::]:4003")}
	if got := ReachCandidates(record, observed, listen, nil); !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
	// IPv6 only with the IPv6 ports (PLANUNG J6)
	if got := ReachCandidates(nil, [][]byte{m("/ip6/2001:db8:2::10/tcp/50000"), nil}, listen, nil); !reflect.DeepEqual(got, [][]byte{m("/ip6/2001:db8:2::10/tcp/4003")}) {
		t.Fatal(got)
	}
	r := Reach{State: ReachPublic, Reachable: [][]byte{m("/ip4/198.51.100.7/tcp/4001")}, Unreachable: [][]byte{m("/ip4/203.0.113.5/tcp/4001")}}
	if got := ReachRecord(record, r); !reflect.DeepEqual(got, [][]byte{m("/ip4/192.168.1.9/tcp/4001"), m("/ip4/198.51.100.7/tcp/4001")}) {
		t.Fatal(got)
	}
}

func TestAdminStatusShowsReach(t *testing.T) {
	_, dial := loadNode(t, "")
	v := must(t, dial(4, `right("admin.status");`), "admin.status")
	if r, _ := mapGet(v, "reach"); r != ReachUnknown {
		t.Fatal(r)
	}
	if a, _ := mapGet(v, "addresses"); a == nil {
		t.Fatal("addresses missing")
	}
}

// TestHelpersForCandidate (PLANUNG J5): a candidate is checked only by helpers that see the
// node from its IP, at most 3; the others would answer 403.
func TestHelpersForCandidate(t *testing.T) {
	m := func(s string) []byte { return mustMa(t, s) }
	hs := []*RPCConn{{}, {}, {}, {}, {}}
	observed := [][]byte{m("/ip4/198.51.100.7/tcp/1"), m("/ip6/2001:db8:2::10/tcp/2"), nil, m("/ip6/2001:db8:2::10/tcp/3"), m("/ip4/198.51.100.7/tcp/4")}
	if got := helpersFor(hs, observed, m("/ip6/2001:db8:2::10/tcp/4100")); len(got) != 2 || got[0] != hs[1] || got[1] != hs[3] {
		t.Fatal("ip6", got)
	}
	if got := helpersFor(hs, observed, m("/ip4/198.51.100.7/tcp/4100")); len(got) != 2 || got[0] != hs[0] || got[1] != hs[4] {
		t.Fatal("ip4", got)
	}
	if got := helpersFor(hs, observed, m("/ip4/203.0.113.9/tcp/4100")); len(got) != 0 {
		t.Fatal("unseen", got)
	}
}
