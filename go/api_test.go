package alligator

import (
	"context"
	"errors"
	"iter"
	"slices"
	"strings"
	"sync"
	"testing"
)

type apiProbe struct {
	mu     sync.Mutex
	errors []string // "method: error" from OnHandlerError
	seen   chan any
	ended  chan string
}

func (p *apiProbe) hook(method string, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.errors = append(p.errors, method+": "+err.Error())
}

func (p *apiProbe) errs() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.errors)
}

func apiService(t *testing.T, p *apiProbe) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "add", ID: 10, Handler: func(_ context.Context, r Request) (any, error) {
			return r.Args[0].(uint64) + r.Args[1].(uint64), nil
		}},
		{Name: "oops", ID: 11, Handler: func(context.Context, Request) (any, error) {
			return nil, errors.New("internal")
		}},
		{Name: "nope", ID: 12, Handler: func(context.Context, Request) (any, error) {
			return nil, NewCallError(1001, "no")
		}},
		{Name: "panic", ID: 13, Handler: func(context.Context, Request) (any, error) {
			panic("boom")
		}},
		{Name: "event", ID: 14, Kind: KindNotify, Handler: func(_ context.Context, r Request) (any, error) {
			p.seen <- r.Args[0]
			return nil, nil
		}},
		{Name: "event_fails", ID: 15, Kind: KindNotify, Handler: func(context.Context, Request) (any, error) {
			return nil, errors.New("notify broken")
		}},
		{Name: "count", ID: 20, Kind: KindOutput, Stream: func(_ context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := r.Args[0].(uint64)
			for i := uint64(0); i < n; i++ {
				if err := out(i); err != nil {
					p.ended <- "count aborted"
					return nil, err
				}
			}
			return n, nil
		}},
		{Name: "sum", ID: 21, Kind: KindInput, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			var sum uint64
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				sum += v.(uint64)
			}
			return sum, nil
		}},
		{Name: "pipe", ID: 22, Kind: KindDuplex, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			n := uint64(0)
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				if err := out(v); err != nil {
					return nil, err
				}
				n++
			}
			return n, nil
		}},
		{Name: "first", ID: 23, Kind: KindInput, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			for v, err := range in {
				return v, err // ends with open input (SPEC 6.2)
			}
			return nil, nil
		}},
		{Name: "broken", ID: 24, Kind: KindOutput, Stream: func(_ context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := uint64(0); i < 3; i++ {
				out(i)
			}
			return nil, NewCallError(1001, "broken")
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func apiPair(t *testing.T) (*RPCConn, *apiProbe) {
	t.Helper()
	p := &apiProbe{seen: make(chan any, 8), ended: make(chan string, 8)}
	svc := apiService(t, p)
	n := startNode(t, svc, RPCConfig{OnHandlerError: p.hook}, Limits{})
	return dialNode(t, n, svc, RPCConfig{}), p
}

func outLen(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.out)
}

func TestAPICallNotify(t *testing.T) {
	c, p := apiPair(t)
	ctx := context.Background()
	if r, err := Call(ctx, c, "add", 1, 2); err != nil || r != uint64(3) {
		t.Fatalf("add: %v %v", r, err)
	}
	if r, err := Call(ctx, c, 10, 2, 3); err != nil || r != uint64(5) {
		t.Fatalf("add via ID: %v %v", r, err)
	}
	if _, err := Call(ctx, c, "missing"); code(err) != CodeNotFound {
		t.Fatalf("unknown: %v", err)
	}
	// By name: wrong kind → 400 without sending.
	before, _ := SentStats(c)
	if _, err := Call(ctx, c, "count", 1); code(err) != CodeBadRequest || !strings.Contains(err.Error(), "count is source, not call") {
		t.Fatalf("wrong kind: %v", err)
	}
	if err := Notify(ctx, c, "add", 1); code(err) != CodeBadRequest {
		t.Fatalf("Notify to kind 0: %v", err)
	}
	if _, err := Sink(ctx, c, "count", nil, slices.Values([]any{uint64(1)})); code(err) != CodeBadRequest {
		t.Fatalf("Sink to kind 2: %v", err)
	}
	if after, _ := SentStats(c); after != before {
		t.Fatalf("sent: %d messages", after-before)
	}
	if err := Notify(ctx, c, "event", "hi"); err != nil || <-p.seen != "hi" {
		t.Fatalf("Notify: %v", err)
	}
}

func TestAPISource(t *testing.T) {
	c, p := apiPair(t)
	ctx := context.Background()

	s, err := Source(ctx, c, "count", 10000)
	if err != nil {
		t.Fatal(err)
	}
	i := uint64(0)
	for v, err := range Items(ctx, s) {
		if err != nil || v != i {
			t.Fatalf("item %d: %v %v", i, v, err)
		}
		i++
	}
	if r, err := StreamResult(ctx, s); i != 10000 || err != nil || r != uint64(10000) {
		t.Fatalf("result: %d %v %v", i, r, err)
	}

	// error after 3 items: first the items, then the error (SPEC 6.2)
	b, _ := Source(ctx, c, "broken")
	var got []any
	var last error
	for v, err := range Items(ctx, b) {
		if err != nil {
			last = err
			break
		}
		got = append(got, v)
	}
	if len(got) != 3 || code(last) != 1001 {
		t.Fatalf("broken: %v %v", got, last)
	}
	var ce *CallError
	if _, err := StreamResult(ctx, b); !errors.As(err, &ce) || ce.Code != 1001 || ce.Message != "broken" {
		t.Fatalf("result broken: %v", err)
	}

	// break aborts: ERROR 499, the handler ends, the ID becomes free.
	x, _ := Source(ctx, c, "count", 1_000_000)
	for v := range Items(ctx, x) {
		if v == uint64(5) {
			break
		}
	}
	if e := <-p.ended; e != "count aborted" {
		t.Fatal(e)
	}
	waitFor(t, "ID free", func() bool { return outLen(c) == 0 })
	if _, err := StreamResult(ctx, x); err == nil {
		t.Fatal("result after abort")
	}

	// abort via ctx in the middle of reading: the next step reports the abort, even if
	// items are still in the buffer.
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	y, _ := Source(cctx, c, "count", 1_000_000)
	for v, err := range Items(cctx, y) {
		if err != nil {
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("abort: %v", err)
			}
			break
		}
		if v == uint64(100) {
			cancel()
		}
		if v.(uint64) > 100 {
			t.Fatalf("item %v after abort", v)
		}
	}
	waitFor(t, "ID free after ctx", func() bool { return outLen(c) == 0 })
	if r, err := Call(ctx, c, "add", 1, 1); err != nil || r != uint64(2) {
		t.Fatalf("connection afterwards: %v %v", r, err)
	}
}

