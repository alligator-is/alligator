package main

// Phase 2 part of the test peer (interop 2.8, acceptance PLANUNG 4.3). Methods and flow
// as in js/src/bin/phase2.ts (the table of methods 10–19 is there).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"iter"
	"sync"
	"sync/atomic"
	"time"

	alligator "alligator.is/go"
)

var produced, cancelled, notes atomic.Uint64

func asUint(v any) uint64 {
	n, _ := v.(uint64)
	return n
}

func wait(ctx context.Context, d time.Duration) {
	select {
	case <-time.After(d):
	case <-ctx.Done():
	}
}

func phase2Methods() []alligator.ServiceMethod {
	return []alligator.ServiceMethod{
		{Name: "count", ID: 10, Kind: alligator.KindOutput, Stream: func(ctx context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := asUint(r.Args[0])
			for i := range n {
				if err := out(i); err != nil {
					return nil, err
				}
			}
			return n, nil
		}},
		{Name: "sum", ID: 11, Kind: alligator.KindInput, Stream: func(ctx context.Context, _ alligator.Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			var s uint64
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				s += asUint(v)
			}
			return s, nil
		}},
		{Name: "pipe", ID: 12, Kind: alligator.KindDuplex, Stream: func(ctx context.Context, _ alligator.Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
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
		{Name: "note", ID: 13, Kind: alligator.KindNotify, Handler: func(context.Context, alligator.Request) (any, error) {
			notes.Add(1)
			return nil, nil
		}},
		{Name: "ticks", ID: 14, Kind: alligator.KindOutput, Stream: func(ctx context.Context, _ alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			for i := range uint64(1_000_000) {
				if err := out(i); err != nil {
					if ctx.Err() != nil {
						cancelled.Add(1)
					}
					return nil, err
				}
			}
			return nil, nil
		}},
		{Name: "stats", ID: 15, Handler: func(_ context.Context, r alligator.Request) (any, error) {
			return []any{produced.Load(), cancelled.Load(), uint64(alligator.OpenCalls(r.Conn)), notes.Load()}, nil
		}},
		{Name: "slow", ID: 16, Kind: alligator.KindOutput, Stream: func(ctx context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := asUint(r.Args[0])
			for i := range n {
				if err := out(i); err != nil {
					return nil, err
				}
				produced.Add(1)
			}
			return n, nil
		}},
		{Name: "hold", ID: 17, Handler: func(ctx context.Context, r alligator.Request) (any, error) {
			wait(ctx, time.Duration(asUint(r.Args[0]))*time.Millisecond)
			return r.Args[0], nil
		}},
		{Name: "his", ID: 18, Kind: alligator.KindOutput, Stream: func(ctx context.Context, r alligator.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := asUint(r.Args[0])
			for range n {
				if err := out("hi"); err != nil {
					return nil, err
				}
			}
			return n, nil
		}},
		{Name: "stuck", ID: 19, Kind: alligator.KindInput, Stream: func(ctx context.Context, _ alligator.Request, _ iter.Seq2[any, error], _ func(any) error) (any, error) {
			wait(ctx, 2*time.Second)
			return uint64(0), nil
		}},
	}
}

// phase2Client is the client flow; error at the first deviation.
func phase2Client(ctx context.Context, c *alligator.RPCConn) error {
	stats := func() ([]uint64, error) {
		r, err := alligator.Call(ctx, c, "stats")
		if err != nil {
			return nil, err
		}
		a, _ := r.([]any)
		out := make([]uint64, len(a))
		for i, v := range a {
			out[i] = asUint(v)
		}
		if len(out) != 4 {
			return nil, fmt.Errorf("stats: %v", r)
		}
		return out, nil
	}
	waitStats := func(what string, cond func([]uint64) bool) error {
		end := time.Now().Add(3 * time.Second)
		for {
			s, err := stats()
			if err != nil {
				return err
			}
			if cond(s) {
				return nil
			}
			if time.Now().After(end) {
				return fmt.Errorf("%s: %v", what, s)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	drain := func(what string, s *alligator.Stream, n uint64) error {
		var i uint64
		for v, err := range alligator.Items(ctx, s) {
			if err != nil {
				return fmt.Errorf("%s: %v", what, err)
			}
			if asUint(v) != i {
				return fmt.Errorf("%s: item %d is %v", what, i, v)
			}
			i++
		}
		r, err := alligator.StreamResult(ctx, s)
		if err != nil || i != n || asUint(r) != n {
			return fmt.Errorf("%s: %d items, result %v %v", what, i, r, err)
		}
		return nil
	}
	s0, err := stats()
	if err != nil {
		return err
	}

	// Source, Sink and Duplex
	cnt, err := alligator.Source(ctx, c, "count", uint64(10_000))
	if err != nil {
		return err
	}
	if err := drain("count", cnt, 10_000); err != nil {
		return err
	}
	sum, err := alligator.Sink(ctx, c, "sum", nil, func(yield func(any) bool) {
		for i := range uint64(10_000) {
			if !yield(i + 1) {
				return
			}
		}
	})
	if err != nil || asUint(sum) != 50_005_000 {
		return fmt.Errorf("sum: %v %v", sum, err)
	}
	d, err := alligator.Duplex(ctx, c, "pipe")
	if err != nil {
		return err
	}
	sendErr := make(chan error, 1)
	go func() {
		for i := range uint64(1000) {
			if err := alligator.StreamSend(ctx, d, i); err != nil {
				sendErr <- err
				return
			}
		}
		sendErr <- alligator.StreamCloseSend(d)
	}()
	if err := drain("pipe", d, 1000); err != nil {
		return err
	}
	if err := <-sendErr; err != nil {
		return fmt.Errorf("pipe send: %v", err)
	}

	// NOTIFY
	for range 5 {
		if err := alligator.Notify(ctx, c, "note"); err != nil {
			return err
		}
	}
	if err := waitStats("notify", func(s []uint64) bool { return s[3] == s0[3]+5 }); err != nil {
		return err
	}

	// Cancellation in the middle of the burst (break in Items sends ERROR 499)
	t, err := alligator.Source(ctx, c, "ticks")
	if err != nil {
		return err
	}
	got := uint64(0)
	for v, err := range alligator.Items(ctx, t) {
		if err != nil || asUint(v) != got {
			return fmt.Errorf("ticks: %v %v", v, err)
		}
		got++
		if got == 50 {
			break
		}
	}
	if err := waitStats("cancel", func(s []uint64) bool { return s[1] >= s0[1]+1 }); err != nil {
		return err
	}
	after, err := alligator.Source(ctx, c, "count", uint64(100))
	if err != nil {
		return err
	}
	if err := drain("count after cancel", after, 100); err != nil {
		return err
	}

	// Cancel storm: 100 streams, 20 at a time, cancel after one item
	for range 5 {
		var wg sync.WaitGroup
		errs := make(chan error, 20)
		for range 20 {
			wg.Go(func() {
				s, err := alligator.Source(ctx, c, "ticks")
				if err != nil {
					errs <- err
					return
				}
				for _, err := range alligator.Items(ctx, s) {
					if err != nil {
						errs <- err
					}
					break
				}
			})
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			return fmt.Errorf("cancel storm: %v", err)
		}
	}
	if err := waitStats("cancel storm", func(s []uint64) bool { return s[1] >= s0[1]+101 && s[2] == 1 }); err != nil {
		return err
	}
	if r, err := alligator.Sink(ctx, c, "sum", nil, func(yield func(any) bool) { _ = yield(uint64(1)) && yield(uint64(2)) && yield(uint64(3)) }); err != nil || asUint(r) != 6 {
		return fmt.Errorf("sum after storm: %v %v", r, err)
	}

	// Slow reader: the sender stops at the credit window.
	s1, err := stats()
	if err != nil {
		return err
	}
	slow, err := alligator.Source(ctx, c, "slow", uint64(1000))
	if err != nil {
		return err
	}
	time.Sleep(300 * time.Millisecond)
	if s, err := stats(); err != nil || s[0]-s1[0] != 16 {
		return fmt.Errorf("slow reader: %v sent instead of 16 (%v)", s[0]-s1[0], err)
	}
	for i := range uint64(8) {
		v, err := alligator.StreamRecv(ctx, slow)
		if err != nil || asUint(v) != i {
			return fmt.Errorf("slow item %d: %v %v", i, v, err)
		}
	}
	time.Sleep(300 * time.Millisecond)
	if s, err := stats(); err != nil || s[0]-s1[0] != 24 {
		return fmt.Errorf("after 8 read: %v instead of 24 (%v)", s[0]-s1[0], err)
	}
	for i := uint64(8); ; i++ {
		v, err := alligator.StreamRecv(ctx, slow)
		if errors.Is(err, io.EOF) {
			if i != 1000 {
				return fmt.Errorf("slow: %d items", i)
			}
			break
		}
		if err != nil || asUint(v) != i {
			return fmt.Errorf("slow item %d: %v %v", i, v, err)
		}
	}
	if r, err := alligator.StreamResult(ctx, slow); err != nil || asUint(r) != 1000 {
		return fmt.Errorf("slow result: %v %v", r, err)
	}

	// 65 concurrent calls: exactly one gets 429.
	res := make(chan error, 65)
	for range 65 {
		go func() {
			r, err := alligator.Call(ctx, c, "hold", uint64(1000))
			if err == nil && asUint(r) != 1000 {
				err = fmt.Errorf("hold: %v", r)
			}
			res <- err
		}()
	}
	ok, tooMany := 0, 0
	for range 65 {
		switch err := <-res; {
		case err == nil:
			ok++
		case code(err) == alligator.CodeTooMany:
			tooMany++
		default:
			return fmt.Errorf("65 concurrent: %v", err)
		}
	}
	if ok != 64 || tooMany != 1 {
		return fmt.Errorf("65 concurrent: %d ok, %d × 429", ok, tooMany)
	}
	return nil
}

// his reads n × "hi" (byte counting, PLANUNG 4.3).
func his(ctx context.Context, c *alligator.RPCConn, n uint64) error {
	s, err := alligator.Source(ctx, c, "his", n)
	if err != nil {
		return err
	}
	var i uint64
	for _, err := range alligator.Items(ctx, s) {
		if err != nil {
			return err
		}
		i++
	}
	r, err := alligator.StreamResult(ctx, s)
	if err != nil || i != n || asUint(r) != n {
		return fmt.Errorf("his: %d items, %v %v", i, r, err)
	}
	return nil
}
