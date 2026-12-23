package alligator

// What a node does on a network change (PLANUNG VM14, step 4f.7): a new own record with a
// higher seq, a new check of the reachability at once (E1, its deadline back), pkarr
// published again, the relays that wait for a reservation at once, the kept peers set up anew
// next to their open connections (5.2 keeps the newer one), waiting times back (VM8) and hole
// punching again (VM7). mDNS answers read the interfaces each time; peers asked by mDNS without
// an answer are asked again at once (VM22). What is switched off stays quiet. Open connections
// stay as long as they live.
//
// Same in TS (netchange.ts) and Rust (netchange.rs).

import (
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

// netWatcher is the running watch of a node: conn takes each new connection (for lost ones),
// stop ends it.
type netWatcher struct {
	conn func(c *RPCConn)
	stop func()
}

// netWatchOptions: interfaces and tick for tests (nil, 0 = the real interfaces every
// NetTick), onChange gets the parts reached.
type netWatchOptions struct {
	interfaces func() []string
	tick       time.Duration
	onChange   func(done []string)
}

// startNetWatch reads the interfaces every NetTick and acts on a change (netwatch.go). It
// counts the direct connections over the network; lost ones without $goaway may mean a
// change.
func startNetWatch(p netParts, o netWatchOptions) netWatcher {
	var mu sync.Mutex // w, open, stopped
	w := NewNetWatch(nil)
	open := 0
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
	check := func() {
		list := read()
		mu.Lock()
		act := !stopped && NetCheck(w, list, p.now())
		mu.Unlock()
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
		if LocalConn(c) || RelayedConn(c) {
			return
		}
		mu.Lock()
		open++
		mu.Unlock()
		go func() {
			<-RPCDone(c)
			_, away := goawayReason(c) // sent or received
			mu.Lock()
			open--
			lost := !stopped && !away && NetLost(w, p.now(), open)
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
