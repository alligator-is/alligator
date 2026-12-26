package alligator

// What a node does in the DHT by itself (SPEC 2.4, PLANUNG DH13, DH17, DH19): finds its first
// contacts, publishes its entries and looks after them, asks quiet buckets, keeps dht.cache. One loop
// does one thing after the other every DHTTick, or at once when it is woken. Same behaviour as
// js/src/dht-run.ts and rust/src/dht_run.rs.

import (
	"bytes"
	"context"
	"maps"
	"math/rand/v2"
	"net"
	"slices"
	"sync"
	"time"
)

const (
	// DHTTick is how often the loop looks whether something is due.
	DHTTick = 5 * time.Second
	// DHTRefresh: a bucket without a search for this long gets a request.
	DHTRefresh = time.Hour
	// DHTCacheEvery is how often dht.cache is written.
	DHTCacheEvery = 10 * time.Minute
	// DHTStartContacts: start contacts asked at the same time; as many answers are enough.
	DHTStartContacts = 8
	// DHTFew: with fewer contacts than DHTStartContacts a node looks for its own ID again, first
	// after this.
	DHTFew = 5 * time.Second
	// DHTGrown: with twice as many contacts as last time an entry goes out again, at the earliest
	// after this.
	DHTGrown = time.Minute
)

// DHTFewWait is the waiting time after this many further searches: 5, 10, 20 … s, at most as long as
// for a quiet bucket.
func DHTFewWait(searches int) time.Duration {
	return min(DHTFew<<min(searches, 20), DHTRefresh)
}

// States of the DHT of a node: DHTStarting: no attempt is over yet; DHTReady: has contacts;
// DHTAlone: nobody has answered.
const (
	DHTStarting = "starting"
	DHTReady    = "ready"
	DHTAlone    = "alone"
)

// DHTRunOptions is what StartDHTRun needs besides the service.
type DHTRunOptions struct {
	// Addrs are the addresses to publish, asked at every tick; empty: nothing goes out.
	Addrs func() [][]byte
	// Bootstrap is "bootstrap" from node.json, multiaddr text.
	Bootstrap []string
	// Cache is the path of dht.cache; without it the contacts are lost at the end.
	Cache string
	// Contacts are start contacts instead of those of dht.cache: the servers of the same network
	// under another key (2.6); nil = none.
	Contacts []DHTCached
	// Tick is for tests; 0 = DHTTick.
	Tick time.Duration
	// Random numbers in [0, 1); nil = math/rand.
	Random func() float64
}

// DHTRun is the DHT of a running node; CloseDHTRun ends it.
type DHTRun struct {
	Service *DHTService
	Options DHTRunOptions

	cancel context.CancelFunc
	wake   chan struct{}
	done   chan struct{}

	mu        sync.Mutex // for everything below; never taken while Service.mu is held
	state     string
	schedule  DHTSchedule
	published int                   // servers that took the last entry
	seq       uint64                // of the last own entry
	addrs     [][]byte              // in the last own entry
	known     int                   // contacts in the table when a server last took an entry; 0 = none yet
	sent      uint64                // when that was
	cached    []DHTCached           // contacts from dht.cache
	fails     int                   // attempts in a row without a contact
	retry     int64                 // when the next one is due (clock)
	few       int                   // searches for the own ID since the state is ready, because there are few contacts
	more      int64                 // when the next one is due (clock)
	asked     int64                 // when the start contacts were last asked (clock)
	placed    map[uint32]*dhtPlaced // the own entries per day as they went out
	look      int64                 // when one of those servers is asked for today's next (clock)
	losses    int                   // how often in a row it was gone
	server    bool                  // the role at the last tick
	saved     int64                 // when dht.cache was written last (clock)
}

// StartDHTRun starts the loop for a running service.
func StartDHTRun(s *DHTService, o DHTRunOptions) *DHTRun {
	ctx, cancel := context.WithCancel(context.Background())
	r := &DHTRun{Service: s, Options: o, cancel: cancel, wake: make(chan struct{}, 1), done: make(chan struct{}),
		state: DHTStarting, schedule: DHTSchedule{}, retry: dhtClock(s), saved: dhtClock(s), asked: dhtClock(s) - DHTRefresh.Milliseconds(), placed: map[uint32]*dhtPlaced{}}
	if o.Contacts != nil {
		r.cached = o.Contacts
	} else if o.Cache != "" {
		r.cached = LoadDHTCache(o.Cache, dhtNowMs(s))
	}
	tick := o.Tick
	if tick == 0 {
		tick = DHTTick
	}
	go func() {
		defer close(r.done)
		t := time.NewTicker(tick)
		defer t.Stop()
		for {
			for dhtTick(ctx, r) && ctx.Err() == nil {
			}
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			case <-r.wake:
			}
		}
	}()
	return r
}

