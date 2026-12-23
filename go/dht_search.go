package alligator

// Order and end of a search in the DHT (SPEC 2.4, PLANUNG DH16) as functions without network,
// clock and randomness: they keep the list of the servers a search knows and say whom to ask
// next. Sending, deadlines and locking belong to the caller (dht_lookup.go).
//
//   - In play are always the DHTSearchWidth nearest servers that have not failed. Those not asked
//     yet are asked, nearest first, with at most DHTAlpha open requests.
//   - The search ends when all servers in play have answered: nobody has named a nearer one.
//   - Each server is asked at most once, under the address the search heard first.
//
// Same as js/src/dht-search.ts and rust/src/dht_search.rs, checked with vectors/dht-search.json.

import (
	"bytes"
	"slices"
)

const (
	// DHTAlpha: open requests of one search (α).
	DHTAlpha = 3
	// DHTSearchWidth: a search looks for this many nearest servers; so many store an entry too.
	DHTSearchWidth = 8
	// DHTSearchRequests: requests of one search at most, against servers that always name nearer
	// ones.
	DHTSearchRequests = 100
)

type dhtSearchState int

const (
	dhtServerNew dhtSearchState = iota
	dhtServerAsked
	dhtServerAnswered
	dhtServerFailed
)

type dhtSearchServer struct {
	node  DHTNode
	state dhtSearchState
}

// DHTSearch is a search: its target, the own node ID, and the known servers, nearest first.
type DHTSearch struct {
	Target, Self []byte
	servers      []dhtSearchServer
	requests     int
}

// NewDHTSearch starts a search with contacts from the table.
func NewDHTSearch(target, self []byte, start []DHTNode) *DHTSearch {
	s := &DHTSearch{Target: target, Self: self}
	dhtSearchAdd(s, start)
	return s
}

func dhtSearchIndex(s *DHTSearch, id []byte) int {
	return slices.IndexFunc(s.servers, func(x dhtSearchServer) bool { return bytes.Equal(x.node.ID, id) })
}

// dhtSearchAdd takes named servers into the list, without the node itself and those already known.
func dhtSearchAdd(s *DHTSearch, nodes []DHTNode) {
	for _, n := range nodes {
		if bytes.Equal(n.ID, s.Self) || dhtSearchIndex(s, n.ID) >= 0 {
			continue
		}
		at := slices.IndexFunc(s.servers, func(x dhtSearchServer) bool { return DHTCompareDistance(s.Target, n.ID, x.node.ID) < 0 })
		if at < 0 {
			at = len(s.servers)
		}
		s.servers = slices.Insert(s.servers, at, dhtSearchServer{node: n})
	}
}

// dhtInPlay returns the indexes of the nearest servers that have not failed.
func dhtInPlay(s *DHTSearch) []int {
	var out []int
	for i, x := range s.servers {
		if x.state != dhtServerFailed && len(out) < DHTSearchWidth {
			out = append(out, i)
		}
	}
	return out
}

func dhtOpenRequests(s *DHTSearch) int {
	n := 0
	for _, x := range s.servers {
		if x.state == dhtServerAsked {
			n++
		}
	}
	return n
}

// DHTSearchNext returns whom to ask now; they count as asked from here on.
func DHTSearchNext(s *DHTSearch) []DHTNode {
	free := min(DHTAlpha-dhtOpenRequests(s), DHTSearchRequests-s.requests)
	var out []DHTNode
	for _, i := range dhtInPlay(s) {
		if s.servers[i].state == dhtServerNew && len(out) < free {
			s.servers[i].state = dhtServerAsked
			out = append(out, s.servers[i].node)
		}
	}
	s.requests += len(out)
	return out
}

// DHTSearchAnswered: a server that was asked has answered and named others.
func DHTSearchAnswered(s *DHTSearch, id []byte, named []DHTNode) {
	i := dhtSearchIndex(s, id)
	if i < 0 || s.servers[i].state != dhtServerAsked {
		return
	}
	s.servers[i].state = dhtServerAnswered
	dhtSearchAdd(s, named)
}

// DHTSearchFailed: a server that was asked has not answered, or not validly.
func DHTSearchFailed(s *DHTSearch, id []byte) {
	if i := dhtSearchIndex(s, id); i >= 0 && s.servers[i].state == dhtServerAsked {
		s.servers[i].state = dhtServerFailed
	}
}

// DHTSearchDone: is the search over? An open request to a server that is no longer in play does
// not count.
func DHTSearchDone(s *DHTSearch) bool {
	if !slices.ContainsFunc(dhtInPlay(s), func(i int) bool { return s.servers[i].state != dhtServerAnswered }) {
		return true
	}
	return s.requests >= DHTSearchRequests && dhtOpenRequests(s) == 0
}

// DHTSearchFound returns the nearest servers that have answered, nearest first.
func DHTSearchFound(s *DHTSearch) []DHTNode {
	var out []DHTNode
	for _, x := range s.servers {
		if x.state == dhtServerAnswered && len(out) < DHTSearchWidth {
			out = append(out, x.node)
		}
	}
	return out
}

// DHTBucketTarget returns a target in the range of a bucket: bucket bits like the own ID, the
// next one different, the rest from random.
func DHTBucketTarget(self []byte, bucket int, random []byte) []byte {
	out := bytes.Clone(self)
	for i := range out {
		same := min(max(bucket-i*8, 0), 8) // leading bits of this byte that stay
		if same == 8 {
			continue
		}
		mask := byte(0xff) >> same
		out[i] = self[i]&^mask | random[i]&mask
		if bucket >= i*8 {
			bit := byte(0x80) >> same
			out[i] = out[i]&^bit | ^self[i]&bit
		}
	}
	return out
}
