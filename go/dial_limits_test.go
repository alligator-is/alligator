package alligator

// Waiting time and limits of the connection manager (step 4f.4, PLANUNG VM8, VM17, VM20, Q9).

import (
	"context"
	"errors"
	"fmt"
	"net"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// countingListener is a TCP listener that counts connections; hold keeps them open without
// answering, otherwise they are closed at once.
func countingListener(t *testing.T, hold bool) ([]byte, *atomic.Int32) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var count atomic.Int32
	var mu sync.Mutex
	var held []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			count.Add(1)
			if !hold {
				c.Close()
				continue
			}
			mu.Lock()
			held = append(held, c)
			mu.Unlock()
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		mu.Lock()
		for _, c := range held {
			c.Close()
		}
		mu.Unlock()
	})
	return mustMA(t, "/ip4/127.0.0.1/tcp/"+strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)), &count
}

// testClock is an injected clock (VM20) that only moves on Add.
type testClock struct{ ns atomic.Int64 }

func newTestClock() *testClock {
	c := &testClock{}
	c.ns.Store(time.Now().UnixNano())
	return c
}

func (c *testClock) now() time.Time      { return time.Unix(0, c.ns.Load()) }
func (c *testClock) add(d time.Duration) { c.ns.Add(int64(d)) }
func half() float64                      { return 0.5 }
func backoffOf(err error) time.Duration {
	var b *BackoffError
	if errors.As(err, &b) && errors.Is(err, ErrBackoff) {
		return b.RetryIn
	}
	return -1
}

func TestBackoffDelays(t *testing.T) {
	var mid []time.Duration
	for n := 1; n <= 12; n++ {
		mid = append(mid, BackoffDelay(n, half))
	}
	want := []time.Duration{1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300}
	for i := range want {
		want[i] *= time.Second
	}
	if !slices.Equal(mid, want) {
		t.Fatal(mid)
	}
	for n := 1; n <= 12; n++ {
		base := min(BackoffMin<<(n-1), BackoffMax)
		if d := BackoffDelay(n, func() float64 { return 0 }); d != base*8/10 {
			t.Fatal(n, d)
		}
		if d := BackoffDelay(n, func() float64 { return 0.999999 }); d > base*12/10 || d <= base*119/100 {
			t.Fatal(n, d)
		}
	}
}

// Pauses between repetitions after 421: none, then 0.25, 0.5, 1, 2, 2 … s with ±20 % (12.1).
func TestRepeatPauses(t *testing.T) {
	var mid []time.Duration
	for n := 1; n <= 8; n++ {
		mid = append(mid, RepeatPause(n, half)/time.Millisecond)
	}
	if !slices.Equal(mid, []time.Duration{0, 250, 500, 1000, 2000, 2000, 2000, 2000}) {
		t.Fatal(mid)
	}
	low := func() float64 { return 0 }
	if a, b := RepeatPause(2, low), RepeatPause(99, low); a != 200*time.Millisecond || b != 1600*time.Millisecond {
		t.Fatal(a, b)
	}
}

// The error repeats what a relay said at the last attempt (RF17).
func TestBackoffErrorNamesTheRelaysReason(t *testing.T) {
	plain := &BackoffError{RetryIn: 1500 * time.Millisecond}
	if got := plain.Error(); got != "alligator: backoff: the last setup failed; next attempt in 2 s" || relayReason(plain) != nil {
		t.Fatal(got)
	}
	told := &BackoffError{RetryIn: 1500 * time.Millisecond, Reason: ErrRelayAbsent}
	if got := told.Error(); got != "alligator: backoff: the last setup failed (peer not at the relay); next attempt in 2 s" {
		t.Fatal(got)
	}
	if relayReason(told) != ErrRelayAbsent || !errors.Is(told, ErrBackoff) {
		t.Fatal(relayReason(told))
	}
}