// CloseDHTRun ends the loop, writes dht.cache and closes the service. Calling it more than once
// does nothing.
func CloseDHTRun(r *DHTRun) {
	r.cancel()
	<-r.done
	r.mu.Lock()
	dhtSave(r)
	r.mu.Unlock()
	CloseDHT(r.Service)
}

// DHTWake looks now whether something is due, not only at the next tick.
func DHTWake(r *DHTRun) {
	select {
	case r.wake <- struct{}{}:
	default: // it is awake already
	}
}

// DHTRunStatus is the state for admin.status (DH19).
type DHTRunStatus struct {
	DHTStatus
	State     string // DHTStarting, DHTReady or DHTAlone
	Published int    // servers that took the last entry
}

// DHTRunStatusOf returns the state for admin.status.
func DHTRunStatusOf(r *DHTRun) DHTRunStatus {
	s := DHTStatusOf(r.Service)
	r.mu.Lock()
	defer r.mu.Unlock()
	return DHTRunStatus{DHTStatus: s, State: r.state, Published: r.published}
}

// DHTForgetPeer forgets the contact with this peer ID, in the table, in dht.cache and as server with
// the own entry, and its checks (13.4). True if there was any of it.
func DHTForgetPeer(r *DHTRun, peer PeerID) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := len(r.cached)
	r.cached = slices.DeleteFunc(r.cached, func(c DHTCached) bool { return c.PeerID == peer })
	took := false
	for day, p := range r.placed {
		others := dhtWithout(p, peer)
		took = took || others == nil || len(others.takers) < len(p.takers)
		if r.placed[day] = others; others == nil {
			delete(r.placed, day)
		}
	}
	known := DHTForget(r.Service, peer) || len(r.cached) < n || took
	dhtSave(r)
	return known
}

// DHTKnownPeer returns the contact with this peer ID in the table or in dht.cache (13.4),
// replacements included, or that of a server with the own entry.
func DHTKnownPeer(r *DHTRun, peer PeerID) (DHTCached, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	all := append(dhtStartContacts(r), dhtInTable(r, true)...)
	for _, p := range r.placed {
		for _, n := range p.takers {
			all = append(all, DHTCached{PeerID: n.PeerID, IP: n.IP, Port: n.Port, Seen: p.seq})
		}
	}
	for _, c := range all {
		if c.PeerID == peer {
			return c, true
		}
	}
	return DHTCached{}, false
}

// DHTMeet: a connected peer has named itself as server (node.dht.info): it is asked at once.
func DHTMeet(ctx context.Context, r *DHTRun, to DHTAddress) {
	dhtReach(ctx, r.Service, to)
	r.mu.Lock()
	ready := r.state == DHTReady
	r.mu.Unlock()
	if !ready {
		DHTWake(r)
	}
}

