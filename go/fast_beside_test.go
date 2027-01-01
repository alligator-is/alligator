package alligator

import (
	"context"
	"fmt"
	"iter"
	"net"
	"slices"
	"testing"
	"time"
)

// Fast NOTIFYs beside a call that sends as much as the connection takes (SPEC 5.7). Same test as in
// rust/src/fast_beside_tests.rs.

// slowLine is a line to the node that takes so many bytes a second in this direction and holds what comes in
// 100 ms.
func slowLine(t *testing.T, to *net.UDPAddr, rate float64) *net.UDPAddr {
	t.Helper()
	bind := func() *net.UDPConn {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	near, far := bind(), bind()
	type packet struct {
		at time.Time
		b  []byte
	}
	queue := make(chan packet, 4096)
	from := make(chan *net.UDPAddr, 1)
	go func() {
		defer close(queue)
		free, known := time.Now(), false
		for buf := make([]byte, 2000); t.Context().Err() == nil; {
			n, a, err := near.ReadFromUDP(buf)
			if err != nil {
				continue // Windows says here that nobody heard an earlier one
			}
			if !known {
				known = true
				from <- a
			}
			took := time.Duration(float64(n) / rate * float64(time.Second))
			if now := time.Now(); free.Before(now) {
				free = now
			}
			if time.Until(free) < 100*time.Millisecond { // otherwise there is no room
				free = free.Add(took)
				queue <- packet{free, slices.Clone(buf[:n])}
			}
		}
	}()
	go func() {
		for p := range queue {
			time.Sleep(time.Until(p.at))
			far.WriteToUDP(p.b, to)
		}
	}()
	go func() {
		a := <-from
		for buf := make([]byte, 2000); t.Context().Err() == nil; {
			if n, _, err := far.ReadFromUDP(buf); err == nil {
				near.WriteToUDP(buf[:n], a)
			}
		}
	}()
	return near.LocalAddr().(*net.UDPAddr)
}

// quicOver dials a node over QUIC through a line.
func quicOver(t *testing.T, n *testNode, addr *net.UDPAddr) *RPCConn {
	t.Helper()
	hc, _ := cfgs(t)
	q, err := DialQUIC(quicContext(t), n.from, addr, hc, Hello{ManifestHash: make([]byte, HashSize)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseQUIC(q) })
	c := ServeRPC(q.Control, mustService(t, nil), RPCConfig{})
	t.Cleanup(func() { CloseRPC(c) })
	return c
}

func TestNotifyBesideALargeUpload(t *testing.T) {
	type note struct {
		i  uint64
		at time.Time
	}
	notes := make(chan note, 100)
	svc := mustService(t, []ServiceMethod{
		{Name: "note", ID: 23, Kind: KindNotify, Describe: fast, Handler: func(_ context.Context, r Request) (any, error) {
			notes <- note{r.Args[0].(uint64), time.Now()}
			return nil, nil
		}},
		{Name: "bulk", ID: 40, Kind: KindInput, Stream: func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
			for _, err := range in {
				if err != nil {
					return nil, err
				}
			}
			return nil, nil
		}},
	})
	n := quicTestNode(t, svc, RPCConfig{})
	c := quicOver(t, n, slowLine(t, n.quic.Addr, 500_000))
	if err := Notify(quicContext(t), c, "note", uint64(0)); err != nil { // brings $fast
		t.Fatal(err)
	}
	eventually(t, "no $fast", knowsFast(c, 23))
	<-notes
	up, err := OpenStreamName(t.Context(), c, "bulk", nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	go func() {
		for StreamSend(ctx, up, make([]byte, 60_000)) == nil {
		}
	}()
	time.Sleep(500 * time.Millisecond) // the connection is full by now
	var sent []time.Time
	for i := range uint64(50) {
		sent = append(sent, time.Now())
		if err := Notify(quicContext(t), c, "note", i); err != nil {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	var late []time.Duration
	for len(notes) > 0 {
		x := <-notes
		late = append(late, x.at.Sub(sent[x.i]))
	}
	slices.Sort(late)
	if len(late) < 45 || late[len(late)/2] > 250*time.Millisecond {
		t.Fatalf("%d of 50 came, %v", len(late), late)
	}
	t.Logf("%d came, %v", len(late), late)
}

// Datagrams have no CREDIT, and with a short "queue" the oldest goes before it has waited for long. So what waits here
// does not say enough about a way that is slow, and some are dropped or lost on a free one, too (PLANUNG FQ32). Same
// test as in rust/src/quic_line_tests.rs.
func TestDatagramsWithAShortQueue(t *testing.T) {
	for _, x := range []struct {
		name         string
		queue, burst int
		gap          time.Duration
		rate         float64 // bytes a second; an item has about 1075 of them on the way
		upload       bool    // beside it, as fast as it goes
		slow         bool
	}{
		{"a third", 1, 1, 10 * time.Millisecond, 36_000, false, true},
		{"a third, queue 4", 4, 1, 10 * time.Millisecond, 36_000, false, true},
		{"two thirds", 1, 1, 10 * time.Millisecond, 72_000, false, true},
		{"less than nine tenths, lost on the way", 1, 1, 20 * time.Millisecond, 46_000, false, true},
		{"free", 1, 1, 10 * time.Millisecond, 1_250_000, false, false},
		{"free, three at once", 1, 3, 33 * time.Millisecond, 1_250_000, false, false},
		{"free, ten at once, queue 4", 4, 10, 33 * time.Millisecond, 1_250_000, false, false},
		{"beside an upload", 1, 1, 10 * time.Millisecond, 1_250_000, true, false},
	} {
		t.Run(x.name, func(t *testing.T) {
			t.Parallel()
			take := func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
				for range in {
				}
				return nil, nil
			}
			svc := mustService(t, []ServiceMethod{
				{Name: "flow", ID: 50, Kind: KindInput, Describe: queued(x.queue), Stream: take},
				{Name: "bulk", ID: 51, Kind: KindInput, Stream: take},
			})
			n := quicTestNode(t, svc, RPCConfig{})
			c := quicOver(t, n, slowLine(t, n.quic.Addr, x.rate))
			up, err := OpenStreamName(quicContext(t), c, "flow", nil)
			if err != nil {
				t.Fatal(err)
			}
			eventually(t, "no $fast", knowsFast(c, 50))
			if x.upload {
				bulk, err := OpenStreamName(quicContext(t), c, "bulk", nil)
				if err != nil {
					t.Fatal(err)
				}
				go func() {
					for StreamSend(t.Context(), bulk, make([]byte, 20_000)) == nil {
					}
				}()
			}
			slow, all := 0, 0
			start := time.Now()
			for next := start; time.Since(start) < 5*time.Second; time.Sleep(time.Millisecond) {
				if !time.Now().Before(next) {
					next = next.Add(x.gap)
					for range x.burst {
						if err := StreamSend(quicContext(t), up, make([]byte, 1000)); err != nil {
							t.Fatal(err)
						}
					}
				}
				if time.Since(start) > 2*time.Second { // until then the way fills up
					all++
					if StreamLine(up).Slow {
						slow++
					}
				}
			}
			l := StreamLine(up)
			if x.slow && slow < all/2 || !x.slow && slow > all/4 { // a computer that is busy may hold the program up for a moment
				t.Errorf("slow %d of %d times, %+v", slow, all, l)
			}
			if x.burst > x.queue && l.Dropped == 0 {
				t.Error("none dropped")
			}
		})
	}
}

// A program may send nothing at all as long as the way is slow. Then it hears nothing new about the way, and has to go on
// soon all the same.
func TestDatagramsGoOnAfterAPause(t *testing.T) {
	for i := range 4 {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			t.Parallel()
			take := func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
				for range in {
				}
				return nil, nil
			}
			n := quicTestNode(t, mustService(t, []ServiceMethod{{Name: "flow", ID: 50, Kind: KindInput, Describe: queued(1), Stream: take}}), RPCConfig{})
			c := quicOver(t, n, slowLine(t, n.quic.Addr, 36_000))
			up, err := OpenStreamName(quicContext(t), c, "flow", nil)
			if err != nil {
				t.Fatal(err)
			}
			eventually(t, "no $fast", knowsFast(c, 50))
			var pauses []time.Duration
			start := time.Now()
			for last, slow := start, false; time.Since(start) < 6*time.Second; time.Sleep(10 * time.Millisecond) {
				before := slow
				if slow = StreamLine(up).Slow; slow {
					if !before {
						pauses = append(pauses, 0)
					}
					pauses[len(pauses)-1] = time.Since(last)
					continue
				}
				last = time.Now()
				if err := StreamSend(quicContext(t), up, make([]byte, 1000)); err != nil {
					t.Fatal(err)
				}
			}
			slices.Sort(pauses)
			// it takes 300 ms; what got lost counts for a second, and without a next item for ever
			if len(pauses) == 0 || pauses[len(pauses)/2] > 600*time.Millisecond {
				t.Errorf("%v", pauses)
			}
		})
	}
}
