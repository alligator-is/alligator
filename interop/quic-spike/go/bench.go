package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	alligator "alligator.is/go"
	"github.com/quic-go/quic-go"
)

type options struct {
	addr, transport, groups, bench string
	profile                        alligator.Profile
	n, parallel, size, window      int
	seconds                        float64
	fast                           bool
}

type result map[string]any

func bench(o options) (result, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if o.bench == "connect" {
		return benchConnect(ctx, o)
	}
	t := newTransport("0.0.0.0:0")
	hs, stop := context.WithTimeout(ctx, 15*time.Second)
	defer stop()
	l, err := dial(hs, o, t)
	if err != nil {
		return nil, err
	}
	defer l.close()
	switch o.bench {
	case "echo":
		return benchEcho(ctx, o, l)
	case "rate":
		return benchRate(ctx, o, l)
	case "down":
		return benchDown(ctx, o, l)
	case "items":
		return benchItems(ctx, o, l)
	case "move":
		return benchMove(ctx, l)
	case "dht":
		return benchDHT(ctx, o, l)
	}
	return nil, errors.New("unknown bench")
}

func dial(ctx context.Context, o options, t *quic.Transport) (*link, error) {
	switch o.transport {
	case "tcp":
		return dialTCP(ctx, o.addr, o.profile)
	case "quic2":
		return dialQUIC(ctx, t, o, alpnTwice)
	}
	return dialQUIC(ctx, t, o, alpnOnce)
}

