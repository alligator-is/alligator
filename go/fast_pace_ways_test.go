package alligator

import (
	"context"
	"iter"
	"testing"
	"time"
)

// StreamPace and StreamLine over all transports, and with a node that lets no more than 16 items come at once.
// Same tests as in rust/src/fast_pace_ways_tests.rs.

const paceAhead = 50 * time.Millisecond

// flowNode: flow (50) and newest (52), which has no "queue", take items, from number 299 on only once hold closes. film (51)
// sends the numbers up to its argument, one each millisecond.
func flowNode(t *testing.T) *fastNode {
	n := &fastNode{got: make(chan any, 4096), hold: make(chan struct{})}
	flow := func(_ context.Context, _ Request, in iter.Seq2[any, error], _ func(any) error) (any, error) {
		for v, err := range in {
			if err != nil {
				return nil, err
			}
			n.got <- v
			if v.(uint64) >= 299 {
				<-n.hold
			}
		}
		return nil, nil
	}
	n.svc = mustService(t, []ServiceMethod{
		{Name: "flow", ID: 50, Kind: KindInput, Describe: queued(64), Stream: flow},
		{Name: "newest", ID: 52, Kind: KindInput, Describe: fast, Stream: flow},
		{Name: "film", ID: 51, Kind: KindOutput, Describe: queued(64), Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			StreamPace(r.Stream, paceAhead)
			for i := range r.Args[0].(uint64) {
				if err := out(i); err != nil {
					return nil, err
				}
				time.Sleep(time.Millisecond)
			}
			<-ctx.Done()
			return nil, ctx.Err()
		}},
	})
	return n
}

// usedDatagrams: did an item come in a datagram, for the only call of a connection?
func usedDatagrams(c *RPCConn) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, e := range c.in {
		if e.viaDatagram {
			return true
		}
	}
	return false
}

