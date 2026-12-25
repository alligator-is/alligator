package alligator

// What a node does in the Mainline DHT by itself (SPEC 2.5, PLANUNG DH22–DH24): finds its first
// contacts, publishes its entry and keeps mainline.cache. One loop does one thing after the other
// every DHTTick, or at once when it is woken. Same behaviour as js/src/mainline-run.ts and
// rust/src/mainline_run.rs.
//
// Nobody looks whether the entry is still there, as the own DHT does: publishing begins with a
// search for the own entry anyway, the nodes keep it for two hours, and it goes out every hour.

import (
	"bytes"
	"context"
	"maps"
	"math/rand/v2"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// MainlinePublish: an entry goes out again after this; the nodes keep it for two hours.
	MainlinePublish = time.Hour
	// MainlineRefresh: without a search for this long there is one for a random target, so that the
	// contacts stay fresh.
	MainlineRefresh = time.Hour
	// MainlineDNS is how long the names of the start contacts may take, all together.
	MainlineDNS = 5 * time.Second
)

// MainlineRunOptions is what StartMainlineRun needs besides the client.
type MainlineRunOptions struct {
	Identity Identity
	// KNets are the network keys under which the node publishes: the one that applies, before a
	// switch also the next (2.6).
	KNets func() [][]byte
	// Addrs are the addresses to publish, asked at every tick; empty: nothing goes out.
	Addrs func() [][]byte
	// Bootstrap is "bootstrap" from node.json, host:port.
	Bootstrap []string
	// Cache is the path of mainline.cache; without it the contacts are lost at the end.
	Cache string
	// Tick is for tests; 0 = DHTTick.
	Tick time.Duration
	// Random numbers in [0, 1); nil = math/rand.
	Random func() float64
}

// mainlineName is what goes out under one network key.
type mainlineName struct {
	kNet      []byte
	schedule  DHTSchedule
	published int               // nodes that took the last entry
	seqs      map[uint32]uint64 // Seq of the last own entry per day
}

func newMainlineName(kNet []byte) *mainlineName {
	return &mainlineName{kNet: kNet, schedule: DHTSchedule{}, seqs: map[uint32]uint64{}}
}

// MainlineRun is the Mainline DHT of a running node; CloseMainlineRun ends it.
type MainlineRun struct {
	Service *MainlineService
	Options MainlineRunOptions

	cancel context.CancelFunc
	wake   chan struct{}
	done   chan struct{}

	mu       sync.Mutex // for everything below; never taken while Service.mu is held
	state    string
	names    []*mainlineName // one per network key, first the one that applies
	addrs    [][]byte        // in the last own entry
	tooLarge bool            // they fit into no entry: nothing goes out until they change
	cached   []DHTCached     // contacts from mainline.cache, the ID in PeerID
	fails    int             // attempts in a row without a contact
	retry    int64           // when the next one is due (clock)
	saved    int64           // when mainline.cache was written last (clock)
}

