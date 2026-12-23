package alligator

import (
	"context"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// loadNode runs a node with RunNode over TCP (root 7) and returns it with a dial function.
func loadNode(t *testing.T, extra string) (*RunningNode, func(client byte, code string) *RPCConn) {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	dir := nodeDir(t, `, "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["`+RootIDText(rootID)+`"], "limits": {"datalogTimeMs": 1000}`+extra, "")
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{
		{Name: "echo", ID: 8, Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
		{Name: "slow", ID: 9, Handler: func(context.Context, Request) (any, error) { time.Sleep(400 * time.Millisecond); return nil, nil }},
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	dial := func(client byte, code string) *RPCConn {
		var tokens []TokenBundle
		if code != "" {
			tokens = []TokenBundle{nodeToken(t, seedOf(7), peerOf(client), code)}
		}
		hc := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: seedOf(client), Remote: n.PeerID}
		sc, err := DialHello(context.Background(), "tcp", n.Addresses[0], hc, Hello{TokenRefs: TokenRefsOf(tokens)})
		if err != nil {
			t.Fatal(err)
		}
		c := ServeRPC(sc, nil, RPCConfig{Tokens: tokens})
		t.Cleanup(func() { CloseRPC(c) })
		return c
	}
	return n, dial
}

func TestLoadMethods(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, dial := loadNode(t, `, "load": true, "hw": {"cpu": {"cores": 8, "score": 200}, "ram": 32768, "net": {"up": 10000, "down": 50000}}`)
	app := dial(3, `right("echo"); right("slow");`)
	v, err := InvokeName(ctx, app, "node.load.get", nil)
	if err != nil {
		t.Fatal(err)
	}
	l, hw, err := ParseLoad(v)
	if err != nil {
		t.Fatal(err)
	}
	if l.Max != 64 || l.Open != 0 {
		t.Fatal("open/max (the asking call does not count, BA7)", l.Open, l.Max)
	}
	want, _ := ParseHw(map[string]any{"cpu": map[string]any{"cores": 8, "score": 200}, "ram": 32768, "net": map[string]any{"up": 10000, "down": 50000}})
	if !reflect.DeepEqual(hw, want) {
		t.Fatalf("hw %+v", hw)
	}
	if l.RAM != nil && *l.RAM%64 != 0 || l.Net == nil || *l.Net%1000 != 0 || *l.Net > 10000 || l.GPU != nil {
		t.Fatalf("load %+v", l)
	}
	if c := callCode(dial(4, `right("admin.status");`), "node.load.get"); c != CodeForbidden {
		t.Fatal("admin rights only:", c)
	}
	loadOnly := dial(5, `right("node.load.get");`)
	if c := callCode(loadOnly, "node.load.get"); c != 0 {
		t.Fatal("own right:", c)
	}
	if c := callCode(loadOnly, "echo", "x"); c != CodeForbidden {
		t.Fatal(c)
	}
	s, err := OpenStreamName(ctx, app, "node.load.watch", nil)
	if err != nil {
		t.Fatal(err)
	}
	first, err := StreamRecv(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := mapGet(first, "hw"); !ok {
		t.Fatal("first item with hw", first)
	}
	if fl, _, err := ParseLoad(first); err != nil || fl.Open != 0 {
		t.Fatal("the watch does not count (BA7)", fl, err)
	}
	during, err := InvokeName(ctx, loadOnly, "node.load.get", nil)
	if err != nil {
		t.Fatal(err)
	}
	if dl, _, err := ParseLoad(during); err != nil || dl.Open != 0 {
		t.Fatal("nor the watch of another connection", dl, err)
	}
	slow := make(chan error, 1)
	go func() { _, err := InvokeName(ctx, app, "slow", nil); slow <- err }()
	busy := uint64(0)
	for i := 0; i < 30 && busy == 0; i++ {
		v, err := InvokeName(ctx, loadOnly, "node.load.get", nil)
		if err != nil {
			t.Fatal(err)
		}
		bl, _, _ := ParseLoad(v)
		if busy = bl.Open; busy == 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
	if busy != 1 {
		t.Fatal("a running call of the application counts", busy)
	}
	if err := <-slow; err != nil {
		t.Fatal(err)
	}
	s2, err := OpenStreamName(ctx, app, "node.load.watch", nil)
	if err == nil {
		_, err = StreamRecv(ctx, s2)
	}
	if codeOfErr(err) != CodeTooMany {
		t.Fatal("second node.load.watch:", err)
	}
	s3, err := OpenStreamName(ctx, loadOnly, "node.load.watch", nil)
	if err == nil {
		_, err = StreamRecv(ctx, s3)
	}
	if codeOfErr(err) != CodeForbidden {
		t.Fatal("node.load.watch without right:", err)
	}
}

func mapGet(v any, k string) (any, bool) {
	switch m := v.(type) {
	case map[any]any:
		x, ok := m[k]
		return x, ok
	case map[string]any:
		x, ok := m[k]
		return x, ok
	}
	return nil, false
}

func TestLoadMissingWithoutFlag(t *testing.T) {
	_, dial := loadNode(t, "")
	if c := callCode(dial(3, `right("echo");`), "node.load.get"); c != CodeNotFound {
		t.Fatal(c)
	}
}

func TestNodePrefixes(t *testing.T) {
	dir := nodeDir(t, `, "mdns": false, "local": false`, "")
	h := func(context.Context, Request) (any, error) { return nil, nil }
	for _, name := range []string{"node.load.get", "node.x", "admin.x"} {
		if _, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{{Name: name, ID: 8, Handler: h}}}); err == nil {
			t.Fatal(name)
		}
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: []ServiceMethod{{Name: "load", ID: 8, Handler: h}, {Name: "load.x", ID: 9, Handler: h}}})
	if err != nil {
		t.Fatal(err)
	}
	CloseNode(n)
}

func TestMeasureLoadNet(t *testing.T) {
	now := time.Unix(1000, 0)
	m := NewLoadMeter(&Hw{Net: &HwNet{Up: 1000, Down: 1000}}, 8, func() uint64 { return 3 })
	m.Now = func() time.Time { return now }
	m.base.at = now
	m.base.sent = BytesSent() - 300*1024
	now = now.Add(time.Second)
	l := MeasureLoad(m)
	if l.Net == nil || *l.Net != 700 || l.Open != 3 || l.Max != 8 || !m.base.at.Equal(now) {
		t.Fatalf("%+v", l)
	}
	if MeasureLoad(NewLoadMeter(nil, 8, func() uint64 { return 0 })).Net != nil {
		t.Fatal("without hw.net no net")
	}
}

func TestLoadChanged(t *testing.T) {
	u := func(n uint64) *uint64 { return &n }
	base := func() *Load { return &Load{CPU: u(50), RAM: u(1000), Net: u(500), Open: 0, Max: 64} }
	cases := []struct {
		f    func(*Load)
		want bool
	}{
		{func(*Load) {}, false},
		{func(l *Load) { l.CPU = u(60) }, true},
		{func(l *Load) { l.CPU = u(59) }, false},
		{func(l *Load) { l.RAM = u(1100) }, true},
		{func(l *Load) { l.RAM = u(1099) }, false},
		{func(l *Load) { l.Open = 7 }, true},
		{func(l *Load) { l.Open = 6 }, false},
		{func(l *Load) { l.Max = 65 }, true},
		{func(l *Load) { l.CPU = nil }, true},
	}
	for i, c := range cases {
		b := base()
		c.f(b)
		if got := LoadChanged(base(), b); got != c.want {
			t.Error(fmt.Sprint(i), got)
		}
	}
}
