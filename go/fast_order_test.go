package alligator

import (
	"context"
	"iter"
	"slices"
	"strings"
	"sync"
	"testing"
)

// Fast streams with "ordered": false (SPEC 5.7): what was overtaken still comes in. Same tests as in
// rust/src/fast_order_tests.rs.

func unordered() map[string]any { return map[string]any{"delivery": DeliveryFast, "ordered": false} }

// unorderedService takes items in any order (40) and sends them so (41); everything that comes goes to the channel.
func unorderedService(t *testing.T) (*Service, chan any) {
	got := make(chan any, 100)
	return mustService(t, []ServiceMethod{
		{Name: "pieces", ID: 40, Kind: KindInput, Describe: unordered(), Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				got <- v
			}
			return "end", nil
		}},
		{Name: "scraps", ID: 41, Kind: KindOutput, Describe: unordered(), Stream: func(ctx context.Context, _ Request, _ iter.Seq2[any, error], _ func(any) error) (any, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		}},
	}), got
}

func TestFastUnorderedByHand(t *testing.T) {
	svc, got := unorderedService(t)
	node := quicTestNode(t, svc, RPCConfig{})
	c := rawQUIC(t, node)
	r := &rawFast{t: t, c: c, s: NewDatagramSealer(c.send), peer: <-node.conns}
	s := rawCall(t, c, Frame{Type: FrameCall, ID: 1, Method: 40, Args: []any{}})
	// the caller only sends to 40, so an ID is enough
	wantEqual(t, "$fast", recvFrame(t, c.Control).Args, []any{uint64(40), []any{uint64(41), uint64(1), false}})
	framesOnStream(t, s, item(1, "stream"))
	r.expect(got, "stream")
	r.datagram(5, item(4, "five"))
	r.datagram(3, item(4, "three"))
	r.datagram(5, item(4, "five again"))
	r.datagram(3, item(4, "three again"))
	framesOnStream(t, s, item(1, "stream, late"))
	r.expect(got, "five", "three", "stream, late")
	r.datagram(4, item(4, "four"))
	r.datagram(6, item(4, "six"))
	r.expect(got, "four", "six")

	framesOnStream(t, s, Frame{Type: FrameDone, ID: 1})
	if f := answerOn(t, s); f.Type != FrameDone || f.Value != "end" {
		t.Fatalf("result: %v", f)
	}
	r.datagram(2, item(4, "after the end"))
	r.datagram(7, item(4, "after the end"))
	r.expect(got)
}

// The caller learns from $fast that a method sends in any order; until then it drops what was overtaken.
func TestFastUnorderedOutput(t *testing.T) {
	svc, _ := unorderedService(t)
	c := dialNode(t, quicTestNode(t, svc, RPCConfig{}), mustService(t, nil), RPCConfig{})
	s, err := Source(quicContext(t), c, "scraps")
	if err != nil {
		t.Fatal(err)
	}
	waitUntil(t, "$fast", func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.fast.unordered[41]
	})
	c.mu.Lock()
	defer c.mu.Unlock()
	take := func(ns ...uint64) {
		for _, n := range ns {
			takeFast(c, s.e, n, item(4, n))
		}
	}
	take(5, 3)
	c.fast.unordered[41] = false // as if there were no $fast
	take(4, 6)
	wantEqual(t, "items", s.e.items, []any{uint64(5), uint64(3), uint64(6)})
}

