package alligator

// "verify" of the DHT on 127.0.0.1 (SPEC 2.3, PLANUNG DH14, 4d.5): first services with a check that
// only this file decides, then whole nodes with tokens.

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eclipse-biscuit/biscuit-go/v2"
)

// dhtTestRules is a network whose rule is a list: who is on it may call node.dht.join everywhere.
type dhtTestRules struct {
	mu      sync.Mutex
	all     map[byte]*DHTService
	allowed map[byte]bool
	version atomic.Uint64
	calls   [][2]byte
	until   time.Time
	gate    sync.RWMutex // held for reading by each join
}

func dhtNewRules(allowed ...byte) *dhtTestRules {
	r := &dhtTestRules{all: map[byte]*DHTService{}, allowed: map[byte]bool{}, until: time.Now().Add(1000 * time.Hour)}
	for _, n := range allowed {
		r.allowed[n] = true
	}
	return r
}

func (r *dhtTestRules) may(n byte) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.allowed[n]
}

func (r *dhtTestRules) count(ok func(n, m byte) bool) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	c := 0
	for _, x := range r.calls {
		if ok(x[0], x[1]) {
			c++
		}
	}
	return c
}

func (r *dhtTestRules) end(until time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.until = until
}

// still runs f while s checks nobody; a check that begins meanwhile waits for its end.
func (r *dhtTestRules) still(s *DHTService, f func()) {
	for {
		r.gate.Lock()
		s.mu.Lock()
		open := len(s.verify.open)
		s.mu.Unlock()
		if open == 0 {
			break
		}
		r.gate.Unlock()
		time.Sleep(time.Millisecond)
	}
	defer r.gate.Unlock()
	f()
}

// join: node n calls at the node with this peer ID; both hear of it like over a connection.
func (r *dhtTestRules) join(t *testing.T, n byte, peer PeerID) error {
	r.gate.RLock()
	defer r.gate.RUnlock()
	r.mu.Lock()
	var m byte
	for x, s := range r.all {
		if s.Options.Identity.PeerID == peer {
			m = x
		}
	}
	r.calls = append(r.calls, [2]byte{n, m})
	a, b, until := r.all[n], r.all[m], r.until
	r.mu.Unlock()
	grant := func(at *DHTService, x byte) bool {
		if r.may(x) {
			dhtGrant(at, dhtTestID(t, x).PeerID, DHTGrant{Until: until, Holds: func() bool { return r.may(x) }})
		}
		return r.may(x)
	}
	if !grant(b, n) {
		return errors.New("403")
	}
	grant(a, m)
	return nil
}

func dhtVerifying(t *testing.T, r *dhtTestRules, n byte, change func(*DHTServiceOptions)) *DHTService {
	t.Helper()
	s := dhtStart(t, n, func(o *DHTServiceOptions) {
		o.RequestsPerIP = 1_000_000
		o.Verify = &DHTVerifyOptions{
			Join:    func(_ context.Context, node DHTNode) (bool, error) { return false, r.join(t, n, node.PeerID) },
			Version: r.version.Load,
		}
		if change != nil {
			change(o)
		}
	})
	r.mu.Lock()
	r.all[n] = s
	r.mu.Unlock()
	return s
}

// dhtKnown are the seeds of the nodes in the table, replacements included.
func dhtKnown(s *DHTService) string {
	DHTStatusOf(s)
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []PeerID
	for _, b := range s.table.Buckets {
		for _, c := range slices.Concat(b.Contacts, b.Replacements) {
			out = append(out, c.Node.PeerID)
		}
	}
	return dhtNames(out)
}

func dhtNames(peers []PeerID) string {
	var out []byte
	for _, p := range peers {
		for n := byte(1); n < 50; n++ {
			if string(p) == string(peerOf(n)) {
				out = append(out, n)
			}
		}
	}
	slices.Sort(out)
	return fmt.Sprint(out)
}

