package alligator

// What a node does on a network change (PLANUNG VM14, step 4f.7): a new own record with a
// higher seq, a new check of the reachability at once (E1, its deadline back), pkarr
// published again, the relays that wait for a reservation at once, the kept peers set up anew
// next to their open connections (5.2 keeps the newer one), waiting times back (VM8) and hole
// punching again (VM7). mDNS answers read the interfaces each time; peers asked by mDNS without
// an answer are asked again at once (VM22). What is switched off stays quiet. Open connections
// stay as long as they live; those over TCP from an address the machine no longer has end at once
// (NW2), the keepalive would take a minute.
//
// Same in TS (netchange.ts) and Rust (netchange.rs).

import (
	"net"
	"slices"
	"sync"
	"time"
)

// netParts are the parts of a node that a network change reaches; a nil one is switched off.
type netParts struct {
	mgr    *manager
	lookup *Lookup
	admin  *AdminState
	now    func() time.Time
	// recheck makes the check of the reachability due at once and runs it (reachRecheck)
	recheck func()
	// pkarr publishes the own pkarr record (only with "pkarr" in node.json)
	pkarr func() error
	// mdns: mDNS answers on (they read the interfaces with each answer)
	mdns bool
	// mdnsQuiet: the mDNS questions with the peers asked without an answer (VM22, only with
	// mdns.ask); asked again at once after a change
	mdnsQuiet *MDNSSearch
	// wakeRelays ends the waiting for reservations at relays (only with relay.use)
	wakeRelays func()
}

// nodeNetChanged acts on a network change; returns the parts it reached, in this order:
// record, reach, pkarr, mdns, relays, keep, punch.
func nodeNetChanged(p netParts) []string {
	done := []string{"record"}
	RenewOwnRecord(p.lookup, uint64(p.now().UnixMilli()))
	// public before may be private now: unknown until the new check, relays reserve meanwhile
	p.admin.mu.Lock()
	p.admin.reach = ReachUnknown
	p.admin.mu.Unlock()
	p.recheck()
	done = append(done, "reach")
	if p.pkarr != nil {
		go p.pkarr()
		done = append(done, "pkarr")
	}
	if q := p.mdnsQuiet; q != nil {
		q.mu.Lock()
		clear(q.quiet)
		q.mu.Unlock()
	}
	if p.mdns || p.mdnsQuiet != nil {
		done = append(done, "mdns")
	}
	if p.wakeRelays != nil {
		p.wakeRelays()
		done = append(done, "relays")
	}
	return append(done, managerNetChanged(p.mgr)...)
}

// connAddr is the own address of a connection over TCP, WebSocket included; nil over QUIC, which goes
// on from a new address (QU4j), and where it is not known.
func connAddr(c *RPCConn) (net.IP, string) {
	if TransportOf(c) == "quic" {
		return nil, ""
	}
	if a, ok := c.SC.Conn.LocalAddr().(*net.TCPAddr); ok {
		return a.IP, a.Zone
	}
	return nil, ""
}

// netWatcher is the running watch of a node: conn takes each new connection, a second time without
// effect, stop ends it.
type netWatcher struct {
	conn func(c *RPCConn)
	stop func()
}

// netWatchOptions: interfaces, ownAddr and tick for tests (nil, 0 = the real interfaces every
// NetTick), onChange gets the parts reached.
type netWatchOptions struct {
	interfaces func() []string
	ownAddr    func(ip net.IP, zone string) bool
	tick       time.Duration
	onChange   func(done []string)
}

// startNetWatch reads the interfaces every NetTick and acts on a change (netwatch.go). It
// keeps the direct connections over the network: lost ones without $goaway may mean a
// change, and after one it closes those from an address that is gone.
func startNetWatch(p netParts, o netWatchOptions) netWatcher {
	var mu sync.Mutex // w, open, stopped
	w := NewNetWatch(nil)
	open := map[*RPCConn]bool{}
	stopped := false
	read := func() []string {
		if o.interfaces != nil {
			return o.interfaces()
		}
		l, err := InterfaceAddrs()
		if err != nil { // not readable: no change
			mu.Lock()
			defer mu.Unlock()
			return slices.Clone(w.Last)
		}
		return l
	}
	first := read()
	mu.Lock()
	w.Last = NormAddrs(first)
	mu.Unlock()
	ownAddr := o.ownAddr
	if ownAddr == nil {
		ownAddr = OwnAddr
	}
	// closeGone ends the connections from addresses that are gone. They count neither as open nor as
	// lost ones: the change is known already.
	closeGone := func() {
		mu.Lock()
		var gone []*RPCConn
		own := map[string]bool{}
		for c := range open {
			ip, zone := connAddr(c)
			if ip == nil {
				continue
			}
			key := ip.String() + "%" + zone
			if _, asked := own[key]; !asked {
				own[key] = ownAddr(ip, zone)
			}
			if !own[key] {
				gone = append(gone, c)
				delete(open, c)
			}
		}
		mu.Unlock()
		for _, c := range gone {
			CloseRPC(c)
		}
	}
	check := func() {
		list := read()
		mu.Lock()
		settled := !stopped && NetSettled(w, list)
		act := !stopped && NetCheck(w, list, p.now())
		mu.Unlock()
		if settled || act {
			closeGone()
		}
		if !act {
			return
		}
		done := nodeNetChanged(p)
		if o.onChange != nil {
			o.onChange(done)
		}
	}
	tick := o.tick
	if tick <= 0 {
		tick = NetTick
	}
	quit := make(chan struct{})
	go func() {
		t := time.NewTicker(tick)
		defer t.Stop()
		for {
			select {
			case <-quit:
				return
			case <-t.C:
				check()
			}
		}
	}()
	conn := func(c *RPCConn) {
		if LocalConn(c) || RelayedConn(c) || Closed(c) {
			return
		}
		mu.Lock()
		known := open[c]
		open[c] = true
		mu.Unlock()
		if known {
			return
		}
		go func() {
			<-RPCDone(c)
			_, away := goawayReason(c) // sent or received
			mu.Lock()
			counted := open[c]
			delete(open, c)
			lost := counted && !stopped && !away && NetLost(w, p.now(), len(open))
			mu.Unlock()
			if lost {
				check()
			}
		}()
	}
	stop := func() {
		mu.Lock()
		defer mu.Unlock()
		if !stopped {
			stopped = true
			close(quit)
		}
	}
	return netWatcher{conn: conn, stop: stop}
}
