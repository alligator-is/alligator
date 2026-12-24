package alligator

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"iter"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const distRights = `right("work"); right("count"); right("sum"); right("pipe"); right("ping");`

type distProvider struct {
	n    *RunningNode
	name string
	mu   sync.Mutex
	seen []any
}

// distNode runs a provider: work answers its name, or the code fail returns (0 = none).
func distNode(t *testing.T, seed byte, name string, extra string, idempotent bool, fail func() uint64) *distProvider {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(hex.EncodeToString(seedOf(seed))+"\n"), 0o600)
	os.WriteFile(filepath.Join(dir, "node.json"), []byte(`{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["`+RootIDText(rootID)+`"], "limits": {"datalogTimeMs": 1000}`+extra+`}`), 0o600)
	p := &distProvider{name: name}
	failing := func() error {
		if fail == nil {
			return nil
		}
		if c := fail(); c != 0 {
			return NewCallError(c, "")
		}
		return nil
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{
		{Name: "work", ID: 8, Describe: map[string]any{"idempotent": idempotent}, Handler: func(context.Context, Request) (any, error) {
			if err := failing(); err != nil {
				return nil, err
			}
			return name, nil
		}},
		{Name: "count", ID: 9, Kind: KindOutput, Stream: func(_ context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			if err := failing(); err != nil {
				return nil, err
			}
			for i := 0; i < 3; i++ {
				if err := out(fmt.Sprintf("%s%d", name, i)); err != nil {
					return nil, err
				}
			}
			return name, nil
		}},
		{Name: "sum", ID: 10, Kind: KindInput, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			var n int64
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				n += toInt(v)
			}
			return fmt.Sprintf("%s:%d", name, n), nil
		}},
		{Name: "pipe", ID: 11, Kind: KindDuplex, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				if err := out(fmt.Sprintf("%s:%v", name, v)); err != nil {
					return nil, err
				}
			}
			return name, nil
		}},
		{Name: "ping", ID: 12, Kind: KindNotify, Handler: func(_ context.Context, r Request) (any, error) {
			p.mu.Lock()
			p.seen = append(p.seen, r.Args)
			p.mu.Unlock()
			return nil, nil
		}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	p.n = n
	return p
}

func toInt(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case uint64:
		return int64(x)
	case int:
		return int64(x)
	}
	return 0
}

func distConnect(t *testing.T, p *distProvider, client byte) *RPCConn {
	t.Helper()
	tokens := []TokenBundle{nodeToken(t, seedOf(7), peerOf(client), distRights)}
	hc := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(client), Remote: p.n.PeerID}
	sc, err := DialHello(context.Background(), "tcp", p.n.Addresses[0], hc, Hello{TokenRefs: TokenRefsOf(tokens)})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(sc, nil, RPCConfig{Tokens: tokens})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func callCodeOf(err error) uint64 {
	var ce *CallError
	if errors.As(err, &ce) {
		return ce.Code
	}
	return 0
}

func TestBalancedCallRoundRobinAndLoad(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	a := distNode(t, 21, "a", `, "load": true, "hw": {"cpu": {"cores": 8, "score": 200}}`, false, nil)
	b2 := distNode(t, 22, "b", `, "load": true`, false, nil)
	c3 := distNode(t, 23, "c", ``, false, nil)
	conns := []*RPCConn{distConnect(t, a, 5), distConnect(t, b2, 5), distConnect(t, c3, 5)}
	b := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return conns }})
	defer CloseBalancer(b)
	got := map[any]bool{}
	for i := 0; i < 3; i++ {
		v, err := BalancedCall(ctx, b, "work", nil, BalanceOptions{Mode: "roundRobin"})
		if err != nil {
			t.Fatal(err)
		}
		got[v] = true
	}
	if len(got) != 3 {
		t.Fatal("round robin:", got)
	}
	ranked, _, _, err := BalancerCandidates(ctx, b, "work", KindCall, nil)
	if err != nil || len(ranked) != 3 {
		t.Fatal(ranked, err)
	}
	for _, r := range ranked {
		id := string(r.Candidate.ID)
		switch PeerID(id) {
		case a.n.PeerID:
			if r.Candidate.Load == nil || r.Candidate.Hw == nil || r.Candidate.Hw.CPU == nil || r.Candidate.Hw.CPU.Score == nil || *r.Candidate.Hw.CPU.Score != 200 {
				t.Fatalf("a: %+v", r.Candidate)
			}
		case c3.n.PeerID:
			if r.Candidate.Load != nil {
				t.Fatal("c has load false")
			}
		}
	}
	cores := uint64(64)
	if _, err := BalancedCall(ctx, b, "work", nil, BalanceOptions{Needs: &Needs{Must: &Requirement{CPU: &ReqCPU{Cores: &cores}}}}); callCodeOf(err) != 503 {
		t.Fatal("must:", err)
	}
	if _, err := BalancedCall(ctx, b, "nothing", nil, BalanceOptions{}); callCodeOf(err) != 503 {
		t.Fatal("unknown:", err)
	}
	k1, _ := BalancedCall(ctx, b, "work", nil, BalanceOptions{Mode: "key", Key: "customer-17"})
	for i := 0; i < 4; i++ {
		if v, _ := BalancedCall(ctx, b, "work", nil, BalanceOptions{Mode: "key", Key: "customer-17"}); v != k1 {
			t.Fatal("key:", v, k1)
		}
	}
}

