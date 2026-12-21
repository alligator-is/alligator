package main

// Phase-2-Teil des Test-Peers (Interop 2.8, Abnahme PLANUNG 4.3). Methoden und Ablauf
// wie in js/src/bin/phase2.ts (dort die Tabelle der Methoden 10–19).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"iter"
	"sync"
	"sync/atomic"
	"time"

	wire "alligator-wire"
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

func phase2Methods() []wire.ServiceMethod {
	return []wire.ServiceMethod{
		{Name: "count", ID: 10, Kind: wire.KindOutput, Stream: func(ctx context.Context, r wire.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := asUint(r.Args[0])
			for i := range n {
				if err := out(i); err != nil {
					return nil, err
				}
			}
			return n, nil
		}},
		{Name: "sum", ID: 11, Kind: wire.KindInput, Stream: func(ctx context.Context, _ wire.Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			var s uint64
			for v, err := range in {
				if err != nil {
					return nil, err
				}
				s += asUint(v)
			}
			return s, nil
		}},
		{Name: "pipe", ID: 12, Kind: wire.KindDuplex, Stream: func(ctx context.Context, _ wire.Request, in iter.Seq2[any, error], out func(any) error) (any, error) {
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
		{Name: "note", ID: 13, Kind: wire.KindNotify, Handler: func(context.Context, wire.Request) (any, error) {
			notes.Add(1)
			return nil, nil
		}},
		{Name: "ticks", ID: 14, Kind: wire.KindOutput, Stream: func(ctx context.Context, _ wire.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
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
		{Name: "stats", ID: 15, Handler: func(_ context.Context, r wire.Request) (any, error) {
			return []any{produced.Load(), cancelled.Load(), uint64(wire.OpenCalls(r.Conn)), notes.Load()}, nil
		}},
		{Name: "slow", ID: 16, Kind: wire.KindOutput, Stream: func(ctx context.Context, r wire.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := asUint(r.Args[0])
			for i := range n {
				if err := out(i); err != nil {
					return nil, err
				}
				produced.Add(1)
			}
			return n, nil
		}},
		{Name: "hold", ID: 17, Handler: func(ctx context.Context, r wire.Request) (any, error) {
			wait(ctx, time.Duration(asUint(r.Args[0]))*time.Millisecond)
			return r.Args[0], nil
		}},
		{Name: "his", ID: 18, Kind: wire.KindOutput, Stream: func(ctx context.Context, r wire.Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			n := asUint(r.Args[0])
			for range n {
				if err := out("hi"); err != nil {
					return nil, err
				}
			}
			return n, nil
		}},
		{Name: "stuck", ID: 19, Kind: wire.KindInput, Stream: func(ctx context.Context, _ wire.Request, _ iter.Seq2[any, error], _ func(any) error) (any, error) {
			wait(ctx, 2*time.Second)
			return uint64(0), nil
		}},
	}
}

// phase2Client ist der Ablauf des Clients; Fehler bei der ersten Abweichung.
func phase2Client(ctx context.Context, c *wire.RPCConn) error {
	stats := func() ([]uint64, error) {
		r, err := wire.Call(ctx, c, "stats")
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
	drain := func(what string, s *wire.Stream, n uint64) error {
		var i uint64
		for v, err := range wire.Items(ctx, s) {
			if err != nil {
				return fmt.Errorf("%s: %v", what, err)
			}
			if asUint(v) != i {
				return fmt.Errorf("%s: Item %d ist %v", what, i, v)
			}
			i++
		}
		r, err := wire.StreamResult(ctx, s)
		if err != nil || i != n || asUint(r) != n {
			return fmt.Errorf("%s: %d Items, Ergebnis %v %v", what, i, r, err)
		}
		return nil
	}
	s0, err := stats()
	if err != nil {
		return err
	}

	// Source, Sink und Duplex
	cnt, err := wire.Source(ctx, c, "count", uint64(10_000))
	if err != nil {
		return err
	}
	if err := drain("count", cnt, 10_000); err != nil {
		return err
	}
	sum, err := wire.Sink(ctx, c, "sum", nil, func(yield func(any) bool) {
		for i := range uint64(10_000) {
			if !yield(i + 1) {
				return
			}
		}
	})
	if err != nil || asUint(sum) != 50_005_000 {
		return fmt.Errorf("sum: %v %v", sum, err)
	}
	d, err := wire.Duplex(ctx, c, "pipe")
	if err != nil {
		return err
	}
	sendErr := make(chan error, 1)
	go func() {
		for i := range uint64(1000) {
			if err := wire.StreamSend(ctx, d, i); err != nil {
				sendErr <- err
				return
			}
		}
		sendErr <- wire.StreamCloseSend(d)
	}()
	if err := drain("pipe", d, 1000); err != nil {
		return err
	}
	if err := <-sendErr; err != nil {
		return fmt.Errorf("pipe senden: %v", err)
	}

	// NOTIFY
	for range 5 {
		if err := wire.Notify(ctx, c, "note"); err != nil {
			return err
		}
	}
	if err := waitStats("notify", func(s []uint64) bool { return s[3] == s0[3]+5 }); err != nil {
		return err
	}

	// Abbruch mitten im Burst (break in Items sendet ERROR 499)
	t, err := wire.Source(ctx, c, "ticks")
	if err != nil {
		return err
	}
	got := uint64(0)
	for v, err := range wire.Items(ctx, t) {
		if err != nil || asUint(v) != got {
			return fmt.Errorf("ticks: %v %v", v, err)
		}
		got++
		if got == 50 {
			break
		}
	}
	if err := waitStats("Abbruch", func(s []uint64) bool { return s[1] >= s0[1]+1 }); err != nil {
		return err
	}
	after, err := wire.Source(ctx, c, "count", uint64(100))
	if err != nil {
		return err
	}
	if err := drain("count nach Abbruch", after, 100); err != nil {
		return err
	}

	// Abbruch-Sturm: 100 Streams, je 20 gleichzeitig, nach einem Item abbrechen
	for range 5 {
		var wg sync.WaitGroup
		errs := make(chan error, 20)
		for range 20 {
			wg.Go(func() {
				s, err := wire.Source(ctx, c, "ticks")
				if err != nil {
					errs <- err
					return
				}
				for _, err := range wire.Items(ctx, s) {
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
			return fmt.Errorf("Abbruch-Sturm: %v", err)
		}
	}
	if err := waitStats("Abbruch-Sturm", func(s []uint64) bool { return s[1] >= s0[1]+101 && s[2] == 1 }); err != nil {
		return err
	}
	if r, err := wire.Sink(ctx, c, "sum", nil, func(yield func(any) bool) { _ = yield(uint64(1)) && yield(uint64(2)) && yield(uint64(3)) }); err != nil || asUint(r) != 6 {
		return fmt.Errorf("sum nach Sturm: %v %v", r, err)
	}

	// Langsamer Leser: Der Sender bleibt am Credit-Fenster stehen.
	s1, err := stats()
	if err != nil {
		return err
	}
	slow, err := wire.Source(ctx, c, "slow", uint64(1000))
	if err != nil {
		return err
	}
	time.Sleep(300 * time.Millisecond)
	if s, err := stats(); err != nil || s[0]-s1[0] != 16 {
		return fmt.Errorf("langsamer Leser: %v gesendet statt 16 (%v)", s[0]-s1[0], err)
	}
	for i := range uint64(8) {
		v, err := wire.StreamRecv(ctx, slow)
		if err != nil || asUint(v) != i {
			return fmt.Errorf("slow Item %d: %v %v", i, v, err)
		}
	}
	time.Sleep(300 * time.Millisecond)
	if s, err := stats(); err != nil || s[0]-s1[0] != 24 {
		return fmt.Errorf("nach 8 gelesenen: %v statt 24 (%v)", s[0]-s1[0], err)
	}
	for i := uint64(8); ; i++ {
		v, err := wire.StreamRecv(ctx, slow)
		if errors.Is(err, io.EOF) {
			if i != 1000 {
				return fmt.Errorf("slow: %d Items", i)
			}
			break
		}
		if err != nil || asUint(v) != i {
			return fmt.Errorf("slow Item %d: %v %v", i, v, err)
		}
	}
	if r, err := wire.StreamResult(ctx, slow); err != nil || asUint(r) != 1000 {
		return fmt.Errorf("slow Ergebnis: %v %v", r, err)
	}

	// 65 gleichzeitige Aufrufe: genau einer bekommt 429.
	res := make(chan error, 65)
	for range 65 {
		go func() {
			r, err := wire.Call(ctx, c, "hold", uint64(1000))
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
		case code(err) == wire.CodeTooMany:
			tooMany++
		default:
			return fmt.Errorf("65 gleichzeitig: %v", err)
		}
	}
	if ok != 64 || tooMany != 1 {
		return fmt.Errorf("65 gleichzeitig: %d ok, %d × 429", ok, tooMany)
	}
	return nil
}

// his liest n × "hi" (Byte-Zählung, PLANUNG 4.3).
func his(ctx context.Context, c *wire.RPCConn, n uint64) error {
	s, err := wire.Source(ctx, c, "his", n)
	if err != nil {
		return err
	}
	var i uint64
	for _, err := range wire.Items(ctx, s) {
		if err != nil {
			return err
		}
		i++
	}
	r, err := wire.StreamResult(ctx, s)
	if err != nil || i != n || asUint(r) != n {
		return fmt.Errorf("his: %d Items, %v %v", i, r, err)
	}
	return nil
}