func dhtNamed(r DHTReply) string {
	var out []PeerID
	for _, c := range r.Contacts {
		out = append(out, c.PeerID)
	}
	return dhtNames(out)
}

func dhtNoVerify(o *DHTServiceOptions) { o.Verify = nil }

func TestDHTVerifiedOnly(t *testing.T) {
	r := dhtNewRules(1, 2, 3)
	a, b, c := dhtVerifying(t, r, 1, nil), dhtVerifying(t, r, 2, nil), dhtVerifying(t, r, 3, nil)
	open := dhtVerifying(t, r, 4, dhtNoVerify) // no token, asks without checking
	DHTHint(a, dhtContactOf(b))
	DHTHint(c, dhtContactOf(b))
	DHTHint(open, dhtContactOf(a))
	DHTHint(open, dhtContactOf(b))
	DHTHint(a, dhtContactOf(open))
	dhtUntil(t, "B knows A and C", func() bool { return dhtKnown(b) == "[1 3]" })
	dhtUntil(t, "the other one knows A and B", func() bool { return strings.HasPrefix(dhtKnown(open), "[1 2") })
	time.Sleep(100 * time.Millisecond)
	wantEqual(t, "4 has asked B and answered it, but shown no token", dhtKnown(b), "[1 3]")
	for _, s := range []*DHTService{a, c} {
		if strings.Contains(dhtKnown(s), "4") {
			t.Errorf("%s has 4", dhtKnown(s))
		}
	}
	wantEqual(t, "it may still ask", dhtNamed(dhtAskOK(t, open, dhtAt(b), DHTQuery{Kind: DHTFindNode, Target: seedOf(9)})), "[1 3]")
	wantEqual(t, "verified", fmt.Sprint(DHTStatusOf(b).Verified, DHTStatusOf(open).Verified), "2 -1")
	// whoever 4 names is not even asked
	other := dhtNewRules(1, 2, 3)
	maps.Copy(other.all, r.all)
	d := dhtVerifying(t, other, 5, nil)
	DHTAsk(context.Background(), d, dhtAt(open), DHTQuery{Kind: DHTFindNode, Target: seedOf(1)})
	time.Sleep(50 * time.Millisecond)
	wantEqual(t, "not asked", fmt.Sprintln(other.count(func(_, m byte) bool { return m != 4 }), dhtKnown(d)), "0 []\n")
	// store stays open for everyone
	now := uint64(time.Now().UnixMilli())
	entry, err := CreateDHTEntry(dhtTestID(t, 4), dhtTestNet, [][]byte{dhtTestAddr(t, 4, 4100)}, 3600, now, DHTDay(now), dhtRandom(12))
	if err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "store", dhtAskOK(t, open, dhtAt(b), DHTQuery{Kind: DHTStoreCall, Entry: &entry}).Result, DHTStoreOK)
}

