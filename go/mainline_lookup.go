package alligator

// Searches in the Mainline DHT (SPEC 2.5, PLANUNG DH22–DH24): the order is that of the own DHT
// (dht_search.go) with one path, other limits and IDs of 20 bytes. Same behaviour as
// js/src/mainline-lookup.ts and rust/src/mainline_lookup.rs.

import (
	"context"
	"sync"
	"time"
)

const (
	// MainlineSearches: own searches at the same time; more wait.
	MainlineSearches = 4
	// MainlineSearchTime is the deadline of one search, without the time it waited.
	MainlineSearchTime = 15 * time.Second
	// MainlineSearchRequests: requests of one search at most.
	MainlineSearchRequests = 200
)

// MainlineFoundNode is a node at the end of a search, with its token for put (nil = none).
type MainlineFoundNode struct {
	Node  DHTNode
	Token []byte
}

// MainlineFind is one search for the up to 8 nearest nodes to target, nearest first; it also returns
// the ID they have seen. With take it asks for the entry of the target: take gets every one found
// and says whether it is valid; an invalid one counts as no answer. The search goes on to its end,
// because another node may have a later entry; ctx ends it early.
func MainlineFind(ctx context.Context, s *MainlineService, target []byte, take func(MainlineEntry) bool) ([]MainlineFoundNode, []byte) {
	id := MainlineRandomID()
	select {
	case s.searches <- struct{}{}:
		defer func() { <-s.searches }()
	case <-ctx.Done():
		return nil, id
	case <-s.stop:
		return nil, id
	}
	over, cancel := context.WithTimeout(ctx, MainlineSearchTime)
	defer cancel()
	s.mu.Lock()
	s.searched = mainlineClock(s)
	table := s.table
	q := NewDHTSearch(target, table.Self, DHTNearest(table, target, DHTBucketSize), 1, DHTPerSubnet)
	s.mu.Unlock()
	q.MaxRequests = MainlineSearchRequests
	query := MainlineQuery{Kind: MainlineFindNode, Target: target}
	if take != nil {
		query.Kind = MainlineGet
	}
	type result struct {
		node DHTNode
		a    MainlineAnswer
		ok   bool
	}
	// room for all: a late answer after the end of the search holds up nobody
	results := make(chan result, MainlineSearchRequests)
	slow := make(chan DHTNode, MainlineSearchRequests)
	tokens := map[string][]byte{}
	answers, failures := 0, 0
	step := func(r result) {
		if r.ok {
			answers++
		} else {
			failures++
		}
		if !r.ok || (r.a.Entry != nil && take != nil && !take(*r.a.Entry)) {
			DHTSearchFailed(q, r.node)
			return
		}
		if r.a.Token != nil {
			tokens[string(r.node.ID)] = r.a.Token
		}
		var named []DHTNode
		for _, c := range r.a.Nodes {
			if n, ok := dhtUsable(table, mainlineNode(c.ID, c.IP, c.Port)); ok {
				named = append(named, n)
			}
		}
		DHTSearchAnswered(q, r.node, named)
	}
search:
	for !DHTSearchDone(q) {
		for _, n := range DHTSearchNext(q) {
			if !mainlineGo(s, func() {
				t := time.AfterFunc(DHTSlow, func() { slow <- n })
				defer t.Stop()
				a, ok := MainlineAsk(over, s, mainlineAddressOf(n), id, query)
				results <- result{n, a, ok}
			}) {
				break search
			}
		}
		select {
		case <-over.Done():
			break search
		case n := <-slow:
			DHTSearchSlow(q, n)
		case r := <-results:
			step(r)
		}
	}
	// whoever ended the search early has not waited for the answers
	s.mu.Lock()
	if answers > 0 {
		s.silent = false
	} else if failures > 0 && ctx.Err() == nil {
		s.silent = true
	}
	s.mu.Unlock()
	var out []MainlineFoundNode
	for _, n := range DHTSearchFound(q) {
		out = append(out, MainlineFoundNode{n, tokens[string(n.ID)]})
	}
	return out, id
}

// MainlineLookup looks for the addresses of a peer in the Mainline DHT, only with its peer ID: under
// the key of today, in the first hour of a day (UTC) at the same time under that of yesterday.
// Returns those of the entry with the highest Seq; false = none. found (nil = none) gets them at once
// from each entry that is later than those before, one at a time. The caller filters them like
// foreign ones (SPEC 2).
func MainlineLookup(ctx context.Context, s *MainlineService, kNet []byte, peer PeerID, found func(addrs [][]byte)) ([][]byte, bool) {
	var mu sync.Mutex
	var best [][]byte
	var seq uint64
	known, over := false, false // over: an answer that comes after the end changes nothing
	var searches sync.WaitGroup
	for _, day := range DHTSearchDays(mainlineNowMs(s)) {
		mKey, err := MainlineKey(kNet, peer, day)
		if err != nil {
			return nil, false
		}
		take := func(e MainlineEntry) bool {
			addrs, why := OpenMainlineEntry(e, mKey, peer, kNet, mainlineNowMs(s))
			if why != "" {
				return false
			}
			mu.Lock()
			defer mu.Unlock()
			if !over && (!known || e.Seq > seq) {
				best, seq, known = addrs, e.Seq, true
				if found != nil && ctx.Err() == nil {
					found(addrs)
				}
			}
			return true
		}
		searches.Go(func() { MainlineFind(ctx, s, MainlineTarget(mKey), take) })
	}
	searches.Wait()
	mu.Lock()
	defer mu.Unlock()
	over = true
	return best, known
}
