package alligator

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

type lookupVectors struct {
	Scopes [][2]string `json:"scopes"`
	Own    struct {
		Seed     string   `json:"seed"`
		TTL      uint64   `json:"ttl"`
		Announce []string `json:"announce"`
		Steps    []struct {
			Now      uint64   `json:"now"`
			Announce []string `json:"announce"`
			Seq      uint64   `json:"seq"`
		} `json:"steps"`
		Record string `json:"record"`
	} `json:"own"`
}

func mas(t *testing.T, ss []string) [][]byte {
	t.Helper()
	out := [][]byte{}
	for _, s := range ss {
		b, err := ParseMultiaddr(s)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, b)
	}
	return out
}

// Same as js/src/lookup.test.ts.
func TestLookupVectors(t *testing.T) {
	raw, err := os.ReadFile("../spec/vectors/lookup.json")
	if err != nil {
		t.Fatal(err)
	}
	var v lookupVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	for _, s := range v.Scopes {
		b := mas(t, []string{s[0]})
		if got := AddrScope(b[0]); got != s[1] {
			t.Errorf("%s: %s, expected %s", s[0], got, s[1])
		}
		if (len(PublishableAddrs(b)) == 1) != (s[1] == ScopePublic) {
			t.Errorf("%s: publish", s[0])
		}
		foreign := !slices.Contains([]string{ScopeLoopback, ScopeUnspecified, ScopeMulticast, ScopeLocal}, s[1])
		if (len(DialableForeignAddrs(b)) == 1) != foreign {
			t.Errorf("%s: dial", s[0])
		}
	}
	seed, _ := hex.DecodeString(v.Own.Seed)
	id, err := NewIdentity(seed, ProfileClassic)
	if err != nil {
		t.Fatal(err)
	}
	l := NewLookup(id, NewAddressBook(0), mas(t, v.Own.Announce), v.Own.TTL)
	var rec []byte
	for _, s := range v.Own.Steps {
		if s.Announce != nil {
			SetAnnounce(l, mas(t, s.Announce))
		}
		r, seq, err := OwnRecord(l, s.Now)
		if err != nil {
			t.Fatal(err)
		}
		if seq != s.Seq {
			t.Errorf("now %d: seq %d, expected %d", s.Now, seq, s.Seq)
		}
		rec = r
	}
	if hex.EncodeToString(rec) != v.Own.Record {
		t.Error("bytes of the own record differ")
	}
}

type lookupNode struct {
	id    Identity
	addr  string
	rpc   RPCConfig
	seed  []byte
	conns chan *RPCConn
}

func startLookupNode(t *testing.T, seed byte, announce []string) *lookupNode {
	t.Helper()
	id := mustID(t, seedOf(seed))
	n := &lookupNode{id: id, seed: seedOf(seed), conns: make(chan *RPCConn, 16),
		rpc: RPCConfig{Lookup: NewLookup(id, NewAddressBook(0), mas(t, announce), 0)}}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	n.addr = ln.Addr().String()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	svc, _ := NewService(nil)
	ac := AcceptConfig{Handshake: HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: n.seed}, FailureDelay: -1}
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: ac, RPC: n.rpc, OnConn: func(c *RPCConn) { n.conns <- c }})
	return n
}

// dialLookup connects seed with to; from (optional) brings its own lookup.
func dialLookup(t *testing.T, seed []byte, from *lookupNode, to *lookupNode) *RPCConn {
	t.Helper()
	svc, _ := NewService(nil)
	hc := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seed, Remote: to.id.PeerID}
	sc, err := DialHello(context.Background(), "tcp", to.addr, hc, Hello{ManifestHash: svc.ManifestHash})
	if err != nil {
		t.Fatal(err)
	}
	var rpc RPCConfig
	if from != nil {
		rpc = from.rpc
	}
	c := ServeRPC(sc, svc, rpc)
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

// A connected peer is asked again, so new addresses count at once (CI33).
func TestLookupAsksAgain(t *testing.T) {
	ctx := context.Background()
	b, c := startLookupNode(t, 2, nil), startLookupNode(t, 3, nil)
	cb := dialLookup(t, c.seed, c, b)
	if _, err := LookupPeer(ctx, cb, b.id.PeerID); err != nil {
		t.Fatal(err)
	}
	a := dialLookup(t, seedOf(1), nil, b)
	addrs := func(step string, want int) {
		t.Helper()
		recs, err := LookupPeer(ctx, a, c.id.PeerID)
		if err != nil || len(recs) != 1 {
			t.Fatalf("%s: %v %v", step, recs, err)
		}
		if r, err := ParseAddressRecord(recs[0]); err != nil || len(r.Addrs) != want {
			t.Fatalf("%s: %v %v", step, r.Addrs, err)
		}
	}
	addrs("before C has its reservation at the relay", 0)
	SetAnnounce(c.rpc.Lookup, mas(t, []string{"/ip4/203.0.113.9/tcp/1"}))
	time.Sleep(LookupFresh + 50*time.Millisecond)
	addrs("after it", 1)
	SetAnnounce(c.rpc.Lookup, nil)
	addrs("within a second the stored one", 1)
	CloseRPC(cb)
	time.Sleep(LookupFresh + 50*time.Millisecond)
	addrs("C is gone: the stored one", 1)
}

