package alligator

// What a node does with data of a stranger (PLANUNG IN6 to IN17).

import (
	"bytes"
	"context"
	"fmt"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestClaimedCountsTakeNoMemory(t *testing.T) { // IN6
	// 40 levels, each claims as many entries as bytes are left
	for name, head := range map[string]byte{"arrays": 0x99, "maps": 0xb9} {
		b := bytes.Repeat([]byte{0xff}, 65_000)
		p := 0
		for range MaxDepth - 1 {
			n := len(b) - p - 3
			if head == 0xb9 {
				n /= 2
			}
			b[p], b[p+1], b[p+2] = head, byte(n>>8), byte(n)
			p += 3
			if head == 0xb9 {
				b[p] = 0 // the key
				p++
			}
		}
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		if _, err := DecodeValue(b); err == nil {
			t.Error(name, "valid")
		}
		runtime.ReadMemStats(&after)
		if kb := (after.TotalAlloc - before.TotalAlloc) >> 10; kb > 2000 {
			t.Error(name, "took", kb, "KB")
		}
	}
}

func TestSchemaWorkHasALimit(t *testing.T) { // IN9
	typ := func(s string) map[any]any { return map[any]any{"t": s} }
	array := func(items any) map[any]any { return map[any]any{"t": "array", "items": items} }
	repeat := func(v any, n int) []any { return slices.Repeat([]any{v}, n) }
	wide := func(n int) map[any]any {
		return map[any]any{"t": "union", "elems": append(repeat(typ("null"), n-1), typ("int"))}
	}
	// 1 for the array, then for each element 1 and 1000 forms: exactly a million
	if e := CheckSchema(array(wide(1000)), repeat(uint64(1), 999)); e != nil {
		t.Error(e)
	}
	if e := CheckSchema(array(wide(1000)), repeat(uint64(1), 1000)); e == nil || e.Reason != "work" || fmt.Sprint(e.Path) != "[999]" {
		t.Error(e)
	}
	many := func(n int, v any) map[any]any {
		m := map[any]any{}
		for i := range n {
			m[fmt.Sprint("k", i)] = v
		}
		return m
	}
	numbers := make([]any, 20_000)
	for i := range numbers {
		numbers[i] = uint64(i + 10)
	}
	opt := map[any]any{"t": "int", "opt": true}
	keys := many(20_000, uint64(1))
	keys["t"] = "int"
	start := time.Now()
	for _, x := range []struct {
		schema, v any
		want      string
	}{
		{array(map[any]any{"t": "enum", "enum": numbers}), repeat(uint64(20_009), 20_000), ""},
		{array(map[any]any{"t": "enum", "enum": numbers}), repeat(uint64(1), 20_000), "enum"},
		{map[any]any{"t": "union", "elems": repeat(map[any]any{"t": "struct", "fields": map[any]any{}}, 7000)}, many(10_000, uint64(1)), "work"},
		{array(map[any]any{"t": "struct", "fields": many(5000, opt)}), repeat(map[any]any{}, 5000), "work"},
		{array(map[any]any{"t": "tuple", "elems": repeat(opt, 5000)}), repeat([]any{}, 5000), "work"},
		{map[any]any{"t": "union", "elems": repeat(map[any]any{"t": "enum", "enum": []any{uint64(1)}}, 5000)}, make([]byte, 60_000), "work"},
		{array(keys), repeat(uint64(1), 5000), "work"},
	} {
		got := ""
		if e := CheckSchema(x.schema, x.v); e != nil {
			got = e.Reason
		}
		if got != x.want {
			t.Errorf("%q, not %q", got, x.want)
		}
	}
	if d := time.Since(start); d > 10*time.Second {
		t.Error(d)
	}
}

func TestLocalPathStaysOnThisMachine(t *testing.T) { // IN10
	path := func(s string) (string, error) {
		b, err := ParseMultiaddr("/unix/" + s)
		if err != nil {
			t.Fatal(s, err)
		}
		_, p, err := DialTarget(b)
		return p, err
	}
	for s, want := range map[string]string{`\\.\pipe\alligator-1`: `\\.\pipe\alligator-1`, "run/node.sock": "/run/node.sock"} {
		if p, err := path(s); err != nil || p != want {
			t.Error(s, p, err)
		}
	}
	for _, s := range []string{`\\host\pipe\x`, "/host/pipe/x", `\\.\UNC\host\pipe\x`, `\\.\pipe\..\UNC\host\pipe\x`, `\\.\pipe\a/../x`, `\\?\UNC\host\pipe\x`, `\\.\pipe\`} {
		if p, err := path(s); err == nil {
			t.Error(s, "leads to", p)
		}
	}
	if runtime.GOOS == "windows" {
		if _, err := DialLocal(context.Background(), `\\host.invalid\pipe\x`); err == nil || !strings.Contains(err.Error(), "only a named pipe") {
			t.Error(err)
		}
	}
}

func TestErrorTextIsCutOff(t *testing.T) { // IN12
	long, want := strings.Repeat("\u00fc", 2000), strings.Repeat("\u00fc", 512)
	sent, err := EncodeFrames(Frame{Type: FrameError, ID: 1, Code: 400, Message: long, HasMessage: true})
	if err != nil || len(sent) > 1040 {
		t.Fatal(len(sent), err)
	}
	raw, _ := EncodeValue([]any{uint64(4), uint64(1), uint64(400), long})
	for _, b := range [][]byte{sent, raw} {
		if fs, err := DecodeFrames(b); err != nil || fs[0].Message != want {
			t.Error(err)
		}
	}
}

func TestSilentTokenHolderHoldsNobodyUp(t *testing.T) { // IN15
	n := startNode(t, accessService(t), RPCConfig{Access: newAccess(t, true, "", 100*time.Millisecond)}, Limits{})
	sc := dialSeedHello(t, n, 1, TokenRefsOf([]TokenBundle{accessToken(t, peerOf(1), "echo")}))
	sendFrames(t, sc, Frame{Type: FramePad})
	c := <-n.conns
	select {
	case <-HelloTokens(c):
	case <-time.After(2 * time.Second):
		t.Fatal("still waiting")
	}
	if Closed(c) {
		t.Error("closed")
	}
}

func TestCanceledCallsTakeNoSlot(t *testing.T) { // IN17
	var notes, sent atomic.Int64
	n := startNode(t, slowService(t, &notes, &sent), RPCConfig{}, Limits{})
	sc := rawPeer(t, n)
	sendFrames(t, sc, Frame{Type: FramePad})
	c := <-n.conns
	open := func() int {
		c.mu.Lock()
		defer c.mu.Unlock()
		return len(c.out)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for i := range 64 + MaxAborting {
		e, err := openCall(ctx, c, 8, KindCall, nil)
		if err != nil {
			t.Fatal(i, err)
		}
		cancelEntry(c, e)
	}
	if n := open(); n != 64+MaxAborting {
		t.Fatal(n)
	}
	// now they count again: the next call waits for an answer to one of them
	got := make(chan any, 1)
	go func() {
		v, err := Invoke(ctx, c, 8, nil)
		if err != nil {
			v = err
		}
		got <- v
	}()
	time.Sleep(50 * time.Millisecond)
	if n := open(); n != 64+MaxAborting {
		t.Fatal(n)
	}
	sendFrames(t, sc, Frame{Type: FrameError, ID: 0, Code: CodeCanceled})
	untilOK(t, "the call goes out", func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.out[0] != nil && c.out[0].st.Phase == PhaseOpen
	})
	sendFrames(t, sc, Frame{Type: FrameDone, ID: 0, Value: uint64(7), HasValue: true})
	if v := <-got; v != uint64(7) {
		t.Error(v)
	}
}
