package alligator

// Own tokens of a running node: read again from held/, reported before they end (PLANUNG SA2), and
// named as the reason when a peer refuses the node (SA3). Same as js/src/held-watch.test.ts.

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"
)

// heldUntil is the code of a token with these rights that ends then.
func heldUntil(rights string, until time.Time) string {
	return fmt.Sprintf("%s check if time($t), $t < %s;", rights, until.UTC().Format(time.RFC3339))
}

func putHeld(t *testing.T, n *RunningNode, seed byte, code string) []byte {
	t.Helper()
	b := nodeToken(t, seedOf(7), peerOf(seed), code)
	if err := saveHeld(HeldDir(n.Setup.Path), b); err != nil {
		t.Fatal(err)
	}
	return TokenRef(b.Token)
}

func TestTokenPutIntoHeld(t *testing.T) {
	ctx := context.Background()
	fast := RunOptions{KeyTick: 20 * time.Millisecond}
	b := findNode(t, 3, map[string]any{"connect": false}, "", fast)
	// the token of another instance of the service is in the same folder: b does not take it (SA5)
	putHeld(t, b, 9, `right("x");`)
	a := findNode(t, 2, map[string]any{"connect": false}, `right("admin.tokens.ls");`, fast)
	at := ConnectOptions{Addrs: [][]byte{addrOfNode(t, b)}}
	refs := func() []any {
		t.Helper()
		v, err := NodeCall(ctx, a, b.PeerID, "admin.tokens.ls", nil, at)
		if err != nil {
			t.Fatal(err)
		}
		return v.([]any)
	}
	if got := refs(); len(got) != 0 {
		t.Fatal(got)
	}
	conn := NodeConns(a, b.PeerID)[0]
	echo := func() error {
		_, err := NodeCall(ctx, a, b.PeerID, "echo", []any{"x"}, at)
		return err
	}
	var ce *CallError
	if err := echo(); !errors.As(err, &ce) || ce.Code != CodeForbidden {
		t.Fatal(err)
	}
	putHeld(t, a, 2, `right("echo");`)
	eventually(t, "the second token counts", func() bool { return echo() == nil })
	if NodeConns(a, b.PeerID)[0] != conn {
		t.Fatal("another connection")
	}
	// gone from the folder: not shown any more
	ref := putHeld(t, b, 3, `right("x");`)
	eventually(t, "b reads its own", func() bool { return len(refs()) > 0 })
	if got := refs(); !reflect.DeepEqual(got, []any{ref}) {
		t.Fatal(got)
	}
	os.Remove(filepath.Join(HeldDir(b.Setup.Path), hex.EncodeToString(ref)))
	eventually(t, "b forgets it", func() bool { return len(refs()) == 0 })
	// nor when it starts
	CloseNode(b)
	again, err := RunNode(b.Setup.Path, RunOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer CloseNode(again)
	if n := len(again.Setup.held); n != 0 {
		t.Fatal("tokens of others:", n)
	}
}

func TestTokenEndIsReported(t *testing.T) {
	ctx := context.Background()
	var mu sync.Mutex
	now, told := time.Now(), []TokenEnd(nil)
	later := func(d time.Duration) {
		mu.Lock()
		defer mu.Unlock()
		now = now.Add(d)
	}
	reported := func() []TokenEnd {
		mu.Lock()
		defer mu.Unlock()
		return told
	}
	a := findNode(t, 2, map[string]any{"connect": false}, "", RunOptions{KeyTick: 20 * time.Millisecond, Now: func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}, OnTokenEnds: func(e TokenEnd) {
		mu.Lock()
		defer mu.Unlock()
		told = append(told, e)
	}})
	b := findNode(t, 3, map[string]any{"connect": false}, `right("admin.status");`, RunOptions{})
	const day = 24 * time.Hour
	until := time.Unix(now.Unix(), 0).Add(20 * day)
	putHeld(t, a, 2, heldUntil(`right("echo");`, now.Add(80*day)))
	ref := putHeld(t, a, 2, heldUntil(`right("echo");`, until))
	status := func() any {
		t.Helper()
		v, err := NodeCall(ctx, b, a.PeerID, "admin.status", nil, ConnectOptions{Addrs: [][]byte{addrOfNode(t, a)}})
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[any]any)["tokens-end"]
	}
	if got := status(); len(got.([]any)) != 0 {
		t.Fatal(got)
	}
	later(20*day - TokenEndsSoon)
	eventually(t, "reported", func() bool { return len(reported()) > 0 })
	time.Sleep(100 * time.Millisecond)
	if got := reported(); len(got) != 1 || !bytes.Equal(got[0].Ref, ref) || !got[0].Until.Equal(until) || got[0].Peer != "" {
		t.Fatal(got)
	}
	text := fmt.Sprint(TokenEnd{Until: time.Unix(1_800_000_000, 0), Peer: b.PeerID})
	if want := "a token of this node for " + b.Peer + " is valid until 2027-01-15T08:00:00Z"; text != want {
		t.Fatal(text)
	}
	if got := status(); !reflect.DeepEqual(got, []any{map[any]any{"ref": ref, "until": uint64(until.Unix())}}) {
		t.Fatal(got)
	}
	later(TokenEndsSoon)
	eventually(t, "ended", func() bool { return len(reported()) == 2 })
}

func TestMissingTokenIsTheReason(t *testing.T) {
	short := map[string]any{"connect": false, "limits": map[string]any{"datalogTimeMs": 1000, "admissionS": 1}}
	b := findNode(t, 3, short, "", RunOptions{})
	for _, x := range []struct {
		seed byte
		code string
		want CallError
	}{
		{2, "", CallError{CodeConnectionLost, "this node has no token for this peer"}},
		{4, heldUntil(`right("echo");`, time.Now().Add(-time.Hour)), CallError{CodeForbidden, "the token of this node for this peer has ended"}},
	} {
		a := findNode(t, x.seed, map[string]any{"connect": false}, x.code, RunOptions{})
		_, err := NodeCall(context.Background(), a, b.PeerID, "echo", []any{"x"}, ConnectOptions{Addrs: [][]byte{addrOfNode(t, b)}})
		var ce *CallError
		if !errors.As(err, &ce) || *ce != x.want {
			t.Fatal(err)
		}
	}
}
