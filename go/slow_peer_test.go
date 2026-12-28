package alligator

// A peer that does not take what waits for it (SPEC 6.5, PLANUNG IN2–IN5, IN16, IN19): the memory it
// costs has a limit, it is closed after a while, and it stops nobody else.

import (
	"bytes"
	"context"
	"iter"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var bigValue = make([]byte, 60_000)

// More than the buffers of the system take on both sides, some 10 MB under Linux: what is beyond waits
// in the node.
const (
	slowCalls = 1000
	slowItems = 800
)

// mostAnswers can still come once the node reads no more: 64 calls are open, and on a slow computer as many
// answers again are finished but not in the queue yet (PLANUNG CI29).
const mostAnswers = 2*64 + 1

// slowService: big answers with 60 KB, echo, note counts, flood sends slowItems of 60 KB.
func slowService(t *testing.T, notes, sent *atomic.Int64) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "big", ID: 8, Handler: func(context.Context, Request) (any, error) { return bigValue, nil }},
		{Name: "echo", ID: 9, Handler: func(_ context.Context, r Request) (any, error) { return r.Args[0], nil }},
		{Name: "note", ID: 10, Kind: KindNotify, Handler: func(context.Context, Request) (any, error) { notes.Add(1); return nil, nil }},
		{Name: "flood", ID: 11, Kind: KindOutput, Stream: func(_ context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for ; sent.Load() < slowItems; sent.Add(1) {
				if err := out(bigValue); err != nil {
					return nil, err
				}
			}
			return nil, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

// stall: the peer sends calls and never reads, until the node waits with a full transport.
func stall(t *testing.T, c *RPCConn, sc *SecureConn) {
	t.Helper()
	for i := range slowCalls {
		sendFrames(t, sc, Frame{Type: FrameCall, ID: uint64(1 + 2*i), Method: 8, Args: []any{}})
	}
	untilOK(t, "output waits", func() bool { return WaitingBytes(c) > SendHigh })
}

// settled gives the items sent and the bytes that wait, once both stay: the buffers of the system still
// grow for a while, and on a slow computer the node writes for some time before the stream has its turn.
func settled(n *atomic.Int64, c *RPCConn) (sent int64, waiting int) {
	for sent = -1; ; time.Sleep(300 * time.Millisecond) {
		s, w := n.Load(), WaitingBytes(c)
		if s == sent && w == waiting {
			return sent, waiting
		}
		sent, waiting = s, w
	}
}

func TestSlowPeerAnswers(t *testing.T) { // IN2, IN3
	var notes, sent atomic.Int64
	n := startNode(t, slowService(t, &notes, &sent), RPCConfig{WriteTimeout: 1500 * time.Millisecond}, Limits{})
	sc := rawPeer(t, n)
	for i := range 2000 {
		sendFrames(t, sc, Frame{Type: FrameCall, ID: uint64(1 + 2*i), Method: 8, Args: []any{}})
		if i%32 == 31 {
			time.Sleep(time.Millisecond) // more than 64 open at once would be refused
		}
	}
	c := <-n.conns
	most := 0
	untilOK(t, "closed", func() bool { most = max(most, WaitingBytes(c)); return Closed(c) })
	if most <= MaxWaiting || most > MaxWaiting+mostAnswers*61_000 {
		t.Error("waiting at most:", most)
	}
	untilOK(t, "nothing is kept", func() bool { return WaitingBytes(c) == 0 })
}

func TestSlowPeerStream(t *testing.T) { // IN2: credits, but nothing read
	var notes, sent atomic.Int64
	n := startNode(t, slowService(t, &notes, &sent), RPCConfig{}, Limits{})
	sc := rawPeer(t, n)
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 1, Method: 11, Args: []any{}}, Frame{Type: FrameCredit, ID: 1, N: 1_000_000})
	c := <-n.conns
	untilOK(t, "full", func() bool { return WaitingBytes(c) > SendHigh })
	stopped, w := settled(&sent, c)
	if stopped >= slowItems || w <= SendHigh || w > SendHigh+61_000 {
		t.Error("sent and waiting:", stopped, w)
	}
	// a NOTIFY of the application waits as well
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if err := notifyID(ctx, c, 10, nil); err != context.DeadlineExceeded {
		t.Error("NOTIFY:", err)
	}
	if now := sent.Load(); now != stopped {
		t.Error("the stream goes on:", stopped, now)
	}
	for items := 0; items < slowItems; {
		msg, err := Recv(sc)
		if err != nil {
			t.Fatal(err)
		}
		if len(msg) > 50_000 {
			items++
		}
	}
}