func TestDHTVerifySearch(t *testing.T) {
	ctx := context.Background()
	r := dhtNewRules(1, 2, 3, 5)
	a, b, c := dhtVerifying(t, r, 1, nil), dhtVerifying(t, r, 2, nil), dhtVerifying(t, r, 3, nil)
	bad := dhtVerifying(t, r, 4, dhtNoVerify)
	s := dhtVerifying(t, r, 5, dhtClient)
	now := uint64(time.Now().UnixMilli())
	wanted := dhtTestID(t, 9)
	entry, err := CreateDHTEntry(wanted, dhtTestNet, [][]byte{dhtTestAddr(t, 9, 4100)}, 3600, now, DHTDay(now), dhtRandom(12))
	if err != nil {
		t.Fatal(err)
	}
	dhtAskOK(t, a, dhtAt(bad), DHTQuery{Kind: DHTStoreCall, Entry: &entry})
	// A and B know the one without a token, although they should not (as if their rule were another)
	for _, x := range []*DHTService{a, b} {
		x.mu.Lock()
		x.table.Buckets[0].Contacts = append(x.table.Buckets[0].Contacts, DHTTableContact{Node: dhtNodeOf(x, bad.Options.Identity.PeerID, dhtLoopback, bad.Port, 4100)})
		x.mu.Unlock()
	}
	DHTHint(b, dhtContactOf(c))
	DHTHint(s, dhtContactOf(b))
	dhtUntil(t, "contacts", func() bool { return dhtKnown(s) == "[2]" && strings.Contains(dhtKnown(b), "3") })
	if DHTLookup(ctx, s, wanted.PeerID, nil) != nil {
		t.Error("only 4 has the entry")
	}
	if r.count(func(n, m byte) bool { return n == 5 && m == 4 }) == 0 {
		t.Error("4 was not checked")
	}
	dhtAskOK(t, a, dhtAt(c), DHTQuery{Kind: DHTStoreCall, Entry: &entry})
	if DHTLookup(ctx, s, wanted.PeerID, nil) == nil {
		t.Error("now C has it too")
	}
	key, _ := DHTBlindKey(dhtTestNet, wanted.PeerID, DHTDay(now))
	var found []PeerID
	for _, n := range DHTFind(ctx, s, DHTTarget(key), nil) {
		found = append(found, n.PeerID)
	}
	if text := dhtNames(found); text == "[]" || strings.Contains(text, "4") {
		t.Errorf("found: %s", text)
	}
}

// dhtTestClock is a system clock and a monotonic one that go together.
type dhtTestClock struct {
	start time.Time
	ms    atomic.Int64
}

func (c *dhtTestClock) use(o *DHTServiceOptions) {
	o.Now = c.now
	o.Clock = c.ms.Load
}
func (c *dhtTestClock) now() time.Time {
	return c.start.Add(time.Duration(c.ms.Load()) * time.Millisecond)
}
func (c *dhtTestClock) pass(ms int64) { c.ms.Add(ms) }

func dhtEnded(s *DHTService) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return dhtNames(slices.Collect(maps.Keys(s.verify.ended)))
}

func TestDHTVerifiedEnds(t *testing.T) {
	r := dhtNewRules(1, 2, 3)
	c := &dhtTestClock{start: time.Now().Truncate(time.Millisecond)}
	r.end(c.now().Add(72 * time.Hour))
	a, b, d := dhtVerifying(t, r, 1, c.use), dhtVerifying(t, r, 2, c.use), dhtVerifying(t, r, 3, c.use)
	DHTHint(a, dhtContactOf(b))
	DHTHint(a, dhtContactOf(d))
	dhtUntil(t, "contacts", func() bool { return dhtKnown(a) == "[2 3]" })
	kept := func(peer PeerID) string { // for the access (13.4)
		until, failed, ok := dhtVerifyKnown(a, peer)
		return fmt.Sprintln(until, failed, ok)
	}
	r.still(a, func() {
		r.mu.Lock()
		delete(r.allowed, 2)
		r.mu.Unlock()
		wantEqual(t, "nobody has said so yet", DHTStatusOf(a).Contacts, 2)
		r.version.Add(1)
		wantEqual(t, "revoked", fmt.Sprintln(DHTStatusOf(a).Contacts, dhtKnown(a), dhtEnded(a)), "1 [3] [2]\n")
		wantEqual(t, "nothing kept", kept(b.Options.Identity.PeerID), fmt.Sprintln(nil, []DHTNode(nil), false))
	})
	inADay := fmt.Sprintln(c.now().Add(DHTVerified).UnixMilli(), []DHTNode(nil), true)
	wantEqual(t, "for a day", kept(d.Options.Identity.PeerID), inADay)
	c.pass(DHTVerified.Milliseconds() - 1)
	wantEqual(t, "a day, almost", DHTStatusOf(a).Verified, 1)
	wantEqual(t, "still the same end", kept(d.Options.Identity.PeerID), inADay)
	r.still(a, func() {
		c.pass(1)
		wantEqual(t, "after a day it is only to be asked again", fmt.Sprintln(DHTStatusOf(a).Verified, dhtEnded(a)), "0 [2]\n")
		r.end(c.now().Add(time.Minute))
	})
	// a ping under way when the clock jumps is out of date, so it asks until one arrives
	back := func() bool {
		DHTHint(a, dhtContactOf(d))
		return dhtKnown(a) == "[3]"
	}
	dhtUntil(t, "again", back)
	c.pass(59_999)
	wantEqual(t, "the last ms", DHTStatusOf(a).Verified, 1)
	end := c.now().Add(time.Millisecond + time.Minute)
	r.still(a, func() {
		c.pass(1)
		wantEqual(t, "its token has ended", fmt.Sprintln(DHTStatusOf(a).Verified, dhtEnded(a)), "0 [2 3]\n")
		r.end(end)
	})
	// a deletion (13.4) forgets that it was verified too
	dhtUntil(t, "once more", back)
	wantEqual(t, "its token ends first", kept(d.Options.Identity.PeerID), fmt.Sprintln(end.UnixMilli(), []DHTNode(nil), true))
	r.still(a, func() {
		wantEqual(t, "forgotten", DHTForget(a, d.Options.Identity.PeerID), true)
		wantEqual(t, "nothing left", DHTForget(a, d.Options.Identity.PeerID), false)
		wantEqual(t, "not in the table, not verified", fmt.Sprint(dhtKnown(a), dhtVerifiedNow(a, d.Options.Identity.PeerID)), "[]false")
	})
}