func TestBackoffWithoutTrafficDoubledLiftedByHints(t *testing.T) {
	ctx := context.Background()
	clock := newTestClock()
	var mu sync.Mutex
	var states []string
	a := findNode(t, 3, map[string]any{"limits": map[string]any{"datalogTimeMs": 1000, "dialsPerIp": 1000}}, `right("echo");`, RunOptions{
		Now: clock.now, Random: half,
		OnPeer: func(_ PeerID, s string) {
			mu.Lock()
			states = append(states, s)
			mu.Unlock()
		},
	})
	dead, count := countingListener(t, false)
	peer := PeerID(peerOf(9))
	connect := func(addrs ...[]byte) error {
		_, err := NodeConnect(ctx, a, peer, ConnectOptions{Addrs: addrs})
		return err
	}
	if err := connect(dead); err == nil || backoffOf(err) >= 0 {
		t.Fatal(err)
	}
	if count.Load() != 1 {
		t.Fatal(count.Load())
	}
	mu.Lock()
	if !slices.Equal(states, []string{PeerConnecting, PeerBackoff}) {
		t.Fatal(states)
	}
	mu.Unlock()
	// within the waiting time: error backoff at once, no attempt
	if d := backoffOf(connect(dead)); d != time.Second {
		t.Fatal(d)
	}
	if count.Load() != 1 {
		t.Fatal("network traffic", count.Load())
	}
	// after it: dialed again, the next waiting time twice as long
	for _, w := range [][2]time.Duration{{1, 2}, {2, 4}, {4, 8}} {
		clock.add(w[0] * time.Second)
		if err := connect(dead); err == nil || backoffOf(err) >= 0 {
			t.Fatal(err)
		}
		if d := backoffOf(connect(dead)); d != w[1]*time.Second {
			t.Fatal(w, d)
		}
	}
	if count.Load() != 4 {
		t.Fatal(count.Load())
	}
	// a new address of the application lifts the waiting time
	other, otherCount := countingListener(t, false)
	if err := connect(dead, other); err == nil || backoffOf(err) >= 0 {
		t.Fatal(err)
	}
	if otherCount.Load() != 1 {
		t.Fatal(otherCount.Load())
	}
	if d := backoffOf(connect(dead, other)); d != time.Second {
		t.Fatal("back to 1 s:", d)
	}
}

func TestNewerRecordLiftsBackoff(t *testing.T) {
	ctx := context.Background()
	clock := newTestClock()
	b := findNode(t, 2, nil, `right("echo");`, RunOptions{})
	a := findNode(t, 3, nil, `right("echo");`, RunOptions{Now: clock.now, Random: half, DialLoopback: true})
	dead, _ := countingListener(t, false)
	if _, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{Addrs: [][]byte{dead}}); err == nil {
		t.Fatal("connected")
	}
	if _, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{}); !errors.Is(err, ErrBackoff) {
		t.Fatal(err)
	}
	// B's record with its loopback address arrives (e.g. from another node)
	id, _ := NewIdentity(seedOf(2), ProfileClassic)
	record := func(at time.Time) []byte {
		rec, err := CreateAddressRecord(id, [][]byte{addrOfNode(t, b)}, 3600, uint64(at.UnixMilli()), false)
		if err != nil {
			t.Fatal(err)
		}
		return rec
	}
	if r := NodeAddRecord(a, record(clock.now())); r != RecordOK {
		t.Fatal(r)
	}
	c, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{})
	if err != nil || c.Peer != b.PeerID {
		t.Fatal(err)
	}
	clock.add(time.Millisecond) // the same record again is no new hint
	if r := NodeAddRecord(a, record(clock.now().Add(-time.Millisecond))); r == RecordOK {
		t.Fatal(r)
	}
}

func TestNinthConcurrentAttemptWaits(t *testing.T) {
	// also with "connect": false: without a search each attempt still takes a place (4f.9)
	for _, connect := range []bool{true, false} {
		t.Run(fmt.Sprint("connect ", connect), func(t *testing.T) { ninthAttemptWaits(t, connect) })
	}
}

