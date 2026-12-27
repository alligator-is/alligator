package alligator

// Network change in the connection manager (step 4f.7, PLANUNG VM14): every waiting time
// ends, kept peers are set up anew next to their open connections, hole punching again. Part
// of connmgr.go; what the node does besides is in netchange.go.
//
// Same in TS (connmgr.ts) and Rust (connmgr.rs).

import (
	"context"
	"slices"
	"time"
)

// managerNetChanged: the node's network changed (VM14). Every waiting time ends (VM8, VM7), also the
// one during which TCP begins (QU4k), kept peers are set up anew at once, also next to an open
// connection (5.2 keeps the newer one, the open one stays as long as it lives), and relayed
// connections try hole punching again. A connection this node has dialed over QUIC goes on from the
// new address (QU4j): a $ping shows the other side the new way at once, and if it answers, a kept peer
// needs no new setup. Returns the parts reached: "keep", "punch"; nothing on a closed node.
func managerNetChanged(m *manager) []string {
	p := m.pool
	p.mu.Lock()
	closed := p.closed
	p.mu.Unlock()
	if closed {
		return nil
	}
	m.bmu.Lock()
	var waited []PeerID
	for peer, b := range m.backoff {
		b.timer.Stop()
		waited = append(waited, peer)
	}
	clear(m.backoff)
	clear(m.tcpFirst) // UDP may get through here
	m.bmu.Unlock()
	// a peer reported in backoff is idle now (kept ones go on below)
	for _, peer := range waited {
		if !managerKept(m, peer) {
			report(m, peer)
		}
	}
	m.kmu.Lock()
	ks := slices.Clone(m.keepOrder)
	m.kmu.Unlock()
	for _, k := range ks {
		keepRenew(m, k)
	}
	m.pmu.Lock()
	PunchNetChanged(m.punchWaits)
	m.netChanged = m.now()
	for _, t := range m.punchTimers {
		t.Stop()
	}
	clear(m.punchTimers)
	m.pmu.Unlock()
	for _, c := range PoolAll(p) {
		switch {
		case c.Peer == "":
		case RelayedConn(c):
			autoPunch(m, c.Peer)
		case !managerKept(m, c.Peer):
			go goesOn(c)
		}
	}
	var done []string
	if len(ks) > 0 {
		done = append(done, "keep")
	}
	if m.punch != nil {
		done = append(done, "punch")
	}
	return done
}

// GoesOnTimeout: a connection over QUIC that answers within this time after a network change goes on (12.1).
const GoesOnTimeout = 5 * time.Second

// goesOn: has this node dialed the connection over QUIC, and does the other side still answer after a
// network change? Only the dialing side can change its address (RFC 9000 9).
func goesOn(c *RPCConn) bool {
	return TransportOf(c) == "quic" && c.SC.Initiator && pingWithin(c, GoesOnTimeout)
}

// keepRenew: a kept peer after a network change, a new setup at once, without the 1 s after
// a loss; with an open connection next to it, unless that one goes on. A failure there is no waiting
// time: the open one stays.
func keepRenew(m *manager, k *kept) {
	p := m.pool
	key := string(k.peer)
	m.kmu.Lock()
	if k.retry != nil {
		k.retry.Stop()
		k.retry = nil
	}
	if k.hold != nil && Closed(k.hold.Conn) { // from an address that is gone (NW2): not after 1 s
		keepEnded(m, k, k.hold.Conn)
		k.hold.End()
		k.hold = nil
	}
	k.lost, k.refused = false, false
	connecting := k.connecting
	p.mu.Lock()
	_, dialing := p.dialing[key]
	best := preferred(p, p.conns[key])
	if p.closed || dialing || connecting || m.keep[k.peer] != k {
		p.mu.Unlock()
		m.kmu.Unlock()
		return
	}
	if best == nil {
		p.mu.Unlock()
		m.kmu.Unlock()
		keepTick(m, k)
		return
	}
	// a dial like any other: others wait for it instead of dialing themselves
	d := &poolDial{done: make(chan struct{}), waive: make(chan struct{})}
	p.dialing[key] = d
	p.mu.Unlock()
	m.kmu.Unlock()
	go func() {
		var err error
		if !goesOn(best) {
			ctx, cancel := context.WithTimeout(context.Background(), ConnectTimeout)
			_, err = m.dial(ctx, k.peer, k.hints, dialHow{search: m.search, slot: true, waive: d.waive})
			cancel()
		}
		p.mu.Lock()
		if p.dialing[key] == d {
			delete(p.dialing, key)
		}
		p.mu.Unlock()
		d.err = err
		close(d.done)
		// the open one may have ended meanwhile: the kept peer looks again
		report(m, k.peer)
	}()
}
