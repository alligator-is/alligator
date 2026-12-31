package alligator

import (
	"context"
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
