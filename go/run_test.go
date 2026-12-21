package alligator

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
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