func echo(ctx context.Context, l *link, size int) (time.Duration, error) {
	start := time.Now()
	c, err := l.open(ctx)
	if err != nil {
		return 0, err
	}
	msg := make([]byte, size)
	msg[0] = 'E'
	if err := c.last(msg); err != nil {
		return 0, err
	}
	got, err := c.recv()
	if err != nil {
		return 0, err
	}
	took := time.Since(start)
	if len(got) != size {
		return 0, errors.New("wrong echo")
	}
	if _, err := c.recv(); err != io.EOF {
		return 0, errors.New("no end")
	}
	return took, nil
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

// spread gives median, 95th and 99th percentile and the largest value in milliseconds.
func spread(d []time.Duration) result {
	if len(d) == 0 {
		return result{"count": 0}
	}
	slices.Sort(d)
	return result{"count": len(d), "p50": ms(d[len(d)/2]), "p95": ms(d[len(d)*95/100]), "p99": ms(d[len(d)*99/100]), "max": ms(d[len(d)-1])}
}

// benchConnect: a new connection up to the first answer, n times in a row.
func benchConnect(ctx context.Context, o options) (result, error) {
	var all []time.Duration
	for range o.n {
		t := newTransport("0.0.0.0:0")
		start := time.Now()
		l, err := dial(ctx, o, t)
		if err != nil {
			return nil, err
		}
		if _, err := echo(ctx, l, 8); err != nil {
			return nil, err
		}
		all = append(all, time.Since(start))
		l.close()
		t.Close()
		t.Conn.Close()
	}
	return spread(all), nil
}

func benchEcho(ctx context.Context, o options, l *link) (result, error) {
	end := time.Now().Add(time.Duration(o.seconds * float64(time.Second)))
	var mu sync.Mutex
	var all []time.Duration
	var fail error
	var wg sync.WaitGroup
	for range o.parallel {
		wg.Go(func() {
			var own []time.Duration
			var err error
			for time.Now().Before(end) && err == nil {
				var d time.Duration
				if d, err = echo(ctx, l, o.size); err == nil {
					own = append(own, d)
				}
			}
			mu.Lock()
			defer mu.Unlock()
			all, fail = append(all, own...), errors.Join(fail, err)
		})
	}
	wg.Wait()
	r := spread(all)
	r["perSecond"] = float64(len(all)) / o.seconds
	return r, fail
}

// benchRate: n calls per second, each starts at its time and waits for no other.
func benchRate(ctx context.Context, o options, l *link) (result, error) {
	t := time.NewTicker(time.Second / time.Duration(o.n))
	defer t.Stop()
	all := make([]time.Duration, int(o.seconds*float64(o.n)))
	errs := make([]error, len(all))
	var wg sync.WaitGroup
	for i := range all {
		<-t.C
		wg.Go(func() { all[i], errs[i] = echo(ctx, l, o.size) })
	}
	wg.Wait()
	return spread(all), errors.Join(errs...)
}

func benchDown(ctx context.Context, o options, l *link) (result, error) {
	var total atomic.Int64
	start := time.Now()
	errs := make(chan error, o.parallel)
	for range o.parallel {
		go func() {
			errs <- func() error {
				c, err := l.open(ctx)
				if err != nil {
					return err
				}
				if err := c.last(binary.BigEndian.AppendUint32([]byte{'D'}, uint32(o.seconds*1000))); err != nil {
					return err
				}
				for {
					m, err := c.recv()
					if err == io.EOF {
						return nil
					}
					if err != nil {
						return err
					}
					total.Add(int64(len(m)))
				}
			}()
		}()
	}
	var fail error
	for range o.parallel {
		fail = errors.Join(fail, <-errs)
	}
	return result{"mbit": float64(total.Load()) * 8 / 1e6 / time.Since(start).Seconds()}, fail
}

// benchItems: the way of an item from the server to here; both run on the same computer.
func benchItems(ctx context.Context, o options, l *link) (result, error) {
	c, err := l.open(ctx)
	if err != nil {
		return nil, err
	}
	req := binary.BigEndian.AppendUint32([]byte{'I'}, uint32(o.n))
	req = append(binary.BigEndian.AppendUint32(req, 10), 0)
	if o.fast {
		req[9] = 1
	}
	if err := c.last(req); err != nil {
		return nil, err
	}
	var all []time.Duration
	add := func(m []byte) {
		all = append(all, time.Duration(time.Now().UnixNano()-int64(binary.BigEndian.Uint64(m[4:]))))
	}
	if !o.fast {
		for {
			m, err := c.recv()
			if err == io.EOF {
				break
			}
			if err != nil {
				return nil, err
			}
			add(m)
		}
	} else {
		ctx, stop := context.WithCancel(ctx)
		go func() { c.recv(); stop() }()
		for {
			m, err := l.quic.ReceiveDatagram(ctx)
			if err != nil {
				break
			}
			add(m)
		}
	}
	r := spread(all)
	r["lost"] = o.n - len(all)
	return r, nil
}

// benchMove: echo every 10 ms; after one second the connection moves to another local port.
func benchMove(ctx context.Context, l *link) (result, error) {
	if l.quic == nil {
		return nil, errors.New("only over QUIC")
	}
	before := l.quic.LocalAddr().String()
	moved := make(chan error, 1)
	time.AfterFunc(time.Second, func() {
		path, err := l.quic.AddPath(newTransport("0.0.0.0:0"))
		if err == nil {
			if err = path.Probe(ctx); err == nil {
				err = path.Switch()
			}
		}
		moved <- err
	})
	var all []time.Duration
	for end := time.Now().Add(3 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		d, err := echo(ctx, l, 200)
		if err != nil {
			return nil, err
		}
		all = append(all, d)
	}
	if err := <-moved; err != nil {
		return nil, err
	}
	r := spread(all)
	r["moved"] = l.quic.LocalAddr().String() != before
	return r, nil
}

// benchDHT: packets of the DHT at the port of QUIC while calls are running, with a nonce as today
// (random) and with its two highest bits 0 (QU4h).
func benchDHT(ctx context.Context, o options, l *link) (result, error) {
	to, err := net.ResolveUDPAddr("udp4", o.addr)
	if err != nil {
		return nil, err
	}
	ask := func(mask byte) (int, error) {
		u, err := net.DialUDP("udp4", nil, to)
		if err != nil {
			return 0, err
		}
		defer u.Close()
		got, b := 0, make([]byte, 2048)
		for range 200 {
			p := make([]byte, 256)
			rand.Read(p)
			p[0] &= mask
			u.Write(p)
			u.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
			if n, err := u.Read(b); err == nil && string(b[:n]) == string(p) {
				got++
			}
		}
		return got, nil
	}
	type done struct {
		r   result
		err error
	}
	calls := make(chan done, 1)
	go func() {
		o.seconds, o.parallel = 3, 4
		r, err := benchEcho(ctx, o, l)
		calls <- done{r, err}
	}()
	today, err := ask(0xff)
	if err != nil {
		return nil, err
	}
	masked, err := ask(0x3f)
	if err != nil {
		return nil, err
	}
	d := <-calls
	return result{"sent": 200, "today": today, "masked": masked, "echo": d.r["count"]}, d.err
}