// dhtTick does what is due; true: look again at once.
func dhtTick(ctx context.Context, r *DHTRun) bool {
	s := r.Service
	server := dhtIsServer(s)
	dhtPrune(s)
	r.mu.Lock()
	turned := server && !r.server // others learn of a new server by its requests
	r.server = server
	ready := r.state == DHTReady
	r.mu.Unlock()
	if ready {
		dhtLookAfter(ctx, r)
		dhtNobodyAnswers(ctx, r)
	}
	r.mu.Lock()
	contacts := dhtCount(s)
	if contacts == 0 && r.state == DHTReady {
		r.state, r.retry = DHTAlone, dhtClock(s)
	}
	start := contacts == 0 && dhtClock(s) >= r.retry
	r.mu.Unlock()
	if start {
		dhtAskStart(ctx, r)
		r.mu.Lock()
		r.fails++
		r.retry = dhtClock(s) + DHTStartRetry(r.fails).Milliseconds()
		r.mu.Unlock()
		contacts = dhtCount(s)
	}
	r.mu.Lock()
	if contacts == 0 {
		r.state = DHTAlone
	}
	fresh := contacts > 0 && r.state != DHTReady
	// the start contact may have been alone at the first search
	few := !fresh && contacts > 0 && contacts < DHTStartContacts && dhtClock(s) >= r.more
	if few {
		r.few++
		r.more = dhtClock(s) + DHTFewWait(r.few).Milliseconds()
	}
	// after a disturbance two parts of a network would stay apart: each names only its own
	ask := few || !fresh && contacts > 0 && dhtClock(s)-r.asked >= DHTRefresh.Milliseconds()
	r.mu.Unlock()
	news := false
	if ask {
		_, news = dhtAskStart(ctx, r)
	}
	if fresh || few || news || contacts > 0 && turned {
		DHTFind(ctx, s, s.table.Self, nil)
	}
	if fresh {
		s.mu.Lock()
		clear(s.searched) // now every bucket with a contact
		s.mu.Unlock()
		r.mu.Lock()
		r.state, r.fails, r.retry = DHTReady, 0, dhtClock(s)
		r.few, r.more = 0, dhtClock(s)+DHTFewWait(0).Milliseconds()
		DHTScheduleChanged(r.schedule, dhtNowMs(s), dhtDice(r))
		r.mu.Unlock()
	}
	dhtPublish(ctx, r)
	again := dhtRefresh(ctx, r)
	dhtPingLater(s)
	dhtRenew(s)
	r.mu.Lock()
	if dhtDropEnded(r) || dhtClock(s)-r.saved >= DHTCacheEvery.Milliseconds() {
		dhtSave(r)
	}
	r.mu.Unlock()
	return again
}

func dhtCount(s *DHTService) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return dhtContactCount(s.table)
}

func dhtDice(r *DHTRun) float64 {
	if r.Options.Random != nil {
		return r.Options.Random()
	}
	return rand.Float64()
}

// dhtResolve returns the IPs of a start contact; a name may have several (one per server).
func dhtResolve(ctx context.Context, b DHTBootstrap) []net.IP {
	if ip := net.ParseIP(b.Host); ip != nil {
		return []net.IP{ip}
	}
	network := map[string]string{"udp4": "ip4", "udp6": "ip6"}[b.Network]
	if network == "" {
		network = "ip"
	}
	ips, _ := net.DefaultResolver.LookupIP(ctx, network, b.Host)
	return ips
}

// dhtLookAfter looks after today's entry if it is time or there is a sign; it goes out again if it is
// gone.
func dhtLookAfter(ctx context.Context, r *DHTRun) {
	s := r.Service
	r.mu.Lock()
	today := DHTDay(dhtNowMs(s))
	maps.DeleteFunc(r.placed, func(day uint32, _ *dhtPlaced) bool { return day < today || day > today+1 })
	p := r.placed[today]
	look := p != nil && r.schedule[today].Fails == 0 // after a failure publishing has its own waiting time
	if look && dhtSign(s, p) {
		r.look = min(r.look, dhtSignAt(p, r.losses, dhtClock(s), dhtDice(r)))
	}
	look = look && dhtClock(s) >= r.look
	r.mu.Unlock()
	if !look {
		return
	}
	kept := dhtStillKept(ctx, s, p, dhtDice(r))
	r.mu.Lock()
	defer r.mu.Unlock()
	r.losses++
	if kept {
		r.losses = 0
	} else {
		DHTScheduleChanged(r.schedule, dhtNowMs(s), dhtDice(r))
	}
	r.look = dhtClock(s) + DHTLookWait(r.losses, dhtDice(r)).Milliseconds()
}

// dhtNobodyAnswers: many contacts in a row have not answered, and nobody else has. If start contacts at
// other addresses do, it is not the own network: the contacts are gone, and the node begins anew with
// those.
func dhtNobodyAnswers(ctx context.Context, r *DHTRun) {
	s := r.Service
	contacts := dhtCount(s)
	s.mu.Lock()
	silent := len(s.silent)
	s.mu.Unlock()
	r.mu.Lock()
	if silent == 0 {
		r.fails, r.retry = 0, dhtClock(s)
	}
	due := contacts > 0 && silent >= min(DHTStartContacts, contacts) && dhtClock(s) >= r.retry
	if due {
		dhtSave(r) // they stay start contacts
	}
	r.mu.Unlock()
	if !due {
		return
	}
	places, _ := dhtAskStart(ctx, r)
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(places) == 0 {
		r.fails++
		r.retry = dhtClock(s) + DHTStartRetry(r.fails).Milliseconds()
		return
	}
	s.mu.Lock()
	// only those that were asked: the others may still be there
	dhtDropContacts(s.table, func(n DHTNode) bool {
		_, silent := s.silent[string(n.ID)]
		return places[dhtAddressKey(n.IP, n.Port)] || !silent
	})
	s.mu.Unlock()
	r.state = DHTAlone // from here on as after the start
}