// StartMainlineRun starts the loop for a running client.
func StartMainlineRun(s *MainlineService, o MainlineRunOptions) *MainlineRun {
	ctx, cancel := context.WithCancel(context.Background())
	r := &MainlineRun{Service: s, Options: o, cancel: cancel, wake: make(chan struct{}, 1), done: make(chan struct{}),
		state: DHTStarting, retry: mainlineClock(s), saved: mainlineClock(s)}
	if o.Cache != "" {
		r.cached = LoadMainlineCache(o.Cache, mainlineNowMs(s))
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
			mainlineTick(ctx, r)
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

// CloseMainlineRun closes the client, ends the loop and writes mainline.cache. Calling it more than
// once does nothing.
func CloseMainlineRun(r *MainlineRun) {
	r.cancel()
	CloseMainline(r.Service)
	<-r.done
	r.mu.Lock()
	defer r.mu.Unlock()
	mainlineSave(r)
}

// MainlineWake looks now whether something is due, not only at the next tick.
func MainlineWake(r *MainlineRun) {
	select {
	case r.wake <- struct{}{}:
	default: // it is awake already
	}
}

// MainlineRunStatus is the state for admin.status (DH24).
type MainlineRunStatus struct {
	State     string // DHTStarting, DHTReady or DHTAlone
	Contacts  int
	Published int // nodes that took the last own entry
	// TooLarge: the own addresses fit into no entry, so nothing goes out.
	TooLarge bool
}

// MainlineRunStatusOf returns the state for admin.status.
func MainlineRunStatusOf(r *MainlineRun) MainlineRunStatus {
	n := MainlineContactCount(r.Service)
	r.mu.Lock()
	defer r.mu.Unlock()
	st := MainlineRunStatus{State: r.state, Contacts: n, TooLarge: r.tooLarge}
	if len(r.names) > 0 {
		st.Published = r.names[0].published
	}
	return st
}

// mainlineSilent: has the last search reached nobody?
func mainlineSilent(s *MainlineService) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.silent
}

func mainlineTick(ctx context.Context, r *MainlineRun) {
	s := r.Service
	r.mu.Lock()
	if mainlineSilent(s) {
		mainlineSave(r) // they stay start contacts
		s.mu.Lock()
		s.table, s.silent = mainlineTable(s.Loopback), false
		s.mu.Unlock()
	}
	start := false
	if MainlineContactCount(s) == 0 {
		if r.state == DHTReady {
			r.state = DHTAlone
		}
		start = mainlineClock(s) >= r.retry
	}
	r.mu.Unlock()
	if start {
		mainlineAskStart(ctx, r)
		r.mu.Lock()
		r.fails++
		r.retry = mainlineClock(s) + DHTStartRetry(r.fails).Milliseconds()
		r.mu.Unlock()
	}
	contacts := MainlineContactCount(s)
	r.mu.Lock()
	if contacts == 0 {
		r.state = DHTAlone
	}
	fresh := r.state != DHTReady
	r.mu.Unlock()
	if contacts > 0 {
		s.mu.Lock()
		quiet := s.searched < 0 || mainlineClock(s)-s.searched >= MainlineRefresh.Milliseconds()
		s.mu.Unlock()
		if fresh || quiet {
			MainlineFind(ctx, s, MainlineRandomID(), nil)
		}
		if mainlineSilent(s) { // the start contact is gone again
			return
		}
		if fresh {
			r.mu.Lock()
			r.state, r.fails, r.retry = DHTReady, 0, mainlineClock(s)
			mainlineChanged(r)
			r.mu.Unlock()
		}
		mainlinePublish(ctx, r)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if mainlineClock(s)-r.saved >= DHTCacheEvery.Milliseconds() {
		mainlineSave(r)
	}
}

func mainlineDice(r *MainlineRun) float64 {
	if r.Options.Random != nil {
		return r.Options.Random()
	}
	return rand.Float64()
}

// mainlineResolve returns the IPv4 addresses of the start contacts, in their order. All names are
// looked up at the same time; one without an answer after timeout is left out. On loopback no name
// is looked up.
func mainlineResolve(ctx context.Context, loopback bool, contacts []string, lookup func(ctx context.Context, network, host string) ([]net.IP, error), timeout time.Duration) []MainlineAddress {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	found := make([][]MainlineAddress, len(contacts))
	var all sync.WaitGroup
	for i, text := range contacts {
		at := strings.LastIndexByte(text, ':')
		port, err := strconv.ParseUint(text[at+1:], 10, 16)
		if at < 0 || err != nil {
			continue
		}
		add := func(ips ...net.IP) {
			for _, ip := range ips {
				found[i] = append(found[i], MainlineAddress{IP: dhtCanonicalIP(ip), Port: uint16(port)})
			}
		}
		if ip := net.ParseIP(text[:at]); ip != nil {
			add(ip)
		} else if !loopback {
			all.Go(func() {
				ips, _ := lookup(ctx, "ip4", text[:at])
				add(ips...)
			})
		}
	}
	all.Wait()
	return slices.Concat(found...)
}

// mainlineAskStart asks the start contacts until enough have answered: those of mainline.cache, then
// those of node.json.
func mainlineAskStart(ctx context.Context, r *MainlineRun) {
	s := r.Service
	var mu sync.Mutex
	answers := 0
	ask := func(list []MainlineAddress) {
		next := func() (MainlineAddress, bool) {
			mu.Lock()
			defer mu.Unlock()
			if len(list) == 0 || answers >= DHTStartContacts || ctx.Err() != nil {
				return MainlineAddress{}, false
			}
			to := list[0]
			list = list[1:]
			return to, true
		}
		var workers sync.WaitGroup
		for range DHTStartContacts {
			workers.Go(func() {
				for to, ok := next(); ok; to, ok = next() {
					id := to.ID
					if id == nil {
						id = MainlineRandomID()
					}
					s.mu.Lock()
					_, usable := dhtUsable(s.table, mainlineNode(id, to.IP, to.Port))
					s.mu.Unlock()
					if !usable {
						continue
					}
					if _, ok := MainlineAsk(ctx, s, to, MainlineRandomID(), MainlineQuery{Kind: MainlinePing}); ok {
						mu.Lock()
						answers++
						mu.Unlock()
					}
				}
			})
		}
		workers.Wait()
	}
	var list []MainlineAddress
	r.mu.Lock()
	for _, c := range r.cached {
		list = append(list, MainlineAddress{IP: c.IP, Port: c.Port, ID: []byte(c.PeerID)})
	}
	r.mu.Unlock()
	ask(list)
	if answers < DHTStartContacts {
		ask(mainlineResolve(ctx, s.Loopback, r.Options.Bootstrap, net.DefaultResolver.LookupIP, MainlineDNS))
	}
}

// mainlineChanged: every entry goes out again. The caller holds r.mu.
func mainlineChanged(r *MainlineRun) {
	for _, n := range r.names {
		DHTScheduleChanged(n.schedule, mainlineNowMs(r.Service), mainlineDice(r))
	}
}

// mainlinePublish publishes under each network key what is due. An entry under a key that is over ends
// by itself after two hours.
func mainlinePublish(ctx context.Context, r *MainlineRun) {
	kNets, addrs := r.Options.KNets(), r.Options.Addrs()
	r.mu.Lock()
	names := make([]*mainlineName, len(kNets))
	for i, kNet := range kNets {
		if at := slices.IndexFunc(r.names, func(n *mainlineName) bool { return bytes.Equal(n.kNet, kNet) }); at >= 0 {
			names[i] = r.names[at]
		} else {
			names[i] = newMainlineName(kNet)
		}
	}
	r.names = names
	if !slices.EqualFunc(addrs, r.addrs, bytes.Equal) {
		r.addrs = addrs
		r.tooLarge = len(addrs) > 0 && !MainlineFits(r.Options.Identity.PeerID, kNets[0], addrs)
		mainlineChanged(r)
	}
	nothing := len(addrs) == 0 || r.tooLarge
	if nothing {
		for _, n := range names {
			n.published = 0
		}
	}
	r.mu.Unlock()
	for _, n := range names {
		if nothing || ctx.Err() != nil {
			return
		}
		mainlinePublishName(ctx, r, n, addrs)
	}
}

// mainlinePublishName publishes the entry of one day if it is due: a search for its place, then put to
// the nearest nodes.
func mainlinePublishName(ctx context.Context, r *MainlineRun, name *mainlineName, addrs [][]byte) {
	s := r.Service
	id, kNet := r.Options.Identity, name.kNet
	r.mu.Lock()
	day, due := DHTScheduleDue(name.schedule, mainlineNowMs(s), mainlineDice(r))
	seen := name.seqs[day]
	r.mu.Unlock()
	mKey, err := MainlineKey(kNet, id.PeerID, day)
	if !due || err != nil {
		return
	}
	var mu sync.Mutex
	nodes, own := MainlineFind(ctx, s, MainlineTarget(mKey), func(e MainlineEntry) bool {
		if _, why := OpenMainlineEntry(e, mKey, id.PeerID, kNet, mainlineNowMs(s)); why != "" {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		seen = max(seen, e.Seq) // from before a restart
		return true
	})
	mu.Lock()
	seq := max(mainlineNowMs(s)*1000, seen+1)
	mu.Unlock()
	taken := 0
	entry, err := CreateMainlineEntry(id, kNet, addrs, seq, day, dhtRandom(12))
	if err == nil {
		var puts sync.WaitGroup
		for _, n := range nodes {
			if n.Token == nil {
				continue
			}
			puts.Go(func() {
				if _, ok := MainlineAsk(ctx, s, mainlineAddressOf(n.Node), own, MainlineQuery{Kind: MainlinePut, Token: n.Token, Entry: &entry}); ok {
					mu.Lock()
					taken++
					mu.Unlock()
				}
			})
		}
		puts.Wait()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	maps.DeleteFunc(name.seqs, func(d uint32, _ uint64) bool { return d+1 < day })
	name.seqs[day] = seq
	name.published = taken
	now := mainlineNowMs(s)
	DHTScheduleDone(name.schedule, day, now, taken > 0)
	if p, ok := name.schedule[day]; ok && taken > 0 {
		p.Due = now + uint64(MainlinePublish.Milliseconds())
		name.schedule[day] = p
	}
}

// mainlineSave writes mainline.cache. If it is not writable, the start contacts of node.json remain.
// The caller holds r.mu.
func mainlineSave(r *MainlineRun) {
	s := r.Service
	r.saved = mainlineClock(s)
	var contacts []DHTCached
	s.mu.Lock()
	for _, b := range s.table.Buckets {
		for _, c := range b.Contacts {
			contacts = append(contacts, DHTCached{PeerID: PeerID(c.Node.ID), IP: c.Node.IP, Port: c.Node.Port, Seen: c.LastSeen})
		}
	}
	s.mu.Unlock()
	r.cached = DHTCacheMerge(contacts, r.cached, mainlineNowMs(s))
	if r.Options.Cache != "" {
		SaveDHTCache(r.Options.Cache, r.cached)
	}
}
