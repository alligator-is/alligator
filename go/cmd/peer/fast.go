package main

// Fast data (SPEC 5.7) in the test peer. Methods and flow as in js/src/bin/fast.ts (the table of
// methods 20–25 is there).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"iter"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	alligator "alligator.is/go"
)

const (
	lastFast  = 100
	lastScrap = 500
	paced     = 200
	ahead     = 50 * time.Millisecond
)

var lastMark, marks atomic.Uint64

func fastMethods() []alligator.ServiceMethod {
	fast := map[string]any{"delivery": "fast"}
	queued := map[string]any{"delivery": "fast", "queue": 32}
	unordered := map[string]any{"delivery": "fast", "queue": 32, "ordered": false}
	back := func(_ context.Context, r alligator.Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
		if len(r.Args) > 0 {
			alligator.StreamPace(r.Stream, time.Duration(asUint(r.Args[0]))*time.Millisecond)
		}
		for v, err := range in {
			if err != nil {
				return nil, err
			}
			if err := out(v); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}
	return []alligator.ServiceMethod{
		{Name: "places", ID: 20, Kind: alligator.KindOutput, Describe: fast, Stream: func(ctx context.Context, _ alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := uint64(0); ctx.Err() == nil; i++ {
				if err := out(i); err != nil {
					return nil, err
				}
				wait(ctx, time.Millisecond)
			}
			return nil, ctx.Err()
		}},
		{Name: "moves", ID: 21, Kind: alligator.KindDuplex, Describe: fast, Stream: func(_ context.Context, _ alligator.Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
			var n uint64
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
		{Name: "mark", ID: 22, Kind: alligator.KindNotify, Describe: fast, Handler: func(_ context.Context, r alligator.Request) (any, error) {
			lastMark.Store(asUint(r.Args[0]))
			marks.Add(1)
			return nil, nil
		}},
		{Name: "marks", ID: 23, Handler: func(context.Context, alligator.Request) (any, error) {
			return []any{lastMark.Load(), marks.Load()}, nil
		}},
		{Name: "pieces", ID: 24, Kind: alligator.KindDuplex, Describe: queued, Stream: back},
		{Name: "scraps", ID: 25, Kind: alligator.KindDuplex, Describe: unordered, Stream: back},
	}
}

// fastClient is the client flow; error at the first deviation.
func fastClient(ctx context.Context, c *alligator.RPCConn) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	places, err := alligator.Source(ctx, c, "places")
	if err != nil {
		return "", err
	}
	last, count := int64(-1), int64(0)
	grows := func(what string, v any) error {
		n, ok := v.(uint64)
		if !ok || int64(n) <= last {
			return fmt.Errorf("%s: %v after %d", what, v, last)
		}
		last = int64(n)
		count++
		return nil
	}
	for v, err := range alligator.Items(ctx, places) {
		if err == nil {
			err = grows("places", v)
		}
		if err != nil {
			return "", fmt.Errorf("places: %w", err)
		}
		if last >= lastFast {
			break
		}
	}
	missing := last + 1 - count

	d, err := alligator.Duplex(ctx, c, "moves")
	if err != nil {
		return "", err
	}
	last = -1
	var sent uint64
	through := make(chan struct{})
	sending := make(chan error, 1)
	go func() {
		for {
			select {
			case <-through:
				sending <- alligator.StreamCloseSend(d)
				return
			case <-time.After(time.Millisecond):
			}
			if err := alligator.StreamSend(ctx, d, sent); err != nil {
				sending <- err
				return
			}
			sent++
		}
	}()
	for {
		v, err := alligator.StreamRecv(ctx, d)
		if errors.Is(err, io.EOF) {
			break
		}
		was := last
		if err == nil {
			err = grows("moves", v)
		}
		if err != nil {
			return "", fmt.Errorf("moves: %w", err)
		}
		if was < lastFast && last >= lastFast {
			close(through)
		}
	}
	if err := <-sending; err != nil {
		return "", fmt.Errorf("moves send: %w", err)
	}
	came, err := alligator.StreamResult(ctx, d)
	if n := asUint(came); err != nil || last < lastFast || n == 0 || n > sent {
		return "", fmt.Errorf("moves: %d, %v of %d, %v", last, came, sent, err)
	}

	seen := func() (last, many uint64, err error) {
		r, err := alligator.Call(ctx, c, "marks")
		if a, ok := r.([]any); ok && len(a) == 2 {
			return asUint(a[0]), asUint(a[1]), err
		}
		return 0, 0, fmt.Errorf("marks: %v %w", r, err)
	}
	_, before, err := seen()
	if err != nil {
		return "", err
	}
	for k := uint64(0); ; k++ {
		if err := alligator.Notify(ctx, c, "mark", k); err != nil {
			return "", fmt.Errorf("mark: %w", err)
		}
		time.Sleep(time.Millisecond)
		at, many, err := seen()
		if err != nil {
			return "", err
		}
		if many > before && at >= lastFast {
			break
		}
	}
	whole, err := fastPieces(ctx, c)
	if err != nil {
		return "", fmt.Errorf("pieces: %w", err)
	}
	late, err := fastScraps(ctx, c)
	if err != nil {
		return "", fmt.Errorf("scraps: %w", err)
	}
	back, err := fastPaced(ctx, c)
	if err != nil {
		return "", fmt.Errorf("paced: %w", err)
	}
	return fmt.Sprintf("datagrams=%t missing=%d pieces=%d late=%d paced=%d", alligator.HasDatagrams(c), missing, whole, late, back), nil
}

// fastScraps sends eight items at a time until number 500 is back, and says how many came after a later one.
// Each is a text of 1000 bytes: small ones would share a packet, and then none overtakes another.
func fastScraps(ctx context.Context, c *alligator.RPCConn) (int, error) {
	d, err := alligator.Duplex(ctx, c, "scraps")
	if err != nil {
		return 0, err
	}
	through := make(chan struct{})
	sending := make(chan error, 1)
	go func() {
		for n := uint64(0); ; {
			for range 8 {
				if err := alligator.StreamSend(ctx, d, fmt.Sprintf("%-1000d", n)); err != nil {
					sending <- err
					return
				}
				n++
			}
			select {
			case <-through:
				sending <- alligator.StreamCloseSend(d)
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	seen := map[uint64]bool{}
	last, late := uint64(0), 0
	for {
		v, err := alligator.StreamRecv(ctx, d)
		if errors.Is(err, io.EOF) {
			break
		}
		text, _ := v.(string)
		n, bad := strconv.ParseUint(strings.TrimSpace(text), 10, 64)
		if err = errors.Join(err, bad); err != nil || seen[n] {
			return 0, fmt.Errorf("%d again, %w", n, err)
		}
		seen[n] = true
		if n < last {
			late++
		}
		if last < lastScrap && n >= lastScrap {
			close(through)
		}
		last = max(last, n)
	}
	return late, <-sending
}

// fastPieces sends bursts until the last item of one is back, and says how many of that burst came. The first
// burst does not count: datagrams may overtake the call.
func fastPieces(ctx context.Context, c *alligator.RPCConn) (int, error) {
	p, err := alligator.Duplex(ctx, c, "pieces")
	if err != nil {
		return 0, err
	}
	pieces := uint64(56) // more than the 16 credits of the start and the 32 that wait
	if alligator.HasDatagrams(c) {
		pieces = 24 // more than wait without "queue"
	}
	next, through := make(chan struct{}, 1), make(chan struct{})
	sending := make(chan error, 1)
	go func() {
		for n := uint64(0); ; {
			for range pieces {
				if err := alligator.StreamSend(ctx, p, n); err != nil {
					sending <- err
					return
				}
				n++
			}
			select {
			case <-through:
				sending <- alligator.StreamCloseSend(p)
				return
			case <-next:
			case <-time.After(500 * time.Millisecond): // its last item is lost
			}
		}
	}()
	last, count, whole := int64(-1), 0, 0
	for {
		v, err := alligator.StreamRecv(ctx, p)
		if errors.Is(err, io.EOF) {
			break
		}
		n, ok := v.(uint64)
		if err != nil || !ok || int64(n) <= last {
			return 0, fmt.Errorf("%v after %d, %w", v, last, err)
		}
		if n/pieces != uint64(max(last, 0))/pieces {
			count = 0
		}
		last = int64(n)
		count++
		if n%pieces != pieces-1 || whole > 0 {
			continue
		}
		if n < pieces {
			next <- struct{}{}
		} else {
			whole = count
			close(through)
		}
	}
	return whole, <-sending
}

// fastPaced sends items with StreamPace to a side that does the same, and says how many came back.
func fastPaced(ctx context.Context, c *alligator.RPCConn) (int, error) {
	s, err := alligator.Duplex(ctx, c, "pieces", uint64(ahead/time.Millisecond))
	if err != nil {
		return 0, err
	}
	alligator.StreamPace(s, ahead)
	var last atomic.Int64
	last.Store(-1)
	sending := make(chan error, 1)
	go func() {
		for n := int64(0); n <= paced; n++ {
			most := int64(24) // fewer than may wait
			if n == paced {
				most = 1
			}
			// if the last ones are lost, it goes on after 500 ms
			for end := time.Now().Add(500 * time.Millisecond); n-last.Load() > most && time.Now().Before(end); {
				time.Sleep(time.Millisecond)
			}
			if n == paced {
				break
			}
			if err := alligator.StreamSend(ctx, s, uint64(n)); err != nil {
				sending <- err
				return
			}
		}
		sending <- alligator.StreamCloseSend(s)
	}()
	for count := 0; ; count++ {
		v, err := alligator.StreamRecv(ctx, s)
		if errors.Is(err, io.EOF) {
			return count, <-sending
		}
		n, ok := v.(uint64)
		if err != nil || !ok || int64(n) <= last.Load() {
			return 0, fmt.Errorf("%v after %d, %w", v, last.Load(), err)
		}
		last.Store(int64(n))
	}
}