// dhtAskStart asks the start contacts that are not in the table, first those of dht.cache, until
// enough have answered. Returns the addresses that have, and whether the table has grown.
func dhtAskStart(ctx context.Context, r *DHTRun) (map[string]bool, bool) {
	place := func(ip net.IP, port uint16) string { return dhtAddressKey(dhtCanonicalIP(ip), port) }
	known := map[string]bool{}
	for _, c := range dhtInTable(r, false) {
		known[place(c.IP, c.Port)] = true
	}
	var list []DHTAddress
	r.mu.Lock()
	r.asked = dhtClock(r.Service)
	for _, c := range r.cached {
		list = append(list, DHTAddress{IP: c.IP, Port: c.Port, PeerID: c.PeerID})
	}
	r.mu.Unlock()
	for _, text := range r.Options.Bootstrap {
		m, err := ParseMultiaddr(text)
		if err != nil {
			continue
		}
		b, err := DHTBootstrapTarget(m)
		if err != nil {
			continue
		}
		for _, ip := range dhtResolve(ctx, b) {
			list = append(list, DHTAddress{IP: ip, Port: b.Port, PeerID: b.PeerID})
		}
	}
	list = slices.DeleteFunc(list, func(c DHTAddress) bool { return known[place(c.IP, c.Port)] })
	var mu sync.Mutex
	places := map[string]bool{}
	next := func() (DHTAddress, bool) {
		mu.Lock()
		defer mu.Unlock()
		if len(list) == 0 || len(places) >= DHTStartContacts || ctx.Err() != nil {
			return DHTAddress{}, false
		}
		to := list[0]
		list = list[1:]
		return to, true
	}
	var workers sync.WaitGroup
	for range DHTStartContacts {
		workers.Go(func() {
			for to, ok := next(); ok; to, ok = next() {
				peer, ok := dhtReach(ctx, r.Service, to)
				if ok && peer != r.Service.Options.Identity.PeerID { // a name may lead to the node itself
					mu.Lock()
					places[place(to.IP, to.Port)] = true
					mu.Unlock()
				}
			}
		})
	}
	workers.Wait()
	return places, dhtCount(r.Service) > len(known)
}