// The right of a peer ends after it was checked and before the peer is taken in (PLANUNG CI31).
func TestDHTGrantThatEnded(t *testing.T) {
	a, peer := dhtVerifying(t, dhtNewRules(), 1, nil), dhtTestID(t, 2).PeerID
	holds := false
	grant := DHTGrant{Until: time.Now().Add(time.Hour), Holds: func() bool { return holds }}
	dhtGrant(a, peer, grant)
	wantEqual(t, "not taken in", dhtVerifiedNow(a, peer), false)
	holds = true
	dhtGrant(a, peer, grant)
	wantEqual(t, "taken in", dhtVerifiedNow(a, peer), true)
}

func TestDHTVerifyRenew(t *testing.T) {
	r := dhtNewRules(1, 2)
	c := &dhtTestClock{start: time.Now()}
	a, b := dhtVerifying(t, r, 1, c.use), dhtVerifying(t, r, 2, nil)
	DHTHint(a, dhtContactOf(b))
	dhtUntil(t, "contact", func() bool { return dhtKnown(a) == "[2]" })
	time.Sleep(50 * time.Millisecond)
	count := func() int { return r.count(func(n, _ byte) bool { return n == 1 }) }
	before := count()
	c.pass((DHTVerified - DHTRenewLast).Milliseconds() - 1)
	dhtRenew(a)
	time.Sleep(50 * time.Millisecond)
	wantEqual(t, "not yet", count(), before)
	c.pass(1)
	dhtRenew(a)
	dhtUntil(t, "asked again", func() bool { return count() == before+1 })
	wantEqual(t, "it stays meanwhile", dhtKnown(a), "[2]")
	dhtUntil(t, "verified again", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.verify.peers[b.Options.Identity.PeerID].at == c.ms.Load()
	})
	dhtRenew(a)
	time.Sleep(50 * time.Millisecond)
	wantEqual(t, "only once", count(), before+1)
}

