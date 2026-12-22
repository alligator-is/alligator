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
	// RelayRetryMax is the longest wait before a new reservation after failures (SPEC 13.3).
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

func (r *ownRecord) setReserved(i int, on bool) {
	if r.admin.SetReserved(i, on) {
		r.publish()
	}
}

func (r *ownRecord) public() bool { return r.admin.Reach() == ReachPublic }

// relayLoop holds a reservation at relay i while the node is not directly reachable (U3,
// U4) and serves the accepted wishes like incoming connections (U5).
func relayLoop(ctx context.Context, n *RunningNode, rec *ownRecord, i int) {
	base, relay, ok := RelayBase(rec.relays[i])
	if !ok {
		return
	}
	random := n.mgr.random
	wait := RelayRetryMin
	for ctx.Err() == nil {
		for rec.public() {
			select {
			case <-ctx.Done():
				return
			case <-time.After(ReachTick):
			}
		}
		renew := false
		// the connection to the relay from the manager, like dialing over it (VM6c)
		if conn, release, err := managerRelay(ctx, n.mgr, base, relay); err == nil {
			renew = holdReservation(ctx, n, rec, i, conn)
			rec.setReserved(i, false)
			// gently, and only one opened for it: connections dialed over it may still run (VM6c)
			release()
		}
		if renew {
			wait = RelayRetryMin
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(WithJitter(wait, random)): // 10 s to 5 min, ±20 % (VM8)
		}
		wait = min(wait*2, RelayRetryMax)
	}
}

// holdReservation serves one reservation until it ends; true if it held and ended normally
// (after 1 h or replaced) or its connection goes away (e.g. a duplicate after 5.2: new wishes
// over it would get 421), so it is renewed at once, then on the preferred connection.
func holdReservation(ctx context.Context, n *RunningNode, rec *ownRecord, i int, conn *RPCConn) bool {
	lctx, cancel := context.WithCancel(ctx)
	defer cancel()
	ln, err := RelayListen(lctx, conn, func() { rec.setReserved(i, true) })
	if err != nil {
		return false
	}
	done := make(chan error, 1)
	go func() { done <- ServeListener(lctx, ln, n.svc, n.nc) }()
	t := time.NewTicker(ReachTick)
	defer t.Stop()
	for {
		select {
		case err := <-done:
			return errors.Is(err, net.ErrClosed) && rec.admin.Reserved()[i] && ctx.Err() == nil
		case <-RPCAway(conn):
			return rec.admin.Reserved()[i] && ctx.Err() == nil
		case <-t.C:
			if rec.public() {
				return false // directly reachable: no relay needed (U3)
			}
		case <-ctx.Done():
			return false
		}
	}
}