// The newest are those with the highest counters, not those that came last.
func TestFastUnorderedKeepsTheNewest(t *testing.T) {
	c := &RPCConn{cfg: RPCConfig{MaxBufferedBytes: 10_000}}
	c.bufFree = sync.NewCond(&c.mu)
	call := func() *callEntry {
		return &callEntry{callee: true, fast: true, unordered: true, queue: 1, st: NewCallState(true, KindInput, 1), changed: make(chan struct{})}
	}
	take := func(e *callEntry, n uint64, v any) { takeFast(c, e, n, Frame{Type: FrameItem, Value: v}) }
	e := call()
	addItem(c, e, "stream", 0)
	take(e, 30, uint64(30))
	for n := range uint64(20) {
		take(e, n+1, n+1)
	}
	take(e, 2, uint64(2)) // older than all that wait
	want := []any{uint64(30)}
	for n := uint64(6); n <= 20; n++ {
		want = append(want, n)
	}
	wantEqual(t, "items", e.items, want)
	if lateItem(c, e, "stream") {
		t.Error("an item from the stream is older than all of them")
	}
	if len(e.about) != len(e.items) || c.buffered != 16*ValueSize(uint64(30)) {
		t.Errorf("%d bytes for %d items", c.buffered, len(e.about))
	}

	// the same if the bytes are short
	e, large := call(), strings.Repeat("a", 4000)
	take(e, 9, large)
	take(e, 7, "seven")
	take(e, 8, large)
	take(e, 6, large) // the oldest itself
	wantEqual(t, "items", e.items, []any{large, "seven", large})
	take(e, 10, "ten "+large)
	wantEqual(t, "items", e.items, []any{large, "ten " + large})
}

func TestOrderedInADescription(t *testing.T) {
	stream := func(context.Context, Request, iter.Seq2[any, error], func(any) error) (any, error) { return nil, nil }
	fault := func(m ServiceMethod) string {
		m.Name, m.ID = "a", 8
		_, err := NewService([]ServiceMethod{m})
		if err == nil {
			return ""
		}
		_, place, _ := strings.Cut(err.Error(), "schema ")
		return place
	}
	for _, x := range []struct {
		d    map[string]any
		want string
	}{
		{unordered(), ""},
		{map[string]any{"delivery": DeliveryFast, "ordered": true}, ""},
		{map[string]any{"delivery": DeliveryFast, "ordered": 0}, "ordered: value"},
		{map[string]any{"ordered": false}, "ordered: delivery"},
	} {
		wantEqual(t, "stream", fault(ServiceMethod{Kind: KindDuplex, Stream: stream, Describe: x.d}), x.want)
	}
	h := func(context.Context, Request) (any, error) { return nil, nil }
	wantEqual(t, "NOTIFY", fault(ServiceMethod{Kind: KindNotify, Handler: h, Describe: unordered()}), "ordered: kind")
}

func TestWhatFastSaysOfTheOrder(t *testing.T) {
	m := func(id uint64, kind uint8, queue uint64, ordered bool) ServiceMethod {
		return ServiceMethod{ID: id, Kind: kind, Describe: map[string]any{"delivery": DeliveryFast, "queue": queue, "ordered": ordered}}
	}
	args := fastArgs([]ServiceMethod{
		m(8, KindOutput, 1, false), m(9, KindDuplex, 32, false), m(10, KindInput, 32, false),
		m(11, KindInput, 1, false), m(12, KindOutput, 32, true), m(13, KindOutput, 8, true),
	})
	id := func(n uint64) any { return n }
	wantEqual(t, "$fast", args, []any{
		id(9), id(10), id(11),
		[]any{id(8), id(1), false}, []any{id(9), id(32), false}, []any{id(10), id(32)}, []any{id(12), id(32)},
	})
	c := &RPCConn{}
	onFast(c, append(args,
		[]any{id(14), id(8), true}, []any{id(15), id(8), false, "from a later draft"},
		[]any{id(16), id(8), "no"}, []any{id(17), id(0), false}))
	wantEqual(t, "queues", c.fast.queues, map[uint64]int{8: 1, 9: 32, 10: 32, 12: 32, 14: 8, 15: 8})
	for i := range uint64(20) {
		if want := slices.Contains([]uint64{8, 9, 15}, i); c.fast.unordered[i] != want {
			t.Errorf("%d: unordered = %t", i, !want)
		}
	}
}
