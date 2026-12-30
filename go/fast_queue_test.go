package alligator

// Fast streams with "queue" (SPEC 5.7): the newest few items wait instead of one. Same tests as
// js/src/fast-queue.test.ts and rust/src/fast_queue_tests.rs.

import (
	"context"
	"iter"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func queued(n any) map[string]any { return map[string]any{"delivery": DeliveryFast, "queue": n} }

// queueNode: burst sends the numbers up to its argument, then waits for hold; take reports its items, but
// reads none before hold.
func queueNode(t *testing.T) (*fastNode, chan any) {
	n, got := newFastNode(t), make(chan any, 256)
	burst := func(queue uint64) StreamHandler {
		return func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := 0; r.Args[0].(uint64) > 0 && !haveCredits(r.Conn, r.Conn.in, queue)(); i++ {
				if i == 5000 {
					t.Error("no credits")
					break
				}
				time.Sleep(time.Millisecond)
			}
			for i := uint64(1); i <= r.Args[0].(uint64); i++ {
				if err := out(i); err != nil {
					return nil, err
				}
			}
			n.sent <- struct{}{}
			<-ctx.Done()
			return nil, ctx.Err()
		}
	}
	n.svc = mustService(t, []ServiceMethod{
		{Name: "burst", ID: 30, Kind: KindOutput, Describe: queued(32), Stream: burst(32)},
		{Name: "few", ID: 31, Kind: KindOutput, Describe: queued(4), Stream: burst(4)},
		{Name: "take", ID: 32, Kind: KindInput, Describe: queued(32), Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			<-n.hold
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				got <- v
			}
			return "end", nil
		}},
	})
	return n, got
}

func numbers(from, to uint64) (all []uint64) {
	for i := from; i <= to; i++ {
		all = append(all, i)
	}
	return all
}

// haveCredits: with as many credits as each of these calls has from a queue where there are no datagrams.
func haveCredits(c *RPCConn, calls map[uint64]*callEntry, queue uint64) func() bool {
	return func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		for _, e := range calls {
			if !c.fast.datagrams && e.st.Out < max(queue, StreamWindow) {
				return false
			}
		}
		return true
	}
}

func knowsQueue(c *RPCConn, method uint64) func() bool {
	return func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.fast.queues[method] > 0
	}
}

// newestItem is the last item the call holds that nobody has fetched.
func newestItem(s *Stream) any {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	if len(s.e.items) == 0 {
		return nil
	}
	return s.e.items[len(s.e.items)-1]
}

func TestFastQueueOfTheOutput(t *testing.T) {
	node := func(t *testing.T) *fastNode {
		n, _ := queueNode(t)
		return n
	}
	overAllWaysWith(t, node, func(t *testing.T, n *fastNode, c, _ *RPCConn) {
		ctx := quicContext(t)
		first, err := Source(ctx, c, "burst", uint64(0)) // brings $fast
		if err != nil {
			t.Fatal(err)
		}
		waitFor(t, "no $fast", knowsQueue(c, 30))
		if peerTakesFast(c, 30) {
			t.Error("a queue alone makes no input fast")
		}
		<-n.sent
		StreamCancel(first)
		for name, queue := range map[string]uint64{"burst": 32, "few": 4} {
			s, err := Source(ctx, c, name, uint64(100))
			if err != nil {
				t.Fatal(err)
			}
			<-n.sent // it never waited, although nobody reads
			want := numbers(101-queue, 100)
			if HasDatagrams(c) {
				waitFor(t, "the newest is missing", func() bool { return newestItem(s) == uint64(100) })
			} else {
				want = append(numbers(1, max(queue, StreamWindow)), want...) // as many as there were credits
			}
			var got []uint64
			for len(got) == 0 || got[len(got)-1] != 100 {
				v, err := StreamRecv(ctx, s)
				if err != nil {
					t.Fatal(name, got, err)
				}
				got = append(got, v.(uint64))
			}
			if HasDatagrams(c) { // those before may be there, too, but no more than the caller keeps
				if len(got) > int(max(queue, maxFastItems)) || !slices.IsSorted(got) {
					t.Errorf("%s: %v", name, got)
				}
				got = got[max(len(got)-len(want), 0):]
			}
			wantEqual(t, name, got, want)
			StreamCancel(s)
		}
	})
}