func TestSlowPeerHoldsNobodyUp(t *testing.T) { // IN3
	var notes, sent atomic.Int64
	svc := slowService(t, &notes, &sent)
	n := startNode(t, svc, RPCConfig{IdleTimeout: 10 * time.Second}, Limits{})
	sc := rawPeer(t, n)
	sendFrames(t, sc, Frame{Type: FramePad})
	c := <-n.conns
	stall(t, c, sc)
	quick := func(what string, f func()) {
		t.Helper()
		start := time.Now()
		if f(); time.Since(start) > time.Second {
			t.Error(what, "took", time.Since(start))
		}
	}
	quick("a call with a deadline", func() {
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		if _, err := Invoke(ctx, c, 9, []any{"x"}); err == nil {
			t.Error("answered")
		}
	})
	// a pool replaces the connection of a peer by a new one with $goaway, under its lock
	pool := NewPool(mustID(t, seedOf(2)).PeerID, nil, 50*time.Millisecond)
	quick("the pool", func() {
		PoolAdd(pool, c)
		sc2 := rawPeer(t, n)
		sendFrames(t, sc2, Frame{Type: FramePad})
		PoolAdd(pool, <-n.conns)
		PoolPeek(pool, PeerID(peerOf(9)))
	})
	quick("the graceful close", func() { CloseRPCGracefully(c, 200*time.Millisecond) })
	if !Closed(c) {
		t.Error("not closed")
	}
}

func TestGracefulCloseSendsWhatWaits(t *testing.T) { // 6.6
	var notes, sent atomic.Int64
	svc := slowService(t, &notes, &sent)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := ServeRPC(rawPeer(t, n), svc, RPCConfig{})
	for range 10 {
		if err := notifyID(context.Background(), c, 10, []any{bigValue}); err != nil {
			t.Fatal(err)
		}
	}
	CloseRPCGracefully(c, 2*time.Second)
	untilOK(t, "all arrived", func() bool { return notes.Load() == 10 })
}

