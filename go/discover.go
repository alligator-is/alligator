package alligator

// Finding and dialing the addresses of a peer for the connection manager (SPEC 2, 12.1,
// PLANUNG VM3–VM5, VM15, VM22; step 4f.3).
//
// Sources start at once and do not wait for each other: hints of the application, the
// address book, mDNS (only with "mdns": {"ask": true}, quiet for 10 min after a search
// without answer), pkarr (relays in pkarr, 5 s), $lookup at up to 3 connected peers (relays
// first, then the oldest connections; 5 s). Each source is a function (ctx, peer) →
// addresses; what it returns joins the running race at once.
//
// The race ("race with supply"): addresses not yet started wait in classes, (0) hints of the
// application in their order, (1) LAN (also loopback and local paths), (2) other direct
// ones, (3) over a relay with an open connection to it, (4) over other relays. Within a class
// IPv6 first, then IPv4 and IPv6 in turn (RFC 8305); on the same IP address QUIC before TCP, unless it
// did not get through lately (PLANUNG QU4k). Attempt i starts 250 ms after attempt
// i−1, or at once when none is running; an attempt over a relay starts at the earliest 500 ms
// after the first direct one. The first complete handshake wins.
//
// Same in TS (discover.ts) and Rust (discover.rs).

import (
	"context"
	"slices"
	"sync"
	"time"
)

// AddrSource is a source of addresses (VM4). more passes some on at once, before the source is
// through.
type AddrSource func(ctx context.Context, peer PeerID, more func([][]byte)) [][]byte

// Classes of the race (VM5); a smaller one starts first.
const (
	DialClassHint = 0
	// DialClassLAN: a direct address that is not public (LAN, loopback and the like).
	DialClassLAN = 1
	// DialClassDirect: a public direct address.
	DialClassDirect = 2
	// DialClassOpenRelay: a relay address whose relay is already connected.
	DialClassOpenRelay = 3
	// DialClassRelay: a relay address whose relay must be dialed first.
	DialClassRelay = 4
)

const (
	// RelayAfterDirect: an attempt over a relay starts at the earliest this long after the
	// first direct one (VM5).
	RelayAfterDirect = 500 * time.Millisecond
	// RelayAfterMDNS: while the node asks by mDNS and has no direct address yet, the first attempt
	// over a relay waits this long: the answer from the LAN usually comes sooner (PLANUNG 4f.8,
	// finding 11).
	RelayAfterMDNS = 100 * time.Millisecond
	// SourceTimeout is the deadline of pkarr and $lookup per question (VM4).
	SourceTimeout = 5 * time.Second
	// DHTSourceTimeout is the deadline of the search in the own DHT (DH15).
	DHTSourceTimeout = 10 * time.Second
	// MainlineSourceTimeout is the deadline of the search in the Mainline DHT (DH24).
	MainlineSourceTimeout = 15 * time.Second
	// MDNSQuiet: after an mDNS search without answer, no further one for the same peer this
	// long (VM22).
	MDNSQuiet = 10 * time.Minute
	// LookupPeers: $lookup at most at this many connected peers (VM4).
	LookupPeers = 3
)

// DialClass is the class of an address (VM5); openRelay tells whether a connection to the
// relay is open.
func DialClass(a []byte, hint bool, openRelay func(PeerID) bool) int {
	if _, relay, ok := RelayBase(a); ok {
		if openRelay != nil && openRelay(relay) {
			return DialClassOpenRelay
		}
		return DialClassRelay
	}
	if hint {
		return DialClassHint
	}
	if AddrScope(a) == ScopePublic {
		return DialClassDirect
	}
	return DialClassLAN
}

// AddrIsIP6: is the address an IPv6 one (ip6 or dns6 first)?
func AddrIsIP6(a []byte) bool {
	cs, err := MultiaddrComponents(a)
	return err == nil && len(cs) > 0 && (cs[0].Code == MaIP6 || cs[0].Code == MaDNS6)
}

type queueClass struct {
	v6, v4 [][]byte
	next4  bool // false: IPv6 is next
}

// DialQueue holds the addresses not yet started, by class (VM5).
type DialQueue struct {
	classes   [5]queueClass
	seen      map[string]bool
	openRelay func(PeerID) bool
	quic      *QUICDialing // for the order against TCP (placeAddr); may be nil
}

// NewDialQueue creates an empty queue; openRelay may be nil.
func NewDialQueue(openRelay func(PeerID) bool) *DialQueue {
	return &DialQueue{seen: map[string]bool{}, openRelay: openRelay}
}

