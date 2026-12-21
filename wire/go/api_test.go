package wire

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
	errors []string // "methode: fehler" aus OnHandlerError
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
			return nil, errors.New("intern")
		}},
		{Name: "nope", ID: 12, Handler: func(context.Context, Request) (any, error) {
			return nil, NewCallError(1001, "nein")
		}},
		{Name: "panic", ID: 13, Handler: func(context.Context, Request) (any, error) {
			panic("bumm")
		}},
		{Name: "event", ID: 14, Kind: KindNotify, Handler: func(_ context.Context, r Request) (any, error) {
			p.seen <- r.Args[0]
			return nil, nil
		}},
		{Name: "event_fails", ID: 15, Kind: KindNotify, Handler: func(context.Context, Request) (any, error) {
			return nil, errors.New("notify kaputt")
		}},
		{Name: "count", ID: 20, Kind: KindOutput, Stream: func(_ context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := r.Args[0].(uint64)
			for i := uint64(0); i < n; i++ {
				if err := out(i); err != nil {
					p.ended <- "count abgebrochen"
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
				return v, err // endet mit offener Eingabe (SPEC 6.2)
			}
			return nil, nil
		}},
		{Name: "broken", ID: 24, Kind: KindOutput, Stream: func(_ context.Context, _ Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := uint64(0); i < 3; i++ {
				out(i)
			}
			return nil, NewCallError(1001, "kaputt")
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
		t.Fatalf("add über ID: %v %v", r, err)
	}
	if _, err := Call(ctx, c, "fehlt"); code(err) != CodeNotFound {
		t.Fatalf("unbekannt: %v", err)
	}
	// Über den Namen: falsches kind → 400 ohne zu senden.
	before, _ := SentStats(c)
	if _, err := Call(ctx, c, "count", 1); code(err) != CodeBadRequest || !strings.Contains(err.Error(), "count ist source, nicht call") {
		t.Fatalf("falsches kind: %v", err)
	}
	if err := Notify(ctx, c, "add", 1); code(err) != CodeBadRequest {
		t.Fatalf("Notify an kind 0: %v", err)
	}
	if _, err := Sink(ctx, c, "count", nil, slices.Values([]any{uint64(1)})); code(err) != CodeBadRequest {
		t.Fatalf("Sink an kind 2: %v", err)
	}
	if after, _ := SentStats(c); after != before {
		t.Fatalf("gesendet: %d Nachrichten", after-before)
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
			t.Fatalf("Item %d: %v %v", i, v, err)
		}
		i++
	}
	if r, err := StreamResult(ctx, s); i != 10000 || err != nil || r != uint64(10000) {
		t.Fatalf("Ergebnis: %d %v %v", i, r, err)
	}

	// Fehler nach 3 Items: erst die Items, dann der Fehler (SPEC 6.2)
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
	if _, err := StreamResult(ctx, b); !errors.As(err, &ce) || ce.Code != 1001 || ce.Message != "kaputt" {
		t.Fatalf("Ergebnis broken: %v", err)
	}

	// break bricht ab: ERROR 499, der Handler endet, die ID wird frei.
	x, _ := Source(ctx, c, "count", 1_000_000)
	for v := range Items(ctx, x) {
		if v == uint64(5) {
			break
		}
	}
	if e := <-p.ended; e != "count abgebrochen" {
		t.Fatal(e)
	}
	waitFor(t, "ID frei", func() bool { return outLen(c) == 0 })
	if _, err := StreamResult(ctx, x); err == nil {
		t.Fatal("Ergebnis nach Abbruch")
	}

	// Abbruch über ctx mitten im Lesen: der nächste Schritt meldet den Abbruch, auch wenn
	// noch Items im Puffer liegen.
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	y, _ := Source(cctx, c, "count", 1_000_000)
	for v, err := range Items(cctx, y) {
		if err != nil {
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("Abbruch: %v", err)
			}
			break
		}
		if v == uint64(100) {
			cancel()
		}
		if v.(uint64) > 100 {
			t.Fatalf("Item %v nach Abbruch", v)
		}
	}
	waitFor(t, "ID frei nach ctx", func() bool { return outLen(c) == 0 })
	if r, err := Call(ctx, c, "add", 1, 1); err != nil || r != uint64(2) {
		t.Fatalf("Verbindung danach: %v %v", r, err)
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
		t.Fatalf("leer: %v %v", r, err)
	}
	// Der Aufgerufene endet nach dem ersten Item; das Senden hört auf.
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
		t.Fatalf("first: %v %v, %d gelesen", r, err, pulled)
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
		t.Fatalf("Duplex-Ergebnis: %d %v %v", i, r, err)
	}

	e, _ := Duplex(ctx, c, "pipe")
	StreamSend(ctx, e, "a")
	StreamCancel(e)
	if _, err := StreamResult(ctx, e); err == nil {
		t.Fatal("Ergebnis nach cancel")
	}
	if err := StreamSend(ctx, e, "b"); err == nil {
		t.Fatal("Senden nach cancel")
	}
	waitFor(t, "ID frei", func() bool { return outLen(c) == 0 })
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
	waitFor(t, "Hook für NOTIFY", func() bool { return len(p.errs()) == 3 })
	want := []string{"oops: intern", "panic: Handler abgestürzt: bumm", "event_fails: notify kaputt"}
	if got := p.errs(); !slices.Equal(got, want) {
		t.Fatalf("Hook: %q", got)
	}
}