func TestTwoBusyNodesDoNotStopEachOther(t *testing.T) {
	var notes, sent atomic.Int64
	svc := slowService(t, &notes, &sent)
	// if they did, both would end after that; a slow computer may be quiet for more than a second
	n := startNode(t, svc, RPCConfig{WriteTimeout: 10 * time.Second}, Limits{})
	c := ServeRPC(rawPeer(t, n), svc, RPCConfig{WriteTimeout: 10 * time.Second})
	defer CloseRPC(c)
	if _, err := Invoke(context.Background(), c, 9, []any{int64(1)}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for _, x := range []*RPCConn{c, <-n.conns} {
		for range 200 {
			wg.Go(func() {
				if v, err := Invoke(context.Background(), x, 9, []any{bigValue}); err != nil || !bytes.Equal(v.([]byte), bigValue) {
					t.Error(err)
				}
			})
		}
	}
	wg.Wait()
}

func TestBudgetCountsMemory(t *testing.T) { // IN5
	maps := func(n int) []any { return slices.Repeat([]any{map[any]any{}}, n) }
	if s := ValueSize(maps(2)); s < 160 {
		t.Error("two maps count", s)
	}
	n := startNode(t, accessService(t), RPCConfig{Access: newAccess(t, false, "", 5*time.Second), MaxBufferedBytes: 3_000_000}, Limits{})
	sc := dialSeedHello(t, n, 1, nil)
	// a call waits for the admission; what no longer fits is refused, and the node still reads
	for id := uint64(1); id <= 5; id += 2 {
		sendFrames(t, sc, Frame{Type: FrameCall, ID: id, Method: 8, Args: []any{maps(20_000)}})
	}
	answer := func(id, code uint64) {
		t.Helper()
		for {
			msg, err := Recv(sc)
			if err != nil {
				t.Fatal(err)
			}
			fs, _ := DecodeFrames(msg)
			for _, f := range fs {
				if f.Type == FrameError || f.Type == FrameDone {
					if f.ID != id || f.Code != code {
						t.Fatalf("ID %d code %d, not %d, %d", f.ID, f.Code, id, code)
					}
					return
				}
			}
		}
	}
	answer(5, CodeTooMany)
	c := <-n.conns
	if b := BufferedBytes(c); b < 2_500_000 || b > 3_000_000 {
		t.Error("counted:", b)
	}
	// a result kept for a waiting call counts too: that call is refused, its bytes are free again
	sendFrames(t, sc, Frame{Type: FrameDone, ID: 3, Value: maps(20_000), HasValue: true})
	answer(3, CodeTooMany)
	if b := BufferedBytes(c); b > 1_500_000 {
		t.Error("not free again:", b)
	}
	sendFrames(t, sc, Frame{Type: FrameCall, ID: 7, Method: MethodPing, Args: []any{}})
	answer(7, 0)
}

func TestFullBudgetIsNoSilence(t *testing.T) { // IN16
	var notes, sent atomic.Int64
	svc := slowService(t, &notes, &sent)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := ServeRPC(rawPeer(t, n), svc, RPCConfig{MaxBufferedBytes: 50_000, PingAfter: 200 * time.Millisecond, PingTimeout: time.Second})
	defer CloseRPC(c)
	s, err := OpenStream(context.Background(), c, 11, KindOutput, nil)
	if err != nil {
		t.Fatal(err)
	}
	untilOK(t, "full", func() bool { return BufferedBytes(c) > 50_000 })
	time.Sleep(1500 * time.Millisecond) // longer than both together
	for i := range slowItems {
		if _, err := StreamRecv(context.Background(), s); err != nil {
			t.Fatal(i, err)
		}
	}
}

func TestStalledPeerStopsNoRevocations(t *testing.T) { // IN19: as TK3, but the silent side does not even read
	rootID, _, _ := OwnRootID(seedOf(7), ProfileClassic)
	roots := []RevocationRootConfig{{RootID: rootID}}
	access := newAccess(t, false, "", 2*time.Second)
	store, _ := NewRevocationStore(roots, "", 500*time.Millisecond, time.Now())
	store.answerMs = 200 * time.Millisecond
	svc := accessService(t)
	n := startNode(t, svc, RPCConfig{Access: access, Revocations: store}, Limits{})
	bad := accessToken(t, peerOf(1), "echo")
	sc := dialSeedHello(t, n, 1, TokenRefsOf([]TokenBundle{bad}))
	hand := byHand(t, sc, bad, func(uint64, []byte) []Frame { return nil })
	untilOK(t, "the node asks the first side", func() bool { return hand.times() > 0 })
	// from now on it reads nothing, and what waits for it fills up
	sc.Conn.SetReadDeadline(time.Now())
	c := <-n.conns
	for id := uint64(101); WaitingBytes(c) <= SendHigh; id += 2 {
		if id > 1000 {
			t.Fatal("nothing waits")
		}
		sendFrames(t, sc, Frame{Type: FrameCall, ID: id, Method: 8, Args: []any{bigValue}})
	}
	own, _ := NewRevocationStore(roots, "", time.Hour, time.Now())
	if r, _ := AddRevocation(own, signRevocationClassic(t, seedOf(7), 1, revocationIDOf(t, bad.Token), inADay()), time.Now()); r != "ok" {
		t.Fatal(r)
	}
	time.Sleep(time.Second) // the node asks the stalled side again
	tok := accessToken(t, peerOf(3), "echo")
	honest := ServeRPC(dialSeedHello(t, n, 3, TokenRefsOf([]TokenBundle{tok})), svc, RPCConfig{Tokens: []TokenBundle{tok}, Revocations: own})
	t.Cleanup(func() { CloseRPC(honest) })
	untilOK(t, "the node learns it from the second side", func() bool { return len(RevokedIDs(store)) == 1 })
	untilOK(t, "and its authorizer", func() bool { return AddToken(access.Authorizer, peerOf(1), bad) == "revoked" })
}