// QueueAdd adds addresses (hints in their order); duplicates fall away. Returns how many
// were new.
func QueueAdd(q *DialQueue, addrs [][]byte, hint bool) int {
	n := 0
	for _, a := range addrs {
		k := string(a)
		if q.seen[k] {
			continue
		}
		q.seen[k] = true
		cls := DialClass(a, hint, q.openRelay)
		c := &q.classes[cls]
		// hints keep their order: one list
		if cls != DialClassHint && AddrIsIP6(a) {
			c.v6 = placeAddr(c.v6, a, q.quic)
		} else {
			c.v4 = placeAddr(c.v4, a, q.quic)
		}
		n++
	}
	return n
}

func queuePick(q *DialQueue, take bool) []byte {
	for i := range q.classes {
		c := &q.classes[i]
		if len(c.v6) == 0 && len(c.v4) == 0 {
			continue
		}
		six := len(c.v6) > 0 && (!c.next4 || len(c.v4) == 0)
		list := &c.v4
		if six {
			list = &c.v6
		}
		a := (*list)[0]
		if take {
			*list = (*list)[1:]
			c.next4 = six
		}
		return a
	}
	return nil
}

// QueuePeek returns the address that starts next, without taking it; nil if none.
func QueuePeek(q *DialQueue) []byte { return queuePick(q, false) }

// QueueTake takes the address that starts next; nil if none.
func QueueTake(q *DialQueue) []byte { return queuePick(q, true) }

// FindOptions are the settings of RaceFound.
type FindOptions struct {
	// Hints of the application, not filtered.
	Hints [][]byte
	// Sources further sources, their addresses already filtered.
	Sources []AddrSource
	// Attempt is one attempt: dialing an address up to the complete handshake.
	Attempt func(ctx context.Context, addr []byte) (*SecureConn, error)
	// OpenRelay tells whether a connection to a relay is open; nil = none.
	OpenRelay func(PeerID) bool
	// Delay between two attempts; 0 = HappyEyeballsDelay.
	Delay time.Duration
	// RelayDelay after the first direct attempt; 0 = RelayAfterDirect.
	RelayDelay time.Duration
	// RelayHold: without a direct attempt, one over a relay starts at the earliest this long after
	// the race.
	RelayHold time.Duration
	// OnStart reports each started address (tests).
	OnStart func(addr []byte)
	// Late takes a direct attempt that succeeds after a relay path has won (PLANUNG VM6a).
	// With it, the direct attempts already started run on up to their handshake deadline
	// instead of being cancelled; without it a late winner is closed (SPEC 2).
	Late func(sc *SecureConn)
	// More gives further hints while the race runs, e.g. from another caller; nil = none.
	More <-chan [][]byte
	// QUIC and Proxy as in DialOptions: they decide which addresses can be dialed, and the order of
	// QUIC and TCP.
	QUIC  *QUICDialing
	Proxy any
}