func TestBalancedCallRetryAndPause(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var mu sync.Mutex
	busy := true
	x := distNode(t, 24, "x", ``, false, func() uint64 {
		mu.Lock()
		defer mu.Unlock()
		if busy {
			return 429
		}
		return 500
	})
	y := distNode(t, 25, "y", ``, false, nil)
	conns := []*RPCConn{distConnect(t, x, 5), distConnect(t, y, 5)}
	now := 0.0
	b := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return conns }, Now: func() float64 { return now }, Random: func() float64 { return 0 }})
	defer CloseBalancer(b)
	rr := BalanceOptions{Mode: "roundRobin"}
	// OnChoose names every chosen provider; the last one answered
	for i := 0; i < 3; i++ {
		var chosen []PeerID
		named := rr
		named.OnChoose = func(p PeerID) { chosen = append(chosen, p) }
		if v, err := BalancedCall(ctx, b, "work", nil, named); v != "y" {
			t.Fatal(v, err)
		}
		if len(chosen) == 0 || chosen[len(chosen)-1] != y.n.PeerID {
			t.Fatal("OnChoose", chosen)
		}
	}
	excludedAs := func(reason string) bool {
		_, ex, _, _ := BalancerCandidates(ctx, b, "work", KindCall, nil)
		return slices.ContainsFunc(ex, func(e Excluded) bool { return PeerID(e.ID) == x.n.PeerID && e.Reason == reason })
	}
	if !excludedAs("avoid") {
		t.Fatal("x not avoided after 429")
	}
	now += 6000
	mu.Lock()
	busy = false
	mu.Unlock()
	fails := 0
	for i := 0; i < 12 && fails < 3; i++ {
		v, err := BalancedCall(ctx, b, "work", nil, rr)
		if callCodeOf(err) == 500 {
			fails++
		} else if v != "y" {
			t.Fatal(v, err)
		}
	}
	if fails != 3 || !excludedAs("paused") {
		t.Fatal("not paused after 3 failures", fails)
	}
	now += 31_000
	yes := true
	for i := 0; i < 2; i++ {
		if v, err := BalancedCall(ctx, b, "work", nil, BalanceOptions{Mode: "roundRobin", Idempotent: &yes}); v != "y" {
			t.Fatal("idempotent:", v, err)
		}
	}
}

// A test call that tells nothing (NOTIFY, canceled) leaves the next call to be the test call.
func TestTestCallWithoutVerdict(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var broken atomic.Bool
	broken.Store(true)
	x := distNode(t, 30, "x", ``, false, func() uint64 {
		if broken.Load() {
			return 500
		}
		return 0
	})
	conns := []*RPCConn{distConnect(t, x, 5)}
	now := 0.0
	b := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return conns }, Now: func() float64 { return now }})
	defer CloseBalancer(b)
	for _, want := range []uint64{500, 500, 500, 503} {
		if _, err := BalancedCall(ctx, b, "work", nil, BalanceOptions{}); callCodeOf(err) != want {
			t.Fatal(err, "expected", want)
		}
	}
	now += 31_000
	broken.Store(false)
	if err := BalancedNotify(ctx, b, "ping", []any{"probe"}, BalanceOptions{}); err != nil {
		t.Fatal(err)
	}
	canceled, stop := context.WithCancel(ctx)
	if _, err := BalancedCall(canceled, b, "work", nil, BalanceOptions{OnChoose: func(PeerID) { stop() }}); err == nil || callCodeOf(err) == CodeUnreachable {
		t.Fatal(err)
	}
	if v, err := BalancedCall(ctx, b, "work", nil, BalanceOptions{}); v != "x" {
		t.Fatal(v, err)
	}
}

