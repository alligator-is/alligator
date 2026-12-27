package alligator

// Kept peers of the connection manager (step 4f.5, PLANUNG VM9, VM10, VM18): set up at once,
// held with node.conn.hold on the preferred connection and set up again after a loss, without
// anyone asking. Part of connmgr.go.
//
// Same in TS (connmgr.ts) and Rust (connmgr.rs).

import (
	"context"
	"math"
	"slices"
	"time"
)

// kept is a kept peer (VM9): its hints (from tickets), the hold on its preferred connection
// (VM10) and a pending new setup after a loss. All fields belong to manager.kmu.
type kept struct {
	peer       PeerID
	hints      [][]byte
	hold       *Hold
	retry      *time.Timer
	lost       bool
	connecting bool
	// gone: when the connection was set up that ended here last without $goaway. The other side may
	// not know yet and refuse a new one as a duplicate (NW5)
	gone    time.Time
	refused bool
}

// keepStatus is a kept peer in admin.status (VM18): retryInS only with retry (in backoff).
type keepStatus struct {
	peer     PeerID
	state    string
	retry    bool
	retryInS uint64
}

// managerKeep keeps peer connected (VM9): sets it up now and holds it; after a loss again,
// without anyone asking. Its hints are the addresses of its tickets (managerTickets).
func managerKeep(m *manager, peer PeerID) {
	m.kmu.Lock()
	if m.keep[peer] != nil {
		m.kmu.Unlock()
		return
	}
	k := &kept{peer: peer, hints: withTickets(m, peer, nil)}
	m.keep[peer] = k
	m.keepOrder = append(m.keepOrder, k)
	m.kmu.Unlock()
	keepTick(m, k)
}

// managerKept: is peer a kept peer (VM18, keep in admin.peers)?
func managerKept(m *manager, peer PeerID) bool {
	m.kmu.Lock()
	defer m.kmu.Unlock()
	return m.keep[peer] != nil
}

// managerKeepStatus is the state of the kept peers for admin.status (VM18): peer, state and
// seconds until the next try.
func managerKeepStatus(m *manager) []keepStatus {
	m.kmu.Lock()
	ks := slices.Clone(m.keepOrder)
	m.kmu.Unlock()
	out := make([]keepStatus, len(ks))
	for i, k := range ks {
		out[i] = keepStatus{peer: k.peer, state: peerState(m, k.peer)}
		if out[i].state == PeerBackoff {
			if b := waitingFor(m, k.peer); b != nil {
				out[i].retry = true
				out[i].retryInS = uint64(max(0, math.Ceil(b.until.Sub(m.now()).Seconds())))
			}
		}
	}
	return out
}

// keepEnded: the connection c of a kept peer has ended or goes away (m.kmu is locked). If the other side
// refuses c as a duplicate while there is none here, it still counts on the one that ended here without
// $goaway, e.g. from an address that is gone. It gives that up for a connection newer by ReplaceAfter
// (5.2): trying again earlier is of no use (NW5).
func keepEnded(m *manager, k *kept, c *RPCConn) {
	reason, away := goawayReason(c)
	if away && reason == GoawayLimit {
		failed(m, k.peer, k.hints, nil)
		return
	}
	k.lost = !away || reason != GoawayEnd
	k.refused = away && (reason == GoawayDuplicate || reason == GoawayDirect)
	if !away {
		k.gone = c.opened
	}
}

// keepTick: what a kept peer needs now, a hold on its preferred connection or a new setup.
// After a loss without $goaway or an idle close it waits 1 s ±20 % (state table), after a
// failure or a $goaway for a limit until the waiting time is over (the timer of failed
// reports then).
func keepTick(m *manager, k *kept) {
	p := m.pool
	key := string(k.peer)
	m.kmu.Lock()
	defer m.kmu.Unlock()
	p.mu.Lock()
	closed := p.closed
	_, dialing := p.dialing[key]
	best := preferred(p, p.conns[key])
	after := replaceAfter(p)
	p.mu.Unlock()
	if closed || m.ending.Load() || m.keep[k.peer] != k {
		return
	}
	if best != nil {
		if k.hold == nil || k.hold.Conn != best {
			if k.hold != nil {
				k.hold.End()
			}
			k.hold = OpenHold(best)
		}
		return
	}
	// The held connection ended and no other one is there. Again after 1 s ±20 %, also when the
	// other side takes it for a duplicate of one that is gone here (4f.8), but at once when the
	// other node ends. A limit of the other side counts as a failure with a waiting time, else a
	// peer that closes at once would be dialed without pause.
	if k.hold != nil && (Closed(k.hold.Conn) || GoingAway(k.hold.Conn)) {
		keepEnded(m, k, k.hold.Conn)
		k.hold.End()
		k.hold = nil
	}
	if dialing || k.connecting || k.retry != nil || waitingFor(m, k.peer) != nil {
		return
	}
	if k.lost {
		delay := WithJitter(BackoffMin, m.random)
		if k.refused {
			delay = max(delay, time.Until(k.gone.Add(after+BackoffMin)))
		}
		k.lost, k.refused = false, false
		k.retry = time.AfterFunc(delay, func() {
			m.kmu.Lock()
			k.retry = nil
			m.kmu.Unlock()
			keepTick(m, k)
		})
		return
	}
	k.connecting = true
	go func() {
		c, err := connectWith(context.Background(), m, k.peer, ConnectOptions{Addrs: k.hints}, dialHow{search: m.search, slot: true})
		m.kmu.Lock()
		k.connecting = false
		if err == nil && k.hold == nil && PoolPeek(p, k.peer) == nil {
			keepEnded(m, k, c) // refused before it was held
		}
		// no waiting time from this failure (e.g. a limit): try again in 1 s ±20 %
		if err != nil && waitingFor(m, k.peer) == nil {
			k.lost = true
		}
		m.kmu.Unlock()
		keepTick(m, k)
	}()
}