func TestDHTVerifyPause(t *testing.T) {
	ctx := context.Background()
	r := dhtNewRules(1)
	c := &dhtTestClock{start: time.Now()}
	a := dhtVerifying(t, r, 1, c.use)
	b := dhtVerifying(t, r, 2, nil)
	node := dhtNodeOf(a, b.Options.Identity.PeerID, dhtLoopback, b.Port, 4100)
	all := func(_, _ byte) bool { return true }
	wantEqual(t, "no token", dhtCheck(ctx, a, node, false), false)
	may := func(yes bool) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.allowed[2] = yes
	}
	may(true)
	wantEqual(t, "pauses", dhtCheck(ctx, a, node, false), false)
	wantEqual(t, "one call", r.count(all), 1)
	if until, failed, ok := dhtVerifyKnown(a, node.PeerID); !ok || until != nil || len(failed) != 1 || failed[0].Port != b.Port {
		t.Error("for the access (13.4):", until, failed, ok)
	}
	dhtGrant(a, node.PeerID, DHTGrant{Until: r.until, Holds: func() bool { return true }})
	dhtUntil(t, "asked again at once", func() bool { return dhtKnown(a) == "[2]" })
	a.mu.Lock()
	clear(a.verify.peers)
	a.mu.Unlock()
	may(false)
	wantEqual(t, "failed again", dhtCheck(ctx, a, node, false), false)
	may(true)
	wantEqual(t, "two calls", r.count(all), 2)
	c.pass(60_000)
	wantEqual(t, "after a minute", dhtCheck(ctx, a, node, false), true)
	node.TCPPort = 0
	wantEqual(t, "verified is the peer", dhtCheck(ctx, a, node, false), true)
	other := dhtNodeOf(a, dhtTestID(t, 3).PeerID, dhtLoopback, 9, 0)
	wantEqual(t, "without a TCP port there is no check", dhtCheck(ctx, a, other, false), false)
}

// The source of a failed check is forgotten an hour later, the contact is not (13.3).
func TestDHTVerifySourceForgotten(t *testing.T) {
	r := dhtNewRules(1)
	c := &dhtTestClock{start: time.Now()}
	a, b := dhtVerifying(t, r, 1, c.use), dhtVerifying(t, r, 2, nil)
	node := dhtNodeOf(a, b.Options.Identity.PeerID, dhtLoopback, b.Port, 4100)
	wantEqual(t, "no token", dhtCheck(context.Background(), a, node, false), false)
	kept := func() string {
		a.mu.Lock()
		defer a.mu.Unlock()
		return fmt.Sprint(len(a.verify.checks.sources), len(a.verify.checks.failed))
	}
	c.pass(DHTCheckSource.Milliseconds() - 1)
	dhtRenew(a)
	wantEqual(t, "it still counts", kept(), "1 1")
	c.pass(1)
	dhtRenew(a)
	wantEqual(t, "the next pause of the contact doubles", kept(), "0 1")
}

// ---- nodes ----

func dhtVerifyNode(t *testing.T, seed byte, dht any, code string) *RunningNode {
	t.Helper()
	limits := map[string]any{"datalogTimeMs": 1000, "dhtRequestsPerIp": 10_000, "dialsPerIp": 1000, "connectionsPerIp": 1000, "handshakeRate": 1000}
	return findNode(t, seed, map[string]any{"announce": []string{dhtTestText(int(seed), 4100)}, "connect": map[string]any{"lookup": false}, "limits": limits, "dht": dht},
		`right("echo"); `+code, RunOptions{DialLoopback: true, DHTTest: DHTTest{Tick: 50 * time.Millisecond}})
}

const dhtJoinRight = `right_prefix("node.dht.");`

func dhtVerifyServer(start ...*RunningNode) map[string]any {
	at := []string{}
	for _, n := range start {
		at = append(at, fmt.Sprintf("/ip4/127.0.0.1/udp/%d", n.DHTPort))
	}
	return map[string]any{"mode": "server", "verify": true, "bootstrap": at}
}

func dhtNodeContacts(n *RunningNode) int { return DHTRunStatusOf(ActiveDHT(n.dht)).Contacts }