// RaceFound collects addresses from all sources and dials them in the race with supply
// (VM3–VM5). It fails with ErrNoAddress when nothing was found, otherwise with the last
// error, once all sources have answered and no attempt runs; ctx cancels. After a relay
// winner with o.Late, the direct attempts already started keep only ctx's deadline
// (ConnectTimeout without one): cancelling ctx after RaceFound returned does not end them.
func RaceFound(ctx context.Context, peer PeerID, o FindOptions) (*SecureConn, error) {
	delay := o.Delay
	if delay == 0 {
		delay = HappyEyeballsDelay
	}
	relayDelay := o.RelayDelay
	if relayDelay == 0 {
		relayDelay = RelayAfterDirect
	}
	// direct attempts may outlive a relay winner (VM6a): their own context, cancelled with
	// ctx while the race runs
	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(ConnectTimeout)
	}
	directCtx, directCancel := context.WithDeadline(context.WithoutCancel(ctx), deadline)
	stopDirect := context.AfterFunc(ctx, directCancel)
	keepDirect := false
	defer func() {
		stopDirect()
		if !keepDirect {
			directCancel()
		}
	}()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel() // cancels running relay attempts and sources
	q := NewDialQueue(o.OpenRelay)
	q.quic = o.QUIC
	var lastErr error
	found := false
	add := func(addrs [][]byte, hint bool) {
		// what cannot be dialed is skipped (SPEC 2): it is no attempt and holds up no relay
		fit := slices.DeleteFunc(slices.Clone(addrs), func(a []byte) bool {
			fault := dialFault(a, DialOptions{QUIC: o.QUIC, Proxy: o.Proxy})
			if fault != nil {
				found = true
				if lastErr == nil {
					lastErr = fault
				}
			}
			return fault != nil
		})
		if QueueAdd(q, fit, hint) > 0 {
			found = true
		}
	}
	add(o.Hints, true)
	pending := len(o.Sources)
	type supplied struct {
		addrs [][]byte
		last  bool // the source is through
	}
	supply := make(chan supplied)
	give := func(s supplied) {
		select {
		case supply <- s:
		case <-ctx.Done(): // the race is over
		}
	}
	for _, s := range o.Sources {
		go func() { give(supplied{s(ctx, peer, func(addrs [][]byte) { give(supplied{addrs, false}) }), true}) }()
	}
	type result struct {
		sc    *SecureConn
		err   error
		relay bool
		index int
	}
	results := make(chan result)
	running, runningDirect := 0, 0
	var started [][]byte
	// a direct one after a relay winner is handed to Late (VM6a); other late winners are
	// closed (SPEC 2)
	closeLate := func() {
		keep, started := keepDirect, started
		go func(n int) {
			defer directCancel()
			for range n {
				r := <-results
				switch {
				case r.err != nil:
				case keep && !r.relay:
					quicWon(o.QUIC, started[:r.index], started[r.index])
					o.Late(r.sc)
				default:
					r.sc.Conn.Close()
				}
			}
		}(running)
	}
	var lastStart, firstDirect, lastDirect time.Time
	held := time.Now().Add(o.RelayHold)
	for {
		var wait *time.Timer
		for wait == nil {
			a := QueuePeek(q)
			if a == nil {
				if running == 0 && pending == 0 {
					if !found {
						return nil, ErrNoAddress
					}
					return nil, lastErr
				}
				break
			}
			now := time.Now()
			_, _, relay := RelayBase(a)
			at := now
			if relay {
				if running > 0 {
					at = lastStart.Add(delay)
				}
				from := held
				if !firstDirect.IsZero() {
					from = firstDirect.Add(relayDelay)
				}
				if from.After(at) {
					at = from
				}
			} else if runningDirect > 0 { // a direct one never waits for one over a relay
				at = lastDirect.Add(delay)
			}
			if at.After(now) {
				wait = time.NewTimer(at.Sub(now))
				break
			}
			QueueTake(q)
			running++
			lastStart = now
			if !relay {
				runningDirect++
				lastDirect = now
				if firstDirect.IsZero() {
					firstDirect = now
				}
			}
			if o.OnStart != nil {
				o.OnStart(a)
			}
			index := len(started)
			started = append(started, a)
			go func() {
				actx := ctx
				if !relay {
					actx = directCtx
				}
				sc, err := o.Attempt(actx, a)
				results <- result{sc, err, relay, index}
			}()
		}
		var tick <-chan time.Time
		if wait != nil {
			tick = wait.C
		}
		select {
		case r := <-results:
			running--
			if !r.relay {
				runningDirect--
			}
			if r.err == nil {
				keepDirect = r.relay && o.Late != nil
				cancel()
				closeLate()
				quicWon(o.QUIC, started[:r.index], started[r.index])
				return r.sc, nil
			}
			lastErr = tellingError(lastErr, r.err)
		case s := <-supply:
			if s.last {
				pending--
			}
			if ctx.Err() == nil {
				add(s.addrs, false)
			}
		case hints := <-o.More:
			add(hints, true)
		case <-tick:
		case <-ctx.Done():
			closeLate()
			return nil, ctx.Err()
		}
		if wait != nil {
			wait.Stop()
		}
	}
}

// MDNSSearch is what the mDNS source of a node needs (VM22): questions only with ask; after
// a search without answer the peer stays quiet until the time in quiet.
type MDNSSearch struct {
	KNet func() []byte
	// To and Timeout only for tests (unicast instead of multicast, waiting time).
	To      string
	Timeout time.Duration

	mu    sync.Mutex
	quiet map[PeerID]time.Time
}

// PkarrSearch: pkarr relays with the network keys to look under, in their order; only with
// connect.pkarr and relays in pkarr (VM4).
type PkarrSearch struct {
	Relays []string
	KNets  func() [][]byte
	// Proxy as in node.json (3.1); nil = from the environment.
	Proxy any
}

