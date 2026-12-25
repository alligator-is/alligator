package alligator

// The own DHT of a node while its network key changes (SPEC 2.4, 2.6): one DHTRun per key, all on
// the same UDP port. Before a switch the one of the new key starts with the servers of the old one
// as start contacts; shortly after it the old one ends. Same behaviour as js/src/dht-switch.ts and
// rust/src/dht_switch.rs.

import (
	"bytes"
	"slices"
	"sync"
	"time"
)

// NodeDHT is the DHT of a running node; CloseNodeDHT ends it.
type NodeDHT struct {
	// KNets are the network keys under which the node takes part now, first the one that applies.
	KNets func() [][]byte
	// Cache is the path of dht.cache: only the first run writes it.
	Cache string
	// Started is called where another key has none yet: the servers among the connected peers. nil =
	// nothing.
	Started func(r *DHTRun)

	switching sync.Mutex // one switch at a time, and none while it ends
	closed    bool       // guarded by switching
	stop      chan struct{}
	ticking   sync.WaitGroup

	mu sync.Mutex
	// runs: one per network key, first the one of the key that applies; a new list with every switch.
	runs []*DHTRun
}

// DHTRuns are the runs of now, one per network key, first the one of the key that applies.
func DHTRuns(d *NodeDHT) []*DHTRun {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.runs
}

// ActiveDHT is the run of the key that applies: for searches and for what the node says about itself.
func ActiveDHT(d *NodeDHT) *DHTRun { return DHTRuns(d)[0] }

// DHTServices are the running services, for what counts under every key; d may be nil.
func DHTServices(d *NodeDHT) []*DHTService {
	if d == nil {
		return nil
	}
	var out []*DHTService
	for _, r := range DHTRuns(d) {
		if !dhtClosed(r.Service) {
			out = append(out, r.Service)
		}
	}
	return out
}

// StartNodeDHTRuns starts the loop of a service whose key is the first of kNets, and looks for a
// switch every tick (0 = DHTTick). started: see NodeDHT; not called for the runs of the start.
func StartNodeDHTRuns(s *DHTService, o DHTRunOptions, kNets func() [][]byte, tick time.Duration, started func(*DHTRun)) *NodeDHT {
	d := &NodeDHT{KNets: kNets, Cache: o.Cache, stop: make(chan struct{}), runs: []*DHTRun{StartDHTRun(s, o)}}
	SwitchDHT(d)
	d.Started = started
	if tick == 0 {
		tick = DHTTick
	}
	d.ticking.Go(func() {
		t := time.NewTicker(tick)
		defer t.Stop()
		for {
			select {
			case <-d.stop:
				return
			case <-t.C:
				SwitchDHT(d)
			}
		}
	})
	return d
}

// SwitchDHT starts and ends runs so that there is one for each network key of now.
func SwitchDHT(d *NodeDHT) {
	d.switching.Lock()
	defer d.switching.Unlock()
	if d.closed {
		return
	}
	before := DHTRuns(d)
	active := before[0]
	var runs, fresh []*DHTRun
	for _, kNet := range d.KNets() {
		if i := slices.IndexFunc(before, func(r *DHTRun) bool { return bytes.Equal(r.Service.Options.KNet, kNet) }); i >= 0 {
			runs = append(runs, before[i])
			continue
		}
		s, err := StartDHTBeside(active.Service, kNet)
		if err != nil {
			for _, r := range fresh {
				CloseDHTRun(r)
			}
			return // somebody has closed the service itself
		}
		o := active.Options
		o.Cache, o.Contacts = "", DHTContacts(active)
		r := StartDHTRun(s, o)
		runs, fresh = append(runs, r), append(fresh, r)
	}
	d.mu.Lock()
	d.runs = runs
	d.mu.Unlock()
	for i, r := range runs {
		cache := ""
		if i == 0 {
			cache = d.Cache
		}
		dhtSetCache(r, cache)
	}
	for _, r := range before {
		if !slices.Contains(runs, r) {
			dhtSetCache(r, "") // it must not write over the one that has taken over
			CloseDHTRun(r)
		}
	}
	if d.Started != nil {
		for _, r := range fresh {
			d.Started(r)
		}
	}
}

func dhtSetCache(r *DHTRun, path string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.Options.Cache = path
}

// CloseNodeDHT ends all runs. Calling it more than once does nothing.
func CloseNodeDHT(d *NodeDHT) {
	d.switching.Lock()
	closed := d.closed
	d.closed = true
	d.switching.Unlock()
	if closed {
		return
	}
	close(d.stop)
	d.ticking.Wait()
	for _, r := range DHTRuns(d) {
		CloseDHTRun(r)
	}
}

// NodeDHTPeer is what the node keeps about a peer as a server, under whatever key (13.4): its
// contact, and its checks as in dhtVerifyKnown.
type NodeDHTPeer struct {
	Contact   DHTCached
	IsContact bool
	Until     any // until when it is verified, Unix time in ms, or nil
	Failed    []DHTNode
	IsChecked bool
}

// NodeDHTPeerOf returns what is known about a peer; of several keys the first that knows something.
func NodeDHTPeerOf(d *NodeDHT, peer PeerID) NodeDHTPeer {
	var p NodeDHTPeer
	for _, r := range DHTRuns(d) {
		if !p.IsContact {
			p.Contact, p.IsContact = DHTKnownPeer(r, peer)
		}
		if !p.IsChecked {
			p.Until, p.Failed, p.IsChecked = dhtVerifyKnown(r.Service, peer)
		}
	}
	return p
}

// NodeDHTForget forgets a peer under every key (13.4); true if there was any of it.
func NodeDHTForget(d *NodeDHT, peer PeerID) bool {
	known := false
	for _, r := range DHTRuns(d) {
		known = DHTForgetPeer(r, peer) || known
	}
	return known
}