// dhtPublish publishes the entry of one day if it is due.
func dhtPublish(ctx context.Context, r *DHTRun) {
	s := r.Service
	addrs, contacts := r.Options.Addrs(), dhtCount(s)
	r.mu.Lock()
	now := dhtNowMs(s)
	since := now - r.sent
	if r.sent > now {
		since = r.sent - now
	}
	// in a network that starts all at once the first entry went to few servers, not to the nearest
	grown := r.known > 0 && contacts >= 2*r.known && since >= uint64(DHTGrown.Milliseconds())
	if grown || !slices.EqualFunc(addrs, r.addrs, bytes.Equal) {
		if grown {
			r.known = contacts
		}
		r.addrs = addrs
		DHTScheduleChanged(r.schedule, now, dhtDice(r))
	}
	if len(addrs) == 0 {
		r.published = 0
		r.mu.Unlock()
		return
	}
	day, due := DHTScheduleDue(r.schedule, now, dhtDice(r))
	if due {
		r.seq = max(now, r.seq+1)
	}
	seq := r.seq
	r.mu.Unlock()
	if !due {
		return
	}
	var takers []DHTNode
	target := []byte(nil)
	entry, err := CreateDHTEntry(s.Options.Identity, s.Options.KNet, addrs, OwnRecordTTL, seq, day, dhtRandom(12))
	if err == nil {
		// a server keeps its own entry like one of another; it does not ask itself
		if dhtIsServer(s) {
			s.mu.Lock()
			dhtKeep(s, entry, net.IP{127, 0, 0, 1})
			s.mu.Unlock()
		}
		target = DHTTarget(entry.BlindKey)
		var mu sync.Mutex
		var stores sync.WaitGroup
		for _, n := range DHTFind(ctx, s, target, nil) {
			stores.Go(func() {
				a, err := DHTAsk(ctx, s, DHTAddress{IP: n.IP, Port: n.Port, PeerID: n.PeerID}, DHTQuery{Kind: DHTStoreCall, Entry: &entry})
				if err == nil && (a.Reply.Result == DHTStoreOK || a.Reply.Result == DHTStoreKnown) {
					mu.Lock()
					takers = append(takers, n)
					mu.Unlock()
				}
			})
		}
		stores.Wait()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.published = len(takers)
	if len(takers) > 0 {
		r.known, r.sent = contacts, dhtNowMs(s)
		r.placed[day] = dhtPlace(s, day, target, seq, takers)
		if day == DHTDay(dhtNowMs(s)) {
			r.look = dhtClock(s) + DHTLookWait(r.losses, dhtDice(r)).Milliseconds()
		}
	}
	DHTScheduleDone(r.schedule, day, dhtNowMs(s), len(takers) > 0)
}

// dhtRefresh asks one bucket that had no search for an hour: a random target in it, at its first
// contact. True: there may be more of them. In a new node all are due at once: one after the
// other, without waiting for the next tick.
func dhtRefresh(ctx context.Context, r *DHTRun) bool {
	s := r.Service
	s.mu.Lock()
	now := dhtClock(s)
	i := slices.IndexFunc(s.table.Buckets, func(b DHTBucket) bool { return len(b.Contacts) > 0 && dhtQuiet(s, b, now) })
	if i < 0 {
		s.mu.Unlock()
		return false
	}
	s.searched[i] = now
	n := s.table.Buckets[i].Contacts[0].Node
	s.mu.Unlock()
	target := DHTBucketTarget(s.table.Self, i, dhtRandom(len(s.table.Self)))
	DHTAsk(ctx, s, DHTAddress{IP: n.IP, Port: n.Port, PeerID: n.PeerID}, DHTQuery{Kind: DHTFindNode, Target: target})
	return true
}

// dhtQuiet: had this bucket no search for DHTRefresh? The caller holds Service.mu.
func dhtQuiet(s *DHTService, b DHTBucket, now int64) bool {
	at, known := s.searched[DHTCommonBits(s.table.Self, b.Contacts[0].Node.ID)]
	return !known || now-at >= DHTRefresh.Milliseconds()
}

// DHTContacts are the contacts in the table and those of dht.cache, as they stand in the file.
func DHTContacts(r *DHTRun) []DHTCached {
	r.mu.Lock()
	defer r.mu.Unlock()
	return dhtStartContacts(r)
}

// dhtStartContacts is DHTContacts; the caller holds r.mu.
func dhtStartContacts(r *DHTRun) []DHTCached {
	return DHTCacheMerge(dhtInTable(r, false), r.cached, dhtNowMs(r.Service))
}

// dhtInTable returns the contacts of the table; spare: the replacements too.
func dhtInTable(r *DHTRun, spare bool) []DHTCached {
	s := r.Service
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []DHTCached
	add := func(list []DHTTableContact) {
		for _, c := range list {
			out = append(out, DHTCached{PeerID: c.Node.PeerID, IP: c.Node.IP, Port: c.Node.Port, Seen: c.LastSeen})
		}
	}
	for _, b := range s.table.Buckets {
		add(b.Contacts)
		if spare {
			add(b.Replacements)
		}
	}
	return out
}

// dhtDropEnded: with "verify" whoever has no right any more is no start contact either. True:
// dht.cache had one of them. The caller holds r.mu.
func dhtDropEnded(r *DHTRun) bool {
	s := r.Service
	if s.verify == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	n := len(r.cached)
	r.cached = slices.DeleteFunc(r.cached, func(c DHTCached) bool { return s.verify.ended[c.PeerID] })
	clear(s.verify.ended)
	return len(r.cached) < n
}

// dhtSave writes dht.cache. If it is not writable, the start contacts of node.json remain. The
// caller holds r.mu.
func dhtSave(r *DHTRun) {
	r.saved = dhtClock(r.Service)
	dhtDropEnded(r)
	r.cached = dhtStartContacts(r)
	if r.Options.Cache != "" {
		SaveDHTCache(r.Options.Cache, r.cached)
	}
}