func dhtConnectTo(t *testing.T, n, to *RunningNode) *RPCConn {
	t.Helper()
	c, err := NodeConnect(context.Background(), n, to.PeerID, ConnectOptions{Addrs: [][]byte{mustMA(t, fmt.Sprintf("/ip4/127.0.0.1/tcp/%d", dhtTCPPort(t, to)))}})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func dhtCallJoinAt(n, to *RunningNode, args ...any) error {
	if args == nil {
		args = []any{}
	}
	_, err := NodeCall(context.Background(), n, to.PeerID, DHTJoinName, args, ConnectOptions{})
	return err
}

func TestDHTVerifyNodes(t *testing.T) {
	a := dhtVerifyNode(t, 1, dhtVerifyServer(), dhtJoinRight)
	b := dhtVerifyNode(t, 2, dhtVerifyServer(a), dhtJoinRight)
	c := dhtVerifyNode(t, 3, dhtVerifyServer(a), dhtJoinRight)
	dhtVerifyNode(t, 4, dhtVerifyServer(a, b), `right_prefix("other.");`)
	three := []*RunningNode{a, b, c}
	dhtUntil(t, "the three know each other", func() bool {
		return !slices.ContainsFunc(three, func(n *RunningNode) bool { return dhtNodeContacts(n) != 2 })
	})
	open := dhtVerifyServer(a, b)
	open["verify"] = false
	e := dhtVerifyNode(t, 5, open, "")
	dhtUntil(t, "all are published", func() bool {
		return !slices.ContainsFunc([]byte{1, 2, 3, 5}, func(n byte) bool { return dhtNodeLookup(t, c, PeerID(peerOf(n))) == "none" })
	})
	dhtUntil(t, "the open one knows the three", func() bool { return dhtNodeContacts(e) >= 3 })
	time.Sleep(300 * time.Millisecond)
	wantEqual(t, "verified", fmt.Sprint(DHTRunStatusOf(ActiveDHT(a.dht)).Verified, DHTRunStatusOf(ActiveDHT(e.dht)).Verified), "2 -1")
	// 4 may know the others, but nobody knows 4: ask the three for whoever is near it
	spy := dhtStart(t, 9, func(o *DHTServiceOptions) { o.KNet = NetKey("test"); dhtClient(o) })
	for i, n := range three {
		r := dhtAskOK(t, spy, DHTAddress{IP: dhtLoopback, Port: uint16(n.DHTPort)}, DHTQuery{Kind: DHTFindNode, Target: DHTNodeID(NetKey("test"), PeerID(peerOf(4)))})
		wantEqual(t, "named", dhtNamed(r), []string{"[2 3]", "[1 3]", "[1 2]"}[i])
	}
	if dhtNodeLookup(t, e, b.PeerID) == "none" {
		t.Error("a node without verify may still ask")
	}
}

func TestDHTJoinBothAtOnce(t *testing.T) {
	a, b := dhtVerifyNode(t, 1, dhtVerifyServer(), dhtJoinRight), dhtVerifyNode(t, 2, dhtVerifyServer(), dhtJoinRight)
	conn := dhtConnectTo(t, a, b)
	dhtUntil(t, "B has the connection", func() bool { return len(NodeConns(b, a.PeerID)) > 0 })
	start := time.Now()
	var calls sync.WaitGroup
	for _, x := range [][2]*RunningNode{{a, b}, {b, a}, {a, b}} {
		calls.Go(func() {
			if err := dhtCallJoinAt(x[0], x[1]); err != nil {
				t.Error(err)
			}
		})
	}
	calls.Wait()
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("took %v", d)
	}
	if Closed(conn) {
		t.Error("the connection is closed")
	}
	dhtUntil(t, "in both tables", func() bool { return dhtNodeContacts(a) == 1 && dhtNodeContacts(b) == 1 })
}