// A connected peer that does not answer costs 2 s at most, once a second (CI33).
func TestLookupSilentPeer(t *testing.T) {
	c, asked := mustID(t, seedOf(3)), 0
	l := NewLookup(mustID(t, seedOf(2)), NewAddressBook(0), nil, 0)
	rec, err := CreateAddressRecord(c, mas(t, []string{"/ip4/203.0.113.9/tcp/1"}), 3600, nowMs(), false)
	if err != nil {
		t.Fatal(err)
	}
	PutAddressRecord(l.Book, rec, nowMs())
	lookupConnOpened(l, &LookupConn{Peer: c.PeerID, Ready: func() bool { return true }, Ask: func(ctx context.Context, _ PeerID) (any, error) {
		asked++
		<-ctx.Done()
		return nil, ctx.Err()
	}})
	t0 := time.Now()
	for range 2 {
		if recs, err := LookupAnswer(context.Background(), l, c.PeerID, true); err != nil || len(recs) != 1 {
			t.Fatal(recs, err)
		}
	}
	if d := time.Since(t0); asked != 1 || d < LookupAsk || d > LookupAsk+1500*time.Millisecond {
		t.Fatal(asked, d)
	}
}

func TestLookupOneHop(t *testing.T) {
	ctx := context.Background()
	b := startLookupNode(t, 2, nil)
	c := startLookupNode(t, 3, []string{"/ip4/203.0.113.9/tcp/1"})
	// C connects to B and calls something there (afterwards B may send, SPEC 4).
	cb := dialLookup(t, c.seed, c, b)
	if recs, err := LookupPeer(ctx, cb, b.id.PeerID); err != nil || len(recs) != 1 {
		t.Fatalf("own record of B: %v %v", recs, err)
	}
	if _, _, ok := GetAddressRecord(b.rpc.Lookup.Book, c.id.PeerID, nowMs()); ok {
		t.Fatal("B already knows C")
	}
	a := dialLookup(t, seedOf(1), nil, b)
	recs, err := LookupPeer(ctx, a, c.id.PeerID)
	if err != nil || len(recs) != 1 {
		t.Fatalf("A asks B for C: %v %v", recs, err)
	}
	r, err := ParseAddressRecord(recs[0])
	if err != nil || r.PeerID != c.id.PeerID {
		t.Fatalf("Record: %v %v", r, err)
	}
	if txt, _ := MultiaddrText(r.Addrs[0]); len(r.Addrs) != 1 || txt != "/ip4/203.0.113.9/tcp/1" {
		t.Fatalf("addresses: %v", r.Addrs)
	}
	if _, _, ok := GetAddressRecord(b.rpc.Lookup.Book, c.id.PeerID, nowMs()); !ok {
		t.Fatal("B did not store C")
	}
	// records nobody asked for do not get in, however many there are
	full, answer := NewAddressBook(3), []any{}
	for i := range 5 {
		x := dhtTestID(t, byte(100+i))
		rec, err := CreateAddressRecord(x, [][]byte{mustMa(t, "/ip4/203.0.113.66/tcp/1")}, 86_400, nowMs(), false)
		if err != nil {
			t.Fatal(err)
		}
		answer = append(answer, rec)
	}
	if _, ok := TakeLookupResult(full, b.id.PeerID, answer, nowMs()); ok || len(full.entries) != 0 {
		t.Fatal("foreign records:", len(full.entries))
	}
	if _, ok := TakeLookupResult(full, c.id.PeerID, append(answer, recs[0]), nowMs()); !ok || len(full.entries) != 1 {
		t.Fatal("own record among foreign ones:", ok, len(full.entries))
	}
	if _, ok := TakeLookupResult(NewAddressBook(0), c.id.PeerID, []any{recs[0]}, nowMs()); !ok {
		t.Fatal("A does not take over the record")
	}
	if recs, err := LookupPeer(ctx, a, mustID(t, seedOf(9)).PeerID); err != nil || len(recs) != 0 {
		t.Fatalf("unknown: %v %v", recs, err)
	}
	if _, err := Invoke(ctx, a, MethodLookup, []any{[]byte{1, 2, 3}}); code(err) != CodeBadRequest {
		t.Fatalf("wrong arguments: %v", err)
	}
}

func TestLookupNodeFromConfig(t *testing.T) {
	dir := t.TempDir()
	write := func(name, s string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("node.seed", "0606060606060606060606060606060606060606060606060606060606060606\n")
	write("node.json", `{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "mode": "open",
		"listen": ["/ip4/0.0.0.0/tcp/4100", "/ip4/192.168.1.5/tcp/4100", "/ip4/203.0.113.6/tcp/4100"]}`)
	ld, err := LoadNodeConfig(filepath.Join(dir, "node.json"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := NodeFromConfig(ld, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	ann := Announce(n.Lookup)
	if txt, _ := MultiaddrText(ann[0]); len(ann) != 1 || txt != "/ip4/203.0.113.6/tcp/4100" {
		t.Fatalf("announce from listen: %v", ann)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	svc, _ := NewService(nil)
	go ServeListener(ctx, ln, svc, NodeConfig{Accept: AcceptConfig{Handshake: n.Handshake, FailureDelay: -1}, RPC: n.RPC, Limits: n.Limits})
	a := dialLookup(t, seedOf(1), nil, &lookupNode{id: n.Identity, addr: ln.Addr().String()})
	if recs, err := LookupPeer(context.Background(), a, n.Identity.PeerID); err != nil || len(recs) != 1 {
		t.Fatalf("own record: %v %v", recs, err)
	}
	if _, err := LookupPeer(context.Background(), a, mustID(t, seedOf(9)).PeerID); code(err) != CodeForbidden {
		t.Fatalf("foreign record without right: %v", err)
	}
}
