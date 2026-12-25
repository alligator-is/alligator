package alligator

// Ending a node: limits.closeWaitS (SPEC 6.6, 11.4, PLANUNG KP3).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const closeRights = `right("echo"); right("slow"); right("chain");`

// closeNodeWith is a node like findNode with its own methods and limits.closeWaitS.
func closeNodeWith(t *testing.T, seed byte, closeWaitS int, methods []ServiceMethod) *RunningNode {
	t.Helper()
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	b, _ := json.Marshal(map[string]any{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": []string{"/ip4/127.0.0.1/tcp/0"},
		"mdns": false, "local": false, "roots": []string{RootIDText(rootID)}, "limits": map[string]any{"datalogTimeMs": 1000, "closeWaitS": closeWaitS}})
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "node.json"), b, 0o600)
	os.WriteFile(filepath.Join(dir, "node.seed"), []byte(strings.Repeat(fmt.Sprintf("%02x", seed), 32)+"\n"), 0o600)
	if err := saveHeld(HeldDir(filepath.Join(dir, "node.json")), nodeToken(t, seedOf(7), peerOf(seed), closeRights)); err != nil {
		t.Fatal(err)
	}
	n, err := RunNode(filepath.Join(dir, "node.json"), RunOptions{Methods: methods})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseNode(n) })
	return n
}

type closeAnswer struct {
	v   any
	err error
}

func callInBackground(from, to *RunningNode, name string, addr [][]byte) <-chan closeAnswer {
	got := make(chan closeAnswer, 1)
	go func() {
		v, err := NodeCall(context.Background(), from, to.PeerID, name, nil, ConnectOptions{Addrs: addr})
		got <- closeAnswer{v, err}
	}()
	return got
}

func TestCloseNodeWaitsForARunningCall(t *testing.T) {
	c := findNode(t, 4, nil, closeRights, RunOptions{})
	var b, a *RunningNode
	started := make(chan bool, 1)
	a = closeNodeWith(t, 2, 20, []ServiceMethod{{Name: "chain", ID: 8, Handler: func(ctx context.Context, _ Request) (any, error) {
		started <- true
		time.Sleep(3 * time.Second) // longer than the default of 2 s
		// the node already ends, and it has no connection to c yet
		return NodeCall(ctx, a, c.PeerID, "echo", []any{"done"}, ConnectOptions{Addrs: [][]byte{addrOfNode(t, c)}})
	}}})
	b = findNode(t, 3, nil, closeRights, RunOptions{})
	got := callInBackground(b, a, "chain", [][]byte{addrOfNode(t, a)})
	<-started
	start := time.Now()
	CloseNode(a)
	took := time.Since(start)
	if r := <-got; r.err != nil || r.v != "done" {
		t.Fatalf("the running call: %v %v", r.v, r.err)
	}
	if took < 2500*time.Millisecond || took > 8*time.Second {
		t.Fatalf("closed after %v, not when the call was done", took)
	}
	if _, err := NodeConnect(context.Background(), b, a.PeerID, ConnectOptions{Addrs: [][]byte{addrOfNode(t, a)}, Timeout: time.Second}); err == nil {
		t.Fatal("the ended node still accepts connections")
	}
}

func TestCloseNodeEndsAfterCloseWaitS(t *testing.T) {
	started := make(chan bool, 1)
	slow := []ServiceMethod{{Name: "slow", ID: 8, Handler: func(ctx context.Context, _ Request) (any, error) {
		started <- true
		<-ctx.Done()
		return nil, ctx.Err()
	}}}
	a := closeNodeWith(t, 2, 1, slow)
	b := findNode(t, 3, nil, closeRights, RunOptions{})
	got := callInBackground(b, a, "slow", [][]byte{addrOfNode(t, a)})
	<-started
	start := time.Now()
	CloseNode(a)
	if took := time.Since(start); took < 900*time.Millisecond || took > 6*time.Second {
		t.Fatalf("closed after %v instead of about 1 s", took)
	}
	var ce *CallError
	if r := <-got; !errors.As(r.err, &ce) || ce.Code != CodeConnectionLost {
		t.Fatalf("the call that took too long: %v", r.err)
	}
}

func TestCloseNodeWithoutCallsIsQuick(t *testing.T) {
	a := closeNodeWith(t, 2, 3600, []ServiceMethod{{Name: "echo", ID: 8, Handler: func(_ context.Context, r Request) (any, error) { return r.Args[0], nil }}})
	b := findNode(t, 3, nil, closeRights, RunOptions{})
	c, err := NodeConnect(context.Background(), b, a.PeerID, ConnectOptions{Addrs: [][]byte{addrOfNode(t, a)}})
	if err != nil {
		t.Fatal(err)
	}
	h := OpenHold(c) // a call of the node itself, not of the application
	waitLong(t, "held", 5*time.Second, func() bool { return heldConn(liveConn(a, b.PeerID)) })
	start := time.Now()
	CloseNode(a)
	if took := time.Since(start); took > 4*time.Second {
		t.Fatalf("closed after %v", took)
	}
	<-h.Done
}