func TestBalancerOnlyProviders(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	a := distNode(t, 26, "a", ``, false, nil)
	b2 := distNode(t, 27, "b", ``, false, nil)
	ca := distConnect(t, a, 5)
	dialed := 0
	b := NewBalancer(BalancerOptions{
		Conns:     func() []*RPCConn { return []*RPCConn{ca} },
		Providers: []PeerID{b2.n.PeerID},
		Only:      true,
		Dial: func(context.Context, PeerID) (*RPCConn, error) {
			dialed++
			return distConnect(t, b2, 6), nil
		},
	})
	defer CloseBalancer(b)
	for i := 0; i < 4; i++ {
		if v, err := BalancedCall(ctx, b, "work", nil, BalanceOptions{}); v != "b" {
			t.Fatal(v, err)
		}
	}
	if dialed != 1 {
		t.Fatal("dialed", dialed)
	}
}

func TestBalancedStreams(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	x := distNode(t, 28, "x", ``, false, func() uint64 { return 429 })
	y := distNode(t, 29, "y", ``, false, nil)
	conns := []*RPCConn{distConnect(t, x, 5), distConnect(t, y, 5)}
	b := NewBalancer(BalancerOptions{Conns: func() []*RPCConn { return conns }})
	defer CloseBalancer(b)
	for i := 0; i < 2; i++ {
		s, err := BalancedSource(ctx, b, "count", nil, BalanceOptions{Mode: "roundRobin"})
		if err != nil {
			t.Fatal(err)
		}
		var items []any
		for v, err := range Items(ctx, s) {
			if err != nil {
				t.Fatal(err)
			}
			items = append(items, v)
		}
		if fmt.Sprint(items) != "[y0 y1 y2]" {
			t.Fatal(items)
		}
		if r, err := StreamResult(ctx, s); r != "y" {
			t.Fatal(r, err)
		}
	}
	sum, err := BalancedSink(ctx, b, "sum", nil, slices.Values([]any{1, 2, 3}), BalanceOptions{})
	if err != nil || (sum != "x:6" && sum != "y:6") {
		t.Fatal(sum, err)
	}
	d, err := BalancedDuplex(ctx, b, "pipe", nil, BalanceOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := StreamSend(ctx, d, "hi"); err != nil {
		t.Fatal(err)
	}
	StreamCloseSend(d)
	var out []any
	for v, err := range Items(ctx, d) {
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, v)
	}
	if len(out) != 1 || (out[0] != "x:hi" && out[0] != "y:hi") {
		t.Fatal(out)
	}
	if err := BalancedNotify(ctx, b, "ping", []any{"n1"}, BalanceOptions{}); err != nil {
		t.Fatal(err)
	}
	total := func() int {
		x.mu.Lock()
		y.mu.Lock()
		defer x.mu.Unlock()
		defer y.mu.Unlock()
		return len(x.seen) + len(y.seen)
	}
	for i := 0; i < 50 && total() == 0; i++ {
		time.Sleep(20 * time.Millisecond)
	}
	if total() != 1 {
		t.Fatal("notify", total())
	}
}

func TestOutcomeOfAndNeedsFor(t *testing.T) {
	for _, c := range []struct {
		err  error
		want string
	}{{NewCallError(429, ""), "429"}, {NewCallError(502, ""), "conn"}, {NewCallError(504, ""), "timeout"}, {NewCallError(1001, ""), "other"}, {errors.New("socket"), "conn"}} {
		if got := OutcomeOf(c.err); got != c.want {
			t.Fatal(c.err, got)
		}
	}
	n := NeedsFor(map[string]any{"must": map[string]any{"ram": uint64(1024)}, "important": []any{"ram"}}, &Needs{Important: []string{"cpu"}})
	if n.Must == nil || n.Must.RAM == nil || *n.Must.RAM != 1024 || fmt.Sprint(n.Important) != "[cpu]" {
		t.Fatalf("%+v", n)
	}
}