func ninthAttemptWaits(t *testing.T, connect bool) {
	a := findNode(t, 3, map[string]any{"connect": connect}, `right("echo");`, RunOptions{})
	hole, count := countingListener(t, true)
	ctxs := make([]context.CancelFunc, 9)
	var wg sync.WaitGroup
	for i := range 9 {
		ctx, cancel := context.WithCancel(context.Background())
		ctxs[i] = cancel
		wg.Add(1)
		go func() {
			defer wg.Done()
			NodeConnect(ctx, a, PeerID(peerOf(byte(40+i))), ConnectOptions{Addrs: [][]byte{hole}})
		}()
		time.Sleep(5 * time.Millisecond) // in the order of their start
	}
	eventually(t, "eight run", func() bool { return count.Load() >= 8 })
	time.Sleep(200 * time.Millisecond)
	if n := count.Load(); n != 8 {
		t.Fatal("eight run, the ninth waits:", n)
	}
	ctxs[0]()
	eventually(t, "the ninth starts once a place is free", func() bool { return count.Load() == 9 })
	for _, cancel := range ctxs {
		cancel()
	}
	wg.Wait()
}

func TestEleventhAttemptSameIPSkipped(t *testing.T) {
	ctx := context.Background()
	clock := newTestClock()
	a := findNode(t, 3, nil, `right("echo");`, RunOptions{Now: clock.now})
	dead, count := countingListener(t, false)
	for i := range 10 {
		if _, err := NodeConnect(ctx, a, PeerID(peerOf(byte(60+i))), ConnectOptions{Addrs: [][]byte{dead}}); err == nil {
			t.Fatal("connected")
		}
	}
	if count.Load() != 10 {
		t.Fatal(count.Load())
	}
	if _, err := NodeConnect(ctx, a, PeerID(peerOf(70)), ConnectOptions{Addrs: [][]byte{dead}}); !errors.Is(err, ErrLimit) {
		t.Fatal(err)
	}
	if count.Load() != 10 {
		t.Fatal("skipped without traffic:", count.Load())
	}
	clock.add(time.Minute)
	if _, err := NodeConnect(ctx, a, PeerID(peerOf(71)), ConnectOptions{Addrs: [][]byte{dead}}); err == nil || errors.Is(err, ErrLimit) {
		t.Fatal(err)
	}
	if count.Load() != 11 {
		t.Fatal("a minute later again:", count.Load())
	}
}

func TestOwnConnectionsCountForLimits(t *testing.T) {
	ctx := context.Background()
	b := findNode(t, 2, nil, `right("echo");`, RunOptions{})
	c := findNode(t, 4, nil, `right("echo");`, RunOptions{})
	a := findNode(t, 3, map[string]any{"limits": map[string]any{"datalogTimeMs": 1000, "connections": 1}}, `right("echo");`, RunOptions{})
	if _, err := NodeConnect(ctx, a, b.PeerID, ConnectOptions{Addrs: [][]byte{addrOfNode(t, b)}}); err != nil {
		t.Fatal(err)
	}
	probe, count := countingListener(t, false)
	if _, err := NodeConnect(ctx, a, c.PeerID, ConnectOptions{Addrs: [][]byte{probe}}); !errors.Is(err, ErrLimit) {
		t.Fatal(err)
	}
	if count.Load() != 0 {
		t.Fatal("dialed")
	}
}

func TestKeyFetchesPerIP(t *testing.T) {
	n := findNode(t, 5, map[string]any{"profile": "pq", "mode": "open", "roots": nil,
		"limits": map[string]any{"datalogTimeMs": 1000, "handshakeRate": 1000}}, "", RunOptions{})
	var got []bool
	for i := range 11 {
		keys := NewKeyCache(0)
		cfg := HandshakeConfig{Profile: ProfilePQ, AppKey: "test", Seed: seedOf(byte(80 + i)), Remote: n.PeerID, Keys: keys}
		conn, err := net.Dial("tcp4", n.Addresses[0])
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		conn.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err := InitiateHello(ctx, conn, cfg, Hello{Features: 1}); err == nil {
			t.Fatal("only a fetch")
		}
		cancel()
		conn.Close()
		got = append(got, CachedStaticKey(keys, n.PeerID) != nil)
	}
	want := append(slices.Repeat([]bool{true}, 10), false)
	if !slices.Equal(got, want) {
		t.Fatal(got)
	}
}