func TestDHTJoinRights(t *testing.T) {
	a := dhtVerifyNode(t, 1, dhtVerifyServer(), dhtJoinRight)
	b := dhtVerifyNode(t, 2, map[string]any{"mode": "server"}, dhtJoinRight) // has the right, but verify is off
	c := dhtVerifyNode(t, 3, false, `right_prefix("admin.");`)
	dhtConnectTo(t, b, a)
	dhtConnectTo(t, c, a)
	dhtConnectTo(t, c, b)
	for _, x := range []struct {
		what string
		err  error
		code uint64
	}{
		{"without the right", dhtCallJoinAt(c, a), CodeForbidden},
		{"without verify", dhtCallJoinAt(c, b), CodeNotFound},
		{"with an argument", dhtCallJoinAt(b, a, uint64(1)), CodeBadRequest},
	} {
		if !dhtIsCode(x.err, x.code) {
			t.Errorf("%s: %v, want %d", x.what, x.err, x.code)
		}
	}
	if err := dhtCallJoinAt(b, a); err != nil {
		t.Errorf("calling back finds no method, that changes nothing: %v", err)
	}
	dhtUntil(t, "B is a contact of A, and as before without verify", func() bool { return dhtNodeContacts(a) == 1 && dhtNodeContacts(b) == 1 })
	// over the local transport or a relay there is no address to verify
	pipe, _ := net.Pipe()
	m := DHTJoinMethod(NewDHTJoin(DHTJoinOptions{Services: func() []*DHTService { return nil }}), DefaultDHTIDs.Join)
	if _, err := m.Handler(context.Background(), Request{Conn: &RPCConn{SC: &SecureConn{Conn: pipe}}, Peer: a.PeerID}); !dhtIsCode(err, CodeForbidden) {
		t.Errorf("local: %v", err)
	}
	if _, err := m.Handler(context.Background(), Request{Conn: NodeConns(b, a.PeerID)[0], Peer: a.PeerID}); !dhtIsCode(err, CodeUnreachable) {
		t.Errorf("not started: %v", err)
	}
}

func TestDHTVerifyRevoked(t *testing.T) {
	a := dhtVerifyNode(t, 1, dhtVerifyServer(), dhtJoinRight)
	b := dhtVerifyNode(t, 2, dhtVerifyServer(a), dhtJoinRight)
	soon := time.Now().Add(6 * time.Second).Truncate(time.Second)
	third := dhtVerifyNode(t, 3, dhtVerifyServer(a, b), dhtJoinRight+fmt.Sprintf(" check if time($t), $t < %s;", soon.UTC().Format(time.RFC3339)))
	dhtUntil(t, "A knows both", func() bool { return dhtNodeContacts(a) == 2 })
	admin := dhtVerifyNode(t, 4, false, `right_prefix("admin.");`)
	dhtConnectTo(t, admin, a)
	exported := func(peer PeerID) []any {
		v, err := NodeCall(context.Background(), admin, a.PeerID, "admin.privacy.export", []any{[]byte(peer)}, ConnectOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[any]any)["dht-verify"].([]any)
	}
	if list := exported(third.PeerID); len(list) != 1 || fmt.Sprint(list[0]) != fmt.Sprint(map[any]any{"until": uint64(soon.UnixMilli()), "failed": []any{}}) {
		t.Error("until its token ends:", list, soon.UnixMilli())
	}
	wantEqual(t, "admin has not shown any", len(exported(admin.PeerID)), 0)
	tok, err := biscuit.Unmarshal(NodeRPC(b.Setup).Tokens[0].Token)
	if err != nil {
		t.Fatal(err)
	}
	root, err := NewRootKey(seedOf(7), ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	entry, err := SignRevocation(root, 1, tok.RevocationIds()[0], 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := NodeCall(context.Background(), admin, a.PeerID, "admin.revocations.put", []any{entry}, ConnectOptions{}); err != nil {
		t.Fatal(err)
	}
	wantEqual(t, "at once", dhtNodeContacts(a), 1)
	for dhtNodeContacts(a) > 0 {
		if time.Since(soon) > 2*time.Second {
			t.Fatal("the token has ended, the contact has not")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if time.Now().Before(soon) {
		t.Error("before its token ended")
	}
	dhtUntil(t, "no longer at B either", func() bool { return dhtNodeContacts(b) == 1 })
	time.Sleep(300 * time.Millisecond)
	wantEqual(t, "nobody comes back", fmt.Sprint(dhtNodeContacts(a), dhtNodeContacts(b)), "0 1")
}