// SourceDeps is what the sources of a node need (VM4).
type SourceDeps struct {
	Book *AddressBook
	Now  func() time.Time
	// Foreign filters addresses from foreign records (SPEC 2).
	Foreign func([][]byte) [][]byte
	// MDNS questions, only with ask (VM22); nil = none.
	MDNS *MDNSSearch
	// Mainline searches in the Mainline DHT, only with connect.pkarr and "mainline" on (PLANUNG
	// DH24), until ctx ends; found gets the addresses of each better entry at once.
	Mainline func(ctx context.Context, peer PeerID, found func(addrs [][]byte))
	// Pkarr relays; nil = none.
	Pkarr *PkarrSearch
	// Lookup connections for $lookup, in their order (relays, then the oldest); only with
	// connect.lookup.
	Lookup []*RPCConn
	// DHT searches in the own DHT, only with "dht" on (PLANUNG DH15), until ctx ends; found gets
	// each better record at once, one at a time. nil = none.
	DHT func(ctx context.Context, peer PeerID, found func(record []byte))
}

// mdnsAsks: does a question by mDNS for peer go out now? Not for a while after one without answer
// (VM22).
func mdnsAsks(m *MDNSSearch, peer PeerID, now time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return !now.Before(m.quiet[peer])
}

func withinSource(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, SourceTimeout)
}

// AddrSources are the sources after the hints (VM4): address book, mDNS, pkarr per relay,
// Mainline DHT, $lookup per peer, own DHT.
func AddrSources(d SourceDeps) []AddrSource {
	nowMs := func() uint64 { return uint64(d.Now().UnixMilli()) }
	sources := []AddrSource{func(_ context.Context, peer PeerID, _ func([][]byte)) [][]byte {
		if _, r, ok := GetAddressRecord(d.Book, peer, nowMs()); ok {
			return d.Foreign(r.Addrs)
		}
		return nil
	}}
	if m := d.MDNS; m != nil {
		sources = append(sources, func(ctx context.Context, peer PeerID, found func([][]byte)) [][]byte {
			if !mdnsAsks(m, peer, d.Now()) {
				return nil // asked without answer not long ago
			}
			r, err := FindMDNS(ctx, MDNSFindOptions{KNet: m.KNet(), Peer: peer, To: m.To, Timeout: m.Timeout, Now: d.Now, Found: found})
			if err != nil {
				return nil
			}
			m.mu.Lock()
			if len(r) > 0 {
				delete(m.quiet, peer)
			} else if ctx.Err() == nil {
				if m.quiet == nil {
					m.quiet = map[PeerID]time.Time{}
				}
				m.quiet[peer] = d.Now().Add(MDNSQuiet)
			}
			m.mu.Unlock()
			return nil // found has them already
		})
	}
	if p := d.Pkarr; p != nil {
		for _, relay := range p.Relays {
			sources = append(sources, func(ctx context.Context, peer PeerID, _ func([][]byte)) [][]byte {
				ctx, cancel := withinSource(ctx)
				defer cancel()
				addrs, err := FindPkarr(ctx, relay, peer, p.KNets(), nowMs(), p.Proxy)
				if err != nil {
					return nil
				}
				return d.Foreign(addrs)
			})
		}
	}
	if d.Mainline != nil {
		sources = append(sources, func(ctx context.Context, peer PeerID, more func([][]byte)) [][]byte {
			ctx, cancel := context.WithTimeout(ctx, MainlineSourceTimeout)
			defer cancel()
			d.Mainline(ctx, peer, func(addrs [][]byte) { more(d.Foreign(addrs)) })
			return nil
		})
	}
	lookup := d.Lookup
	if len(lookup) > LookupPeers {
		lookup = lookup[:LookupPeers]
	}
	for _, c := range lookup {
		sources = append(sources, func(ctx context.Context, peer PeerID, _ func([][]byte)) [][]byte {
			ctx, cancel := withinSource(ctx)
			defer cancel()
			recs, err := LookupPeer(ctx, c, peer)
			if err != nil {
				return nil
			}
			list := make([]any, len(recs))
			for i, x := range recs {
				list[i] = x
			}
			// also into the address book
			if r, ok := TakeLookupResult(d.Book, peer, list, nowMs()); ok {
				return d.Foreign(r.Addrs)
			}
			return nil
		})
	}
	if d.DHT != nil {
		sources = append(sources, func(ctx context.Context, peer PeerID, more func([][]byte)) [][]byte {
			ctx, cancel := context.WithTimeout(ctx, DHTSourceTimeout)
			defer cancel()
			// each better record joins the race: a server may still have the one before the peer
			// moved (PLANUNG KU10)
			d.DHT(ctx, peer, func(record []byte) {
				if r, ok := TakeLookupResult(d.Book, peer, []any{record}, nowMs()); ok { // also into the address book
					more(d.Foreign(r.Addrs))
				}
			})
			return nil
		})
	}
	return sources
}
