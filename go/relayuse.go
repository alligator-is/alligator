package alligator

// Using relays (PLANUNG 67 step 4b.4, U1–U8): a node with "relay": {"use": [...]} holds a
// reservation at each relay while it is not directly reachable, publishes the relay
// addresses in its record and serves the accepted wishes like incoming connections. The
// connection to the relay comes from the connection manager (PLANUNG 4f.5): an open one of the
// pool or a new one at the relay's address.

import (
	"bytes"
	"context"
	"errors"
	"net"
	"slices"
	"sync"
	"time"
)

const (
	// RelayRetryMin and RelayRetryMax: waiting after a failed reservation, doubling (U4).
	RelayRetryMin = 10 * time.Second
	// RelayRetryMax is the longest wait before a new reservation after failures (SPEC 12.3).
	RelayRetryMax = 5 * time.Minute
	// RecordMaxAddrs is the most addresses of the own record (SPEC 2).
	RecordMaxAddrs = 16
)

// ownRecord is what goes into the own record (E4, U6): the direct addresses after the last
// check, then the relays with a reservation. With announce in node.json it stays.
type ownRecord struct {
	mu     sync.Mutex
	admin  *AdminState
	lookup *Lookup
	base   [][]byte
	direct [][]byte
	fixed  bool
	relays [][]byte    // from "relay": {"use"}, binary
	mapper *portMapper // with "portMapping" (D7)
}

// setDirect takes the result of a reachability check.
func (r *ownRecord) setDirect(state string, direct [][]byte) {
	r.mu.Lock()
	r.direct = direct
	r.mu.Unlock()
	r.admin.SetReach(state, direct)
	r.publish()
}

// publish sets the own record and the addresses of admin.status anew.
func (r *ownRecord) publish() {
	r.mu.Lock()
	defer r.mu.Unlock()
	rec := r.base
	if !r.fixed {
		rec = slices.Clone(r.direct)
		for i, on := range r.admin.Reserved() {
			a := r.relays[i]
			if on && len(rec) < RecordMaxAddrs && !slices.ContainsFunc(rec, func(x []byte) bool { return bytes.Equal(x, a) }) {
				rec = append(rec, a)
			}
		}
		SetAnnounce(r.lookup, rec)
	}
	r.admin.SetReach(r.admin.Reach(), rec)
}

// setReserved: the reservation counts for every address of the relay.
func (r *ownRecord) setReserved(u *relayUse, on bool) {
	changed := false
	for _, i := range u.index {
		changed = r.admin.SetReserved(i, on) || changed
	}
	if changed {
		r.publish()
	}
}

func (r *ownRecord) public() bool { return r.admin.Reach() == ReachPublic }

// relayWake wakes the waiting relay loops (network change, VM14): how often so far, and a
// channel that closes at the next wake.
type relayWake struct {
	mu    sync.Mutex
	woken uint64
	ch    chan struct{}
}

func newRelayWake() *relayWake { return &relayWake{ch: make(chan struct{})} }

// wakeRelays ends the waiting of every relay loop at once, with the shortest wait again
// (VM14); a living reservation stays.
func wakeRelays(w *relayWake) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.woken++
	close(w.ch)
	w.ch = make(chan struct{})
}

// relayWoken: how often the loops were woken so far, and the channel of the next wake.
func relayWoken(w *relayWake) (uint64, <-chan struct{}) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.woken, w.ch
}

// relaySleep waits d or until a wake, also one that came after seen was counted (the loop was busy
// then, NW4); false when ctx ended.
func relaySleep(ctx context.Context, w *relayWake, seen uint64, d time.Duration) bool {
	n, woken := relayWoken(w)
	if n != seen {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
	case <-woken:
	}
	return true
}

// relayUse is a relay from "relay": {"use"} with all its addresses there, e.g. one for QUIC and one for
// TCP: it holds one reservation, because a second one would replace it.
type relayUse struct {
	relay PeerID
	bases [][]byte
	index []int // in ownRecord.relays
}

// relayUses groups the addresses by their relay.
func relayUses(addrs [][]byte) []*relayUse {
	var out []*relayUse
	for i, a := range addrs {
		base, relay, ok := RelayBase(a)
		if !ok {
			continue
		}
		at := slices.IndexFunc(out, func(u *relayUse) bool { return u.relay == relay })
		if at < 0 {
			at = len(out)
			out = append(out, &relayUse{relay: relay})
		}
		out[at].bases, out[at].index = append(out[at].bases, base), append(out[at].index, i)
	}
	return out
}

// relayLoop holds a reservation at a relay while the node is not directly reachable (U3,
// U4) and serves the accepted wishes like incoming connections (U5). A wake ends its waiting
// at once and starts again with the shortest wait (VM14).
func relayLoop(ctx context.Context, n *RunningNode, rec *ownRecord, u *relayUse, wake *relayWake) {
	random := n.mgr.random
	wait := RelayRetryMin
	seen, _ := relayWoken(wake)
	for ctx.Err() == nil {
		if woken, _ := relayWoken(wake); woken != seen {
			seen = woken
			wait = RelayRetryMin // a network change: waiting times back (VM14)
		}
		if rec.public() {
			if !relaySleep(ctx, wake, seen, ReachTick) {
				return
			}
			continue
		}
		renew := false
		// the connection to the relay from the manager, like dialing over it (VM6c)
		if conn, release, err := managerRelay(ctx, n.mgr, u.relay, u.bases...); err == nil {
			renew = holdReservation(ctx, n, rec, u, conn)
			rec.setReserved(u, false)
			// gently, and only one opened for it: connections dialed over it may still run (VM6c)
			release()
		}
		if renew {
			wait = RelayRetryMin
			continue
		}
		if !relaySleep(ctx, wake, seen, WithJitter(wait, random)) { // 10 s to 5 min, ±20 % (VM8)
			return
		}
		wait = min(wait*2, RelayRetryMax)
	}
}

// holdReservation serves one reservation until it ends; true if it held and ended normally
// (after 1 h or replaced) or its connection goes away (e.g. a duplicate after 5.2: new wishes
// over it would get 421), so it is renewed at once, then on the preferred connection.
func holdReservation(ctx context.Context, n *RunningNode, rec *ownRecord, u *relayUse, conn *RPCConn) bool {
	lctx, cancel := context.WithCancel(ctx)
	defer cancel()
	ln, err := RelayListen(lctx, conn, func() { rec.setReserved(u, true) })
	if err != nil {
		return false
	}
	from := time.Now()
	done := make(chan error, 1)
	go func() { done <- ServeListener(lctx, ln, n.svc, n.nc) }()
	t := time.NewTicker(ReachTick)
	defer t.Stop()
	for {
		select {
		case err := <-done:
			// a relay that ends it at once again and again is not asked without a pause (RL4)
			return errors.Is(err, net.ErrClosed) && rec.admin.Reserved()[u.index[0]] && ctx.Err() == nil && time.Since(from) >= RelayRetryMin
		case <-RPCAway(conn):
			return rec.admin.Reserved()[u.index[0]] && ctx.Err() == nil
		case <-t.C:
			if rec.public() {
				return false // directly reachable: no relay needed (U3)
			}
		case <-ctx.Done():
			return false
		}
	}
}
