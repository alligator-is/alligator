package alligator

// Waiting times when the clock goes back (PLANUNG CI13): a kept peer is dialed again, a kept
// peer's hole punching waits only for the rest, and the default clocks compare by the
// monotonic reading of time.Now.

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// dialsWithin: dials of a kept peer that can never be reached, within d; now nil = time.Now.
func dialsWithin(d time.Duration, now func() time.Time) int {
	var dials atomic.Int32
	m := newManager(PeerID(peerOf(1)), func(context.Context, PeerID, [][]byte, dialHow) (*RPCConn, error) {
		dials.Add(1)
		return nil, errors.New("not there")
	}, managerOptions{random: func() float64 { return 0.5 }, now: now})
	managerKeep(m, PeerID(peerOf(2)))
	time.Sleep(d)
	managerClose(m, CloseNodeWait)
	return int(dials.Load())
}

func TestKeptPeerDialedAgainWhenClockGoesBack(t *testing.T) {
	// steady: 0, 1 and 3 s
	if n := dialsWithin(3600*time.Millisecond, nil); n != 3 {
		t.Fatal("steady:", n, "dials")
	}
	// 300 ms back after 200 ms: the timer of the first waiting time comes early by the clock
	t0 := time.Now()
	back := func() time.Time {
		now := time.Now()
		if now.Sub(t0) > 200*time.Millisecond {
			return now.Add(-300 * time.Millisecond)
		}
		return now
	}
	if n := dialsWithin(3900*time.Millisecond, back); n < 3 {
		t.Fatal("not dialed again after the rest of the waiting time:", n, "dials")
	}
}

// Go cannot set back the clock behind time.Now, and no Time can get another wall clock with
// the same monotonic reading. Comparisons (Sub, Before) of two Times with a monotonic reading
// use that reading alone, so the default clocks are monotonic for waiting times when their
// values carry one ("m=" in String) and the stored waiting times keep it (Add keeps it, Round,
// Truncate, UTC and In would drop it).
func TestDefaultClocksAreMonotonic(t *testing.T) {
	mono := func(what string, x time.Time) {
		t.Helper()
		if !strings.Contains(x.String(), " m=") {
			t.Fatal(what, "without a monotonic reading:", x)
		}
	}
	m := newManager(PeerID(peerOf(1)), func(context.Context, PeerID, [][]byte, dialHow) (*RPCConn, error) {
		return nil, errors.New("not there")
	}, managerOptions{})
	defer managerClose(m, CloseNodeWait)
	mono("the manager's clock", m.now())
	peer := PeerID(peerOf(2))
	failed(m, peer, nil, nil)
	m.bmu.Lock()
	until := m.backoff[peer].until
	m.bmu.Unlock()
	mono("a waiting time", until)
	waits := map[PeerID]PunchWait{}
	PunchFailed(waits, peer, m.now(), time.Time{})
	mono("a waiting time of hole punching", waits[peer].Until)
	mono("the dial limits' clock", NewDialLimits(1, 1, nil).Now())
	mono("the node's clock (network watch, mDNS)", newNodeFinder(NodeConfigFile{}, NewNodeKeys(CreateKeyRing("test"), nil), RunOptions{}).now())
}

func TestPunchRetryIn(t *testing.T) {
	waits := map[PeerID]PunchWait{}
	b := PeerID(peerOf(41))
	now := time.UnixMilli(1_000_000)
	delay := PunchFailed(waits, b, now, time.Time{})
	if got := PunchRetryIn(waits, b, now); got != delay {
		t.Fatal("at the start:", got)
	}
	// the timer fires after delay, but the clock went back 1 s meanwhile: 1 s more, not 30 min
	if got := PunchRetryIn(waits, b, now.Add(delay-time.Second)); got != time.Second {
		t.Fatal("1 s before the end:", got)
	}
	if got := PunchRetryIn(waits, b, now.Add(delay)); got != 0 {
		t.Fatal("at the end:", got)
	}
	if got := PunchRetryIn(waits, PeerID(peerOf(42)), now); got != 0 {
		t.Fatal("without a waiting time:", got)
	}
}