func TestAPISinkDuplex(t *testing.T) {
	c, _ := apiPair(t)
	ctx := context.Background()
	if r, err := Sink(ctx, c, "sum", nil, slices.Values([]any{uint64(1), uint64(2), uint64(3)})); err != nil || r != uint64(6) {
		t.Fatalf("sum: %v %v", r, err)
	}
	numbers := func(yield func(any) bool) {
		for i := uint64(1); i <= 10000; i++ {
			if !yield(i) {
				return
			}
		}
	}
	if r, err := Sink(ctx, c, "sum", nil, numbers); err != nil || r != uint64(50005000) {
		t.Fatalf("sum 10000: %v %v", r, err)
	}
	if r, err := Sink(ctx, c, 21, nil, slices.Values([]any{})); err != nil || r != uint64(0) {
		t.Fatalf("empty: %v %v", r, err)
	}
	// The callee ends after the first item; sending stops.
	pulled := 0
	endless := func(yield func(any) bool) {
		for {
			pulled++
			if !yield(uint64(pulled)) {
				return
			}
		}
	}
	if r, err := Sink(ctx, c, "first", nil, endless); err != nil || r != uint64(1) || pulled >= 100 {
		t.Fatalf("first: %v %v, %d read", r, err, pulled)
	}

	d, err := Duplex(ctx, c, "pipe")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for i := uint64(0); i < 1000; i++ {
			if err := StreamSend(ctx, d, i); err != nil {
				t.Error(err)
				return
			}
		}
		StreamCloseSend(d)
	}()
	i := uint64(0)
	for v, err := range Items(ctx, d) {
		if err != nil || v != i {
			t.Fatalf("Duplex %d: %v %v", i, v, err)
		}
		i++
	}
	if r, err := StreamResult(ctx, d); i != 1000 || err != nil || r != uint64(1000) {
		t.Fatalf("duplex result: %d %v %v", i, r, err)
	}

	e, _ := Duplex(ctx, c, "pipe")
	StreamSend(ctx, e, "a")
	StreamCancel(e)
	if _, err := StreamResult(ctx, e); err == nil {
		t.Fatal("result after cancel")
	}
	if err := StreamSend(ctx, e, "b"); err == nil {
		t.Fatal("send after cancel")
	}
	waitFor(t, "ID free", func() bool { return outLen(c) == 0 })
}

func TestAPIOnHandlerError(t *testing.T) {
	c, p := apiPair(t)
	ctx := context.Background()
	var ce *CallError
	if _, err := Call(ctx, c, "oops"); !errors.As(err, &ce) || ce.Code != CodeInternal || ce.Message != "" {
		t.Fatalf("oops: %v", err)
	}
	if _, err := Call(ctx, c, "nope"); code(err) != 1001 {
		t.Fatalf("nope: %v", err)
	}
	if _, err := Call(ctx, c, "panic"); code(err) != CodeInternal {
		t.Fatalf("panic: %v", err)
	}
	Notify(ctx, c, "event_fails")
	waitFor(t, "hook for NOTIFY", func() bool { return len(p.errs()) == 3 })
	want := []string{"oops: internal", "panic: handler crashed: boom", "event_fails: notify broken"}
	if got := p.errs(); !slices.Equal(got, want) {
		t.Fatalf("Hook: %q", got)
	}
}
