package alligator

// Hole punching by the connection manager (step 4f.6, PLANUNG VM7): over a relay the
// initiator tries a direct connection by itself; the pool then prefers it and drains the
// relayed one ($goaway 4). After a failure it waits 30 min, doubled up to 24 h
// (punch_wait.go). Part of connmgr.go.
//
// Same in TS (connmgr.ts) and Rust (connmgr.rs).

import (
	"context"
	"time"
)

// autoPunch starts hole punching to peer by itself (VM7) when the preferred connection runs
// over a relay, this node is its initiator (only A starts, 12.4), punching is on and the
// other side offers node.nat.punch, and no waiting time runs. Success: the direct connection
// is preferred and the relayed one goes away. Failure: 30 min, doubled up to 24 h; a kept
// peer then tries again by itself, others at their next relayed connection.
func autoPunch(m *manager, peer PeerID) {
	if m.punch == nil {
		return
	}
	p := m.pool
	p.mu.Lock()
	closed := p.closed
	best := preferred(p, p.conns[string(peer)])
	p.mu.Unlock()
	if closed || best == nil || !RelayedConn(best) || !best.SC.Initiator {
		return
	}
	m.pmu.Lock()
	if _, running := m.punching[peer]; running || m.punchClosed {
		m.pmu.Unlock()
		return
	}
	if left := PunchRetryIn(m.punchWaits, peer, m.now()); left > 0 {
		m.pmu.Unlock()
		// a kept peer tries once the waiting time is over, also after a timer that came early
		// by the clock (CI13)
		if managerKept(m, peer) {
			punchLater(m, peer, left)
		}
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.punching[peer] = cancel
	m.pmu.Unlock()
	report(m, peer)
	go func() {
		defer func() {
			m.pmu.Lock()
			delete(m.punching, peer)
			m.pmu.Unlock()
			cancel()
			report(m, peer)
		}()
		ms, err := RemoteManifest(ctx, best)
		if err == nil && !offersMethod(ms, "node.nat.punch") {
			return // not offered: no failure
		}
		if err == nil {
			_, err = m.punch(ctx, best)
		}
		p.mu.Lock()
		closed := p.closed
		p.mu.Unlock()
		kept := managerKept(m, peer)
		m.pmu.Lock()
		defer m.pmu.Unlock()
		if err == nil {
			PunchSucceeded(m.punchWaits, peer)
			return
		}
		// the relayed connection went away meanwhile: no failure of the hole punching
		if ctx.Err() != nil || closed || m.punchClosed || Closed(best) || GoingAway(best) {
			return
		}
		delay := PunchFailed(m.punchWaits, peer, m.now(), m.netChanged)
		// a kept peer that stays relayed tries again by itself once the waiting time is over, any
		// peer after the short one that follows a network change (NW3)
		if kept || delay == PunchWaitChanged {
			punchLaterLocked(m, peer, delay)
		}
	}()
}

// punchLater: the next hole punching of a kept peer after d.
func punchLater(m *manager, peer PeerID, d time.Duration) {
	m.pmu.Lock()
	defer m.pmu.Unlock()
	punchLaterLocked(m, peer, d)
}

// punchLaterLocked is punchLater with m.pmu locked.
func punchLaterLocked(m *manager, peer PeerID, d time.Duration) {
	if m.punchClosed {
		return
	}
	if t := m.punchTimers[peer]; t != nil {
		t.Stop()
	}
	var t *time.Timer
	t = time.AfterFunc(d+time.Millisecond, func() {
		m.pmu.Lock()
		if m.punchTimers[peer] == t {
			delete(m.punchTimers, peer)
		}
		m.pmu.Unlock()
		autoPunch(m, peer)
	})
	m.punchTimers[peer] = t
}

// offersMethod: does the manifest list a method by this name?
func offersMethod(ms []Method, name string) bool {
	for _, x := range ms {
		if x.Name == name {
			return true
		}
	}
	return false
}
