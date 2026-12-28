package alligator

// Direct instead of relay (step 4f.6, PLANUNG VM6a, VM7): the manager starts hole punching by
// itself over a relay, only the initiator, and waits 30 min to 24 h after failures.

import (
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// recordStates collects what OnPeer reports for one peer; all returns it so far.
func recordStates(peer PeerID) (on func(PeerID, string), all func() []string) {
	var mu sync.Mutex
	var list []string
	on = func(p PeerID, state string) {
		mu.Lock()
		defer mu.Unlock()
		if p == peer {
			list = append(list, state)
		}
	}
	all = func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(list)
	}
	return on, all
}

func liveConns(n *RunningNode, peer PeerID) []*RPCConn {
	var out []*RPCConn
	for _, c := range NodeConns(n, peer) {
		if !Closed(c) && !GoingAway(c) {
			out = append(out, c)
		}
	}
	return out
}

func until(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(8 * time.Second); !cond(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal(what)
		}
	}
}

// punchViaRelay: R serves the relay, B (seed 41) is reachable through it; A (seed 42) knows
// only B's relay address and dials it. onA and onB get the states of the other one.
func punchViaRelay(t *testing.T, aExtra string, onA, onB func(PeerID, string)) (a, b *RunningNode) {
	r := connNode(t, `, "relay": {"serve": true}`, 40, "", nil)
	relayAddr := "/ip4/127.0.0.1/tcp/" + r.Addresses[0][strings.LastIndex(r.Addresses[0], ":")+1:] + "/alg-relay/" + r.Peer
	b = connNode(t, `, "relay": {"use": ["`+relayAddr+`"]}`, 41, `right("node.relay.reserve"); right("node.relay.accept"); right("echo");`, onB)
	a = connNode(t, aExtra, 42, `right("node.relay.connect"); right("echo");`, onA)
	dialOverRelay(t, a, b, mustMA(t, relayAddr))
	return a, b
}

func TestPunchWaitTimes(t *testing.T) {
	const h = time.Hour
	var got []time.Duration
	for _, n := range []int{1, 2, 3, 4, 5, 6, 7, 8, 20} {
		got = append(got, PunchWaitDelay(n))
	}
	if !slices.Equal(got, []time.Duration{30 * time.Minute, h, 2 * h, 4 * h, 8 * h, 16 * h, 24 * h, 24 * h, 24 * h}) {
		t.Fatal(got)
	}
	// with an injected clock: blocked until the waiting time is over
	waits := map[PeerID]PunchWait{}
	b := PeerID(peerOf(41))
	now := time.Unix(1_000_000, 0)
	var seen []time.Duration
	for range 8 {
		if !PunchAllowed(waits, b, now) {
			t.Fatal("not allowed at the end of the waiting time")
		}
		d := PunchFailed(waits, b, now, time.Time{})
		seen = append(seen, d)
		if PunchAllowed(waits, b, now.Add(d-time.Millisecond)) {
			t.Fatal("allowed before the end")
		}
		now = now.Add(d)
	}
	if !slices.Equal(seen, []time.Duration{30 * time.Minute, h, 2 * h, 4 * h, 8 * h, 16 * h, 24 * h, 24 * h}) {
		t.Fatal(seen)
	}
	// a network change (VM14): a new attempt at once and again 30 min
	PunchFailed(waits, b, now, time.Time{})
	if PunchAllowed(waits, b, now) {
		t.Fatal("allowed during the waiting time")
	}
	PunchNetChanged(waits)
	if !PunchAllowed(waits, b, now) || PunchFailed(waits, b, now, time.Time{}) != 30*time.Minute {
		t.Fatal("not reset by the network change")
	}
	// in the first 6 min after a network change a failure waits 3 min and does not count (NW3), then 30 min
	PunchNetChanged(waits)
	changed := now
	now = now.Add(10 * time.Second)
	for range 2 {
		if d := PunchFailed(waits, b, now, changed); d != 3*time.Minute || waits[b].Failures != 0 {
			t.Fatal("right after a network change:", d, waits[b])
		}
		now = now.Add(3 * time.Minute)
		if !PunchAllowed(waits, b, now) {
			t.Fatal("not allowed 3 min after the failure")
		}
	}
	if d := PunchFailed(waits, b, now, changed); d != 30*time.Minute {
		t.Fatal("the next failure after a network change:", d)
	}
	now = now.Add(30 * time.Minute)
	// a change in between, while failures count: they stay
	if d := PunchFailed(waits, b, now, now); d != time.Hour {
		t.Fatal("a failure that counts already:", d)
	}
	// once it has worked: 30 min again
	PunchFailed(waits, b, now, time.Time{})
	PunchSucceeded(waits, b)
	if PunchFailed(waits, b, now, time.Time{}) != 30*time.Minute {
		t.Fatal("not reset by a success")
	}
}

// Over a relay the manager ends direct after hole punching, without the application; only the
// initiator starts it (VM7).
func TestAutoPunchOverRelay(t *testing.T) {
	onA, statesA := recordStates(PeerID(peerOf(41)))
	onB, statesB := recordStates(PeerID(peerOf(42)))
	a, b := punchViaRelay(t, "", onA, onB)
	until(t, "direct by itself", func() bool {
		cs := liveConns(a, b.PeerID)
		return len(cs) == 1 && !RelayedConn(cs[0])
	})
	until(t, "the relayed one is gone", func() bool {
		for _, c := range NodeConns(a, b.PeerID) {
			if RelayedConn(c) && !Closed(c) {
				return false
			}
		}
		return true
	})
	states := statesA()
	punching, lastDirect, count := -1, -1, 0
	for i, s := range states {
		switch s {
		case PeerPunching:
			count++
			if punching < 0 {
				punching = i
			}
		case PeerDirect:
			lastDirect = i
		}
	}
	if count != 1 {
		t.Fatal("A punched", count, "times:", states)
	}
	if relayed := slices.Index(states, PeerRelayed); relayed < 0 || relayed > punching || lastDirect < punching {
		t.Fatal(states)
	}
	if slices.Contains(statesB(), PeerPunching) {
		t.Fatal("B, the responder over the relay, started:", statesB())
	}
}

// With "connect": {"punch": false} the connection stays relayed (VM7).
func TestNoAutoPunchWhenOff(t *testing.T) {
	onA, statesA := recordStates(PeerID(peerOf(41)))
	a, b := punchViaRelay(t, `, "connect": {"punch": false}`, onA, nil)
	time.Sleep(1500 * time.Millisecond)
	cs := liveConns(a, b.PeerID)
	if len(cs) != 1 || !RelayedConn(cs[0]) {
		t.Fatal("not one relayed connection:", len(cs))
	}
	if slices.Contains(statesA(), PeerPunching) {
		t.Fatal(statesA())
	}
}
