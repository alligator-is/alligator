package main

// Fast data (SPEC 5.7) in the test peer. Methods and flow as in js/src/bin/fast.ts (the table of
// methods 20–23 is there).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"iter"
	"sync/atomic"
	"time"

	alligator "alligator.is/go"
)

const lastFast = 100

var lastMark, marks atomic.Uint64

func fastMethods() []alligator.ServiceMethod {
	fast := map[string]any{"delivery": "fast"}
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
	return fmt.Sprintf("datagrams=%t missing=%d", alligator.HasDatagrams(c), missing), nil
}
