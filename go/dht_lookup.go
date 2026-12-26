package alligator

// Searches of a node in the DHT (SPEC 2.4, PLANUNG DH7, DH15, DH16): asks one server after the
// other for nearer ones, in the order of dht_search.go, and opens the entry of a peer. Same
// behaviour as js/src/dht-lookup.ts and rust/src/dht_lookup.rs.

import (
	"context"
	"errors"
	"sync"
	"time"
)

const (
	// DHTSearches: own searches at the same time; more wait.
	DHTSearches = 8
	// DHTSearchTime is the deadline of one search, without the time it waited.
	DHTSearchTime = 10 * time.Second
	// DHTSlow: a server that has not answered after this long gives its place in the search to the
	// next one.
	DHTSlow = 500 * time.Millisecond
)

var errDHTNotVerified = errors.New("alligator: DHT: the server is not verified")

// DHTFind is one search: the nearest servers to target that have answered, up to 8 per path,
// nearest first.
// With take it asks for the entry of the target: take gets every one found. Whether it can be
// opened is not the server's affair, which sees only the signature. The search goes on to its end,
// because a nearer server may have a later entry; ctx ends it early.
func DHTFind(ctx context.Context, s *DHTService, target []byte, take func(DHTEntry)) []DHTNode {
	select {
	case s.searches <- struct{}{}:
		defer func() { <-s.searches }()
	case <-ctx.Done():
		return nil
	case <-s.stop:
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, DHTSearchTime)
	defer cancel()
	dhtPrune(s)
	s.mu.Lock()
	if i := DHTCommonBits(s.table.Self, target); i < len(s.table.Buckets) {
		s.searched[i] = dhtClock(s)
	}
	q := NewDHTSearch(target, s.table.Self, DHTNearest(s.table, target, DHTBucketSize), s.Options.Paths, s.Options.PerSubnet)
	s.mu.Unlock()
	query := DHTQuery{Kind: DHTFindNode, Target: target}
	if take != nil {
		query.Kind = DHTFindValue
	}
	// with "verify" only the answers of verified servers count
	ask := func(n DHTNode) (DHTReply, error) {
		to := DHTAddress{IP: n.IP, Port: n.Port, PeerID: n.PeerID}
		if !dhtVerifiedNow(s, n.PeerID) {
			if _, ok := dhtReach(context.Background(), s, to); !ok {
				return DHTReply{}, errDHTNotVerified
			}
		}
		a, err := dhtAskValid(context.Background(), s, to, query, func(DHTReply) bool { return dhtVerifiedNow(s, n.PeerID) })
		if err == nil && a.Reply.Entry != nil {
			take(*a.Reply.Entry)
		}
		return a.Reply, err
	}
	type result struct {
		node  DHTNode
		reply DHTReply
		err   error
	}
	// room for all: a late answer after the end of the search holds up nobody
	results := make(chan result, DHTSearchRequests)
	slow := make(chan DHTNode, DHTSearchRequests)
	for !DHTSearchDone(q) {
		for _, n := range DHTSearchNext(q) {
			if !dhtGo(s, func() {
				t := time.AfterFunc(DHTSlow, func() { slow <- n })
				defer t.Stop()
				reply, err := ask(n)
				results <- result{n, reply, err}
			}) {
				return DHTSearchFound(q)
			}
		}
		select {
		case <-ctx.Done():
			return DHTSearchFound(q)
		case n := <-slow:
			DHTSearchSlow(q, n)
		case r := <-results:
			if r.err != nil {
				DHTSearchFailed(q, r.node)
				continue
			}
			var named []DHTNode
			for _, c := range r.reply.Contacts {
				if n, ok := dhtUsable(s.table, dhtNodeOf(s, c.PeerID, c.IP, c.Port, 0)); ok {
					named = append(named, n)
				}
			}
			DHTSearchAnswered(q, r.node, named)
		}
	}
	return DHTSearchFound(q)
}

// DHTLookup looks for the address record of a peer in the DHT, only with its peer ID: under the
// key of today, in the first hour of a day (UTC) at the same time under that of yesterday.
// Returns the checked record with the highest seq, or nil. found (nil = none) gets each record at
// once that is later than those before, one at a time; whoever needs just one ends the search
// with ctx. The caller filters the addresses like foreign ones (SPEC 2).
func DHTLookup(ctx context.Context, s *DHTService, peer PeerID, found func(record []byte)) []byte {
	var mu sync.Mutex
	var best []byte
	var seq uint64
	over := false // an answer that comes after the end changes nothing
	var searches sync.WaitGroup
	for _, day := range DHTSearchDays(dhtNowMs(s)) {
		key, err := DHTBlindKey(s.Options.KNet, peer, day)
		if err != nil {
			return nil
		}
		target := DHTTarget(key)
		take := func(e DHTEntry) {
			record, why := OpenDHTEntry(e, s.Options.KNet, peer, day, dhtNowMs(s))
			if why != "" {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if !over && (best == nil || e.Seq > seq) {
				best, seq = record, e.Seq
				if found != nil && ctx.Err() == nil {
					found(record)
				}
			}
		}
		searches.Go(func() {
			if dhtIsServer(s) { // a server does not ask itself
				s.mu.Lock()
				own := dhtKept(s, target)
				s.mu.Unlock()
				if own != nil {
					take(*own)
				}
			}
			DHTFind(ctx, s, target, take)
		})
	}
	searches.Wait()
	mu.Lock()
	defer mu.Unlock()
	over = true
	return best
}