func TestPaceOverTheStream(t *testing.T) {
	overAllWaysWith(t, flowNode, func(t *testing.T, n *fastNode, c, s *RPCConn) {
		up, err := OpenStreamName(quicContext(t), c, "flow", nil)
		if err != nil {
			t.Fatal(err)
		}
		StreamPace(up, paceAhead)
		eventually(t, "no $fast", knowsFast(c, 50))
		for i := range uint64(300) {
			if err := StreamSend(quicContext(t), up, i); err != nil {
				t.Fatal(err)
			}
			time.Sleep(time.Millisecond)
		}
		for i := range uint64(300) {
			select {
			case v := <-n.got:
				if v != i {
					t.Fatalf("%v instead of %d", v, i)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("nothing after %d", i)
			}
		}
		if usedDatagrams(s) {
			t.Error("not over the stream")
		}
		if l := StreamLine(up); l.Waiting != 0 || l.Dropped != 0 || l.Slow || l.Rate <= 0 || l.Trip < l.Quickest { // a trip may take less than a tick of the clock
			t.Errorf("%+v", l)
		}
		for i := range uint64(100) { // the last ones wait here, 64 at most
			if err := StreamSend(quicContext(t), up, 300+i); err != nil {
				t.Fatal(err)
			}
		}
		eventually(t, "not slow", func() bool { return StreamLine(up).Slow })
		if l := StreamLine(up); l.Waits < paceAhead/2 {
			t.Errorf("slow too early: %+v", l)
		}
		close(n.hold)
		eventually(t, "the last one did not come", func() bool { return <-n.got == uint64(399) })
		if l := StreamLine(up); l.Slow {
			t.Errorf("slow with nothing waiting: %+v", l)
		}
		down, err := Source(quicContext(t), c, "film", uint64(100))
		if err != nil {
			t.Fatal(err)
		}
		for i := range uint64(100) {
			if v, err := StreamRecv(quicContext(t), down); err != nil || v != i {
				t.Fatalf("%v instead of %d, %v", v, i, err)
			}
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if down.e.viaDatagram {
			t.Error("the output does not come over the stream")
		}
	})
}

// Without "queue" an item that waits is dropped before it gets old.
func TestPaceWithoutAQueue(t *testing.T) {
	overAllWaysWith(t, flowNode, func(t *testing.T, n *fastNode, c, _ *RPCConn) {
		if HasDatagrams(c) {
			return // there these items are not paced
		}
		up, err := OpenStreamName(quicContext(t), c, "newest", nil)
		if err != nil {
			t.Fatal(err)
		}
		StreamPace(up, paceAhead)
		eventually(t, "no $fast", knowsFast(c, 52))
		send := func(i uint64) {
			if err := StreamSend(quicContext(t), up, i); err != nil {
				t.Fatal(err)
			}
			time.Sleep(time.Millisecond)
		}
		for i := range uint64(200) {
			send(i)
		}
		if l := StreamLine(up); l.Slow {
			t.Errorf("%+v", l)
		}
		// on a busy computer one item may wait long enough before the next one drops it (PLANUNG CI46)
		enough := func() bool { l := StreamLine(up); return l.Slow && l.Dropped > 0 }
		for end := time.Now().Add(5 * time.Second); !enough(); send(299) {
			if time.Now().After(end) {
				t.Fatal("not slow")
			}
		}
		c.mu.Lock()
		if up.e.dropped == 0 || up.e.pace.droppedAt.IsZero() {
			t.Error("slow without an item dropped")
		}
		c.mu.Unlock()
		close(n.hold)
		eventually(t, "slow for ever", func() bool { return !StreamLine(up).Slow })
	})
}

// Without StreamPace everything stays in datagrams, and the line is known there, too.
func TestDatagramsWithoutAPace(t *testing.T) {
	n := flowNode(t)
	node := quicTestNode(t, n.svc, RPCConfig{})
	c := dialNode(t, node, mustService(t, nil), RPCConfig{})
	s := accepted(node, c)
	up, err := OpenStreamName(quicContext(t), c, "flow", nil)
	if err != nil {
		t.Fatal(err)
	}
	eventually(t, "no $fast", knowsFast(c, 50))
	for i := range uint64(50) {
		if err := StreamSend(quicContext(t), up, i); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
	}
	<-n.got
	eventually(t, "no datagram", func() bool { return usedDatagrams(s) })
	if l := StreamLine(up); l.Rate <= 0 || l.Slow || l.Dropped != 0 {
		t.Errorf("%+v", l)
	}
	StreamPace(up, paceAhead) // too late: items in datagrams stay there
	c.mu.Lock()
	defer c.mu.Unlock()
	if !inDatagrams(c, up.e) {
		t.Error("changed to the stream")
	}
}

// A caller of an earlier draft does not widen the window over QUIC. Its first CREDIT says so, and from then on the
// items come in datagrams.
func TestPaceWithACallerThatDoesNotWiden(t *testing.T) {
	n := flowNode(t)
	c := rawQUIC(t, quicTestNode(t, n.svc, RPCConfig{}))
	s := rawCall(t, c, Frame{Type: FrameCall, ID: 1, Method: 51, Args: []any{uint64(200)}})
	frames := make(chan Frame, 100)
	go func() {
		for {
			b, err := RecvQUIC(s)
			if err != nil || b == nil {
				return
			}
			fs, _ := DecodeFrames(b)
			for _, f := range fs {
				frames <- f
			}
		}
	}()
	for i := range uint64(16) {
		if f := <-frames; f.Type != FrameItem || f.Value != i {
			t.Fatalf("%v instead of %d", f, i)
		}
	}
	time.Sleep(50 * time.Millisecond)
	if len(frames) > 0 {
		t.Fatal("more than the window")
	}
	framesOnStream(t, s, Frame{Type: FrameCredit, ID: 1, N: 0}, Frame{Type: FrameCredit, ID: 1, N: 8}) // one for nothing says nothing
	o, least := NewDatagramOpener(c.recv), uint64(16)
	for range 50 {
		b, err := c.conn.ReceiveDatagram(quicContext(t))
		if err != nil {
			t.Fatal(err)
		}
		pt, _, ok := OpenDatagram(o, b)
		f, single := datagramFrame(pt)
		if !ok || !single || f.Type != FrameItem || f.ID != s.ID || f.Value.(uint64) < least {
			t.Fatalf("%v after %d", f, least)
		}
		least = f.Value.(uint64) + 1
	}
	if len(frames) > 0 {
		t.Fatal("an item over the stream after one in a datagram")
	}
}