func TestFastQueueOfTheInput(t *testing.T) {
	var got chan any
	node := func(t *testing.T) (n *fastNode) {
		n, got = queueNode(t)
		return n
	}
	overAllWaysWith(t, node, func(t *testing.T, n *fastNode, c, _ *RPCConn) {
		ctx := quicContext(t)
		s, err := OpenStreamName(ctx, c, "take", nil)
		if err != nil {
			t.Fatal(err)
		}
		waitFor(t, "no $fast", knowsQueue(c, 32))
		if !peerTakesFast(c, 32) {
			t.Fatal("the ID is missing")
		}
		waitFor(t, "no credits", haveCredits(c, c.out, 32))
		for i := uint64(1); i <= 100; i++ {
			if err := StreamSend(ctx, s, i); err != nil {
				t.Fatal(err)
			}
		}
		want := numbers(69, 100)
		if HasDatagrams(c) {
			time.Sleep(200 * time.Millisecond) // until all have arrived
		} else {
			want = append(numbers(1, 32), want...)
		}
		close(n.hold)
		for _, w := range want {
			select {
			case v := <-got:
				if v != w {
					t.Fatalf("got %v, want %v", v, w)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("%d is missing", w)
			}
		}
	})
}

func TestQueueInADescription(t *testing.T) {
	stream := func(context.Context, Request, iter.Seq2[any, error], func(any) error) (any, error) { return nil, nil }
	for want, d := range map[string]map[string]any{
		"":                queued(uint64(1)),
		"queue: range":    queued(0),
		"queue: range ":   queued(257),
		"queue: range  ":  queued("8"),
		"queue: range   ": queued(1.5),
		"queue: delivery": {"queue": 8},
	} {
		_, err := NewService([]ServiceMethod{{Name: "a", ID: 8, Kind: KindOutput, Stream: stream, Describe: d}})
		if want = strings.TrimSpace(want); (err == nil) != (want == "") || err != nil && !strings.HasSuffix(err.Error(), want) {
			t.Errorf("%v: %v", d, err)
		}
	}
	h := func(context.Context, Request) (any, error) { return nil, nil }
	if _, err := NewService([]ServiceMethod{{Name: "a", ID: 8, Kind: KindNotify, Handler: h, Describe: queued(8)}}); err == nil || !strings.HasSuffix(err.Error(), "queue: kind") {
		t.Errorf("NOTIFY: %v", err)
	}
}

func TestWhatFastSaysOfQueues(t *testing.T) {
	m := func(id uint64, kind uint8, d map[string]any) ServiceMethod {
		return ServiceMethod{ID: id, Kind: kind, Describe: d}
	}
	args := fastArgs([]ServiceMethod{
		m(8, KindOutput, queued(256)), m(9, KindDuplex, queued(2)), m(10, KindOutput, queued(16)),
		m(11, KindInput, queued(1)), m(12, KindNotify, fast), m(13, KindDuplex, nil),
	})
	pair := func(id, n any) any { return []any{id, n} }
	wantEqual(t, "$fast", args, []any{uint64(9), uint64(11), uint64(12), pair(uint64(8), uint64(256)), pair(uint64(9), uint64(2))})

	// what is neither an ID nor a pair is ignored, also by a node without queues
	c := &RPCConn{}
	onFast(c, append(args, "x", pair(uint64(14), uint64(0)), pair(uint64(15), uint64(257)), pair("a", uint64(8)), []any{uint64(16)}, []any{uint64(17), uint64(8), uint64(8)}))
	wantEqual(t, "IDs", c.fast.peer, map[uint64]bool{9: true, 11: true, 12: true})
	wantEqual(t, "queues", c.fast.queues, map[uint64]int{8: 256, 9: 2})

	var many []ServiceMethod
	for i := range uint64(1000) {
		many = append(many, m(i+8, KindDuplex, queued(8)))
	}
	args = fastArgs(many)
	if _, ok := args[999].(uint64); len(args) != maxFastMethods || !ok {
		t.Errorf("%d entries, the IDs come first", len(args))
	}
}

// All calls of a connection together: the newest item of each always waits (FQ2).
func TestFastQueuesShareTheirBytes(t *testing.T) {
	c := &RPCConn{}
	var calls []*callEntry
	for range 8 {
		calls = append(calls, &callEntry{callee: true, queue: MaxFastQueue})
	}
	for i := range MaxFastQueue {
		for _, e := range calls {
			keepOwn(c, e, fastItem{value: i, frame: make([]byte, MaxFastFrame)})
		}
	}
	sum := 0
	for i, e := range calls {
		if n := len(e.own); n == 0 || e.own[n-1].value != MaxFastQueue-1 {
			t.Errorf("call %d: %d items without the newest", i, n)
		}
		sum += len(e.own) * MaxFastFrame
	}
	if sum != c.fast.bytes || sum > maxFastBytes {
		t.Errorf("%d bytes wait, counted %d", sum, c.fast.bytes)
	}
	late := &callEntry{callee: true, queue: MaxFastQueue}
	keepOwn(c, late, fastItem{frame: make([]byte, MaxFastFrame)})
	keepOwn(c, late, fastItem{value: "new", frame: make([]byte, MaxFastFrame)})
	if len(late.own) != 1 || late.own[0].value != "new" {
		t.Errorf("a call that comes late: %v", len(late.own))
	}
	for _, e := range append(calls, late) {
		dropOwn(c, e)
	}
	if c.fast.bytes != 0 {
		t.Errorf("%d bytes are left", c.fast.bytes)
	}
}

// Items from datagrams count in the budget of the connection (FQ2): the oldest of the call go, never the newest.
func TestFastItemsInTheBudget(t *testing.T) {
	c := &RPCConn{cfg: RPCConfig{MaxBufferedBytes: 10_000}}
	c.bufFree = sync.NewCond(&c.mu)
	call := func(id uint64) *callEntry {
		return &callEntry{id: id, callee: true, fast: true, queue: MaxFastQueue, st: NewCallState(true, KindInput, id), changed: make(chan struct{})}
	}
	take := func(e *callEntry, n uint64) {
		t.Helper()
		if answer := takeFast(c, e, n, Frame{Type: FrameItem, Value: []any{n, strings.Repeat("a", 1000)}}); answer != nil {
			t.Fatal(answer)
		}
		if v := e.items[len(e.items)-1].([]any)[0]; v != n {
			t.Fatalf("%v instead of %d", v, n)
		}
	}
	first, second := call(1), call(3)
	for n := range uint64(100) {
		take(first, n)
	}
	if len(first.items) < 5 || c.buffered > c.cfg.MaxBufferedBytes {
		t.Errorf("%d items, %d bytes", len(first.items), c.buffered)
	}
	for n := range uint64(3) {
		take(second, n)
	}
	if len(second.items) != 1 {
		t.Errorf("%d items without room", len(second.items))
	}
}

// The end of the input never overtakes an item that is just going out: for the other side the item would be an
// error, and the call would end with 400.
func TestFastEndComesLast(t *testing.T) {
	var got chan any
	node := func(t *testing.T) (n *fastNode) {
		n, got = queueNode(t)
		return n
	}
	overAllWaysWith(t, node, func(t *testing.T, n *fastNode, c, _ *RPCConn) {
		close(n.hold)
		go func() {
			for range got {
			}
		}()
		for range 1000 {
			s, err := OpenStreamName(quicContext(t), c, "take", nil)
			if err != nil {
				t.Fatal(err)
			}
			waitFor(t, "no queue", knowsQueue(c, 32))
			for i := range uint64(200) {
				if err := StreamSend(quicContext(t), s, i); err != nil {
					t.Fatal(i, err)
				}
			}
			if err := StreamCloseSend(s); err != nil {
				t.Fatal(err)
			}
			if r, err := StreamResult(quicContext(t), s); r != "end" || err != nil {
				t.Fatal(r, err)
			}
		}
	})
}
