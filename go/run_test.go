package alligator

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// Same as js/src/run.test.ts: node.json with own methods, admin API and output checks.
func TestRunNode(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat("09", 32)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// local transport: no token needed (11.1); over TCP the node needs tokens for app methods
	local := filepath.Join(dir, "node.sock")
	if runtime.GOOS == "windows" {
		b := make([]byte, 6)
		rand.Read(b)
		local = LocalPipePrefix + "run-test-" + hex.EncodeToString(b)
	}
	cfg, _ := json.Marshal(map[string]any{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
		"listen": []string{"/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0"}, "mdns": false, "local": local})
	if err := os.WriteFile(filepath.Join(dir, "node.json"), cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var hooked []string
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{
		Methods: []ServiceMethod{
			{Name: "echo", ID: 8, Describe: map[string]any{"desc": "returns the argument"},
				Handler: func(_ context.Context, c Request) (any, error) { return c.Args[0], nil }},
			{Name: "count", ID: 9, Describe: map[string]any{"result": map[string]any{"t": "uint"}},
				Handler: func(context.Context, Request) (any, error) { return "not a number", nil }},
		},
		OnHandlerError: func(m string, err error) {
			mu.Lock()
			hooked = append(hooked, m+": "+err.Error())
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	closed := false
	defer func() {
		if !closed {
			CloseNode(n)
		}
	}()
	if len(n.Addresses) != 2 {
		t.Fatal("every listen address", n.Addresses)
	}
	for _, a := range n.Addresses {
		if !strings.HasPrefix(a, "127.0.0.1:") || strings.HasSuffix(a, ":0") {
			t.Fatal("bound address", a)
		}
	}
	if len(n.Discovery) != 0 {
		t.Fatal("discovery", n.Discovery)
	}
	if n.Local != local {
		t.Fatal("local", n.Local)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	hs := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: bytes.Repeat([]byte{3}, 32), Remote: n.PeerID}
	sc, err := DialHello(ctx, "tcp", n.Addresses[1], hs, Hello{})
	if err != nil {
		t.Fatal("handshake over TCP:", err)
	}
	tcp := ServeRPC(sc, nil, RPCConfig{})
	defer CloseRPC(tcp)
	if sc.RemotePeerID != n.PeerID {
		t.Fatal("remote peer over TCP")
	}
	lc, err := DialHelloLocal(ctx, local, hs, Hello{})
	if err != nil {
		t.Fatal("handshake over the local transport:", err)
	}
	c := ServeRPC(lc, nil, RPCConfig{})
	defer CloseRPC(c)
	if v, err := InvokeName(ctx, c, "echo", []any{"hi"}); err != nil || v != "hi" {
		t.Fatal("echo", v, err)
	}
	d, err := Describe(ctx, c)
	if err != nil {
		t.Fatal("$describe", err)
	}
	dm, _ := d.(map[any]any)
	if _, ok := dm["admin.status"]; !ok {
		t.Fatal("admin API next to the own methods")
	}
	if _, ok := dm["echo"]; !ok {
		t.Fatal("own method in $describe")
	}
	_, err = InvokeName(ctx, c, "count", nil)
	var ce *CallError
	if !errors.As(err, &ce) || ce.Code != CodeInternal {
		t.Fatal("count", err)
	}
	mu.Lock()
	got := strings.Join(hooked, "|")
	mu.Unlock()
	if got != "count: result: type" {
		t.Fatal("hook", got)
	}
	// Close ends the open connections and the listeners.
	done := make(chan struct{})
	go func() {
		CloseNode(n)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("CloseNode hangs")
	}
	closed = true
	select {
	case <-RPCDone(c):
	case <-time.After(10 * time.Second):
		t.Fatal("connection still open after CloseNode")
	}
	CloseNode(n) // twice does nothing
}

// Same as js/src/run.test.ts: no description of a built-in method names a PLANUNG id (BA4).
func TestBuiltInDescriptionsWithoutPlanungIDs(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat("08", 32)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// macOS allows only 104 bytes for a socket path, and t.TempDir() contains the test's name
	local := shortLocalPath(t)
	cfg, _ := json.Marshal(map[string]any{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
		"listen": []string{"/ip4/127.0.0.1/tcp/0"}, "mdns": false, "local": local,
		"invite": map[string]any{"groups": []string{"g"}}})
	if err := os.WriteFile(filepath.Join(dir, "node.json"), cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseNode(n)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	hs := HandshakeConfig{Profile: ProfileClassic, AppKey: "test", Seed: bytes.Repeat([]byte{3}, 32), Remote: n.PeerID}
	lc, err := DialHelloLocal(ctx, local, hs, Hello{})
	if err != nil {
		t.Fatal(err)
	}
	c := ServeRPC(lc, nil, RPCConfig{})
	defer CloseRPC(c)
	d, err := Describe(ctx, c)
	if err != nil {
		t.Fatal("$describe", err)
	}
	dm, _ := d.(map[any]any)
	for _, m := range []string{"node.conn.hold", "node.invite.renew", "admin.invites.lost"} {
		if _, ok := dm[m]; !ok {
			t.Fatal("missing in $describe:", m)
		}
	}
	var descs []string
	var walk func(v any)
	walk = func(v any) {
		switch x := v.(type) {
		case map[any]any:
			for k, y := range x {
				if s, ok := y.(string); ok && k == "desc" {
					descs = append(descs, s)
					continue
				}
				walk(y)
			}
		case map[string]any:
			for k, y := range x {
				if s, ok := y.(string); ok && k == "desc" {
					descs = append(descs, s)
					continue
				}
				walk(y)
			}
		case []any:
			for _, y := range x {
				walk(y)
			}
		}
	}
	walk(d)
	if len(descs) < 40 {
		t.Fatal("descriptions", len(descs))
	}
	re := regexp.MustCompile(`PLANUNG|\([A-Z]{2,3}[0-9]+`)
	for _, s := range descs {
		if re.MatchString(s) {
			t.Error("PLANUNG id in a description:", s)
		}
	}
}

// Same cases as in js/src/run.test.ts.
func TestOthersMayRead(t *testing.T) {
	for _, x := range []struct {
		mode      fs.FileMode
		own, want bool
	}{{0o600, true, false}, {0o400, true, false}, {0o640, true, true}, {0o644, true, true}, {0o604, true, true}, {0o440, false, false}, {0o444, false, true}, {0o777, false, true}, {0o620, true, false}} {
		if othersMayRead(x.mode, x.own) != x.want {
			t.Errorf("%o %v: not %v", x.mode, x.own, x.want)
		}
	}
}

// Same as in js/src/run.test.ts: a missing seed file is created at the first start, and only then.
func TestRunNodeCreatesSeed(t *testing.T) {
	dir := t.TempDir()
	path, seed := filepath.Join(dir, "node.json"), filepath.Join(dir, "node.seed")
	write := func(access string) {
		cfg := `{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false` + access + `}`
		if err := os.WriteFile(path, []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	start := func() *RunningNode {
		t.Helper()
		n, err := RunNode(path, RunOptions{})
		if err != nil {
			t.Fatal(err)
		}
		CloseNode(n)
		return n
	}
	// any other error: nothing is created
	write(`, "access": "access.datalog"`)
	if _, err := RunNode(path, RunOptions{}); err == nil || !strings.Contains(err.Error(), "access.datalog not readable") {
		t.Fatalf("%v", err)
	}
	if _, err := os.Stat(seed); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("seed created in spite of an error: %v", err)
	}
	write("")
	first := start()
	text, _ := os.ReadFile(seed)
	if !first.NewKey || !regexp.MustCompile("^[0-9a-f]{64}\n$").Match(text) {
		t.Fatalf("NewKey %v, seed file of %d bytes", first.NewKey, len(text))
	}
	if st, _ := os.Stat(seed); runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", st.Mode())
	}
	if second := start(); second.NewKey || second.Peer != first.Peer {
		t.Fatalf("second start: NewKey %v, same peer %v", second.NewKey, second.Peer == first.Peer)
	}
	// other users may read it: the node says so (Windows: the mode says nothing)
	for _, x := range []struct {
		mode fs.FileMode
		want bool
	}{{0o644, true}, {0o640, true}, {0o600, false}} {
		if err := os.Chmod(seed, x.mode); err != nil {
			t.Fatal(err)
		}
		if n := start(); n.SeedReadable != (x.want && runtime.GOOS != "windows") {
			t.Fatalf("mode %o: SeedReadable %v", x.mode, n.SeedReadable)
		}
	}
	// a broken seed file is an error and stays
	os.WriteFile(seed, []byte("too short"), 0o600)
	if _, err := RunNode(path, RunOptions{}); err == nil || !strings.Contains(err.Error(), "64 hex characters") {
		t.Fatalf("%v", err)
	}
	if b, _ := os.ReadFile(seed); string(b) != "too short" {
		t.Fatal("broken seed file overwritten")
	}
}

// Same as in js/src/run.test.ts: a second process with the same key (SPEC 11.1).
func TestRunNodeTwiceSaysWhy(t *testing.T) {
	dir := t.TempDir()
	write := func(name, local string) string {
		d := filepath.Join(dir, name)
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
		cfg := `{"v": 1, "seed": "node.seed", "appKey": "twice-go", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false` + local + "}"
		os.WriteFile(filepath.Join(d, "node.seed"), []byte(strings.Repeat("08", 32)+"\n"), 0o600)
		os.WriteFile(filepath.Join(d, "node.json"), []byte(cfg), 0o600)
		return filepath.Join(d, "node.json")
	}
	a, b := write("a", ""), write("b", `, "local": false`)
	first, err := RunNode(a, RunOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseNode(first)
	if _, err := RunNode(a, RunOptions{}); err == nil || !strings.Contains(err.Error(), "Is this node already running?") {
		t.Fatalf("%v", err)
	}
	second, err := RunNode(b, RunOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseNode(second)
	if second.Peer != first.Peer {
		t.Fatal("different peers")
	}
}
