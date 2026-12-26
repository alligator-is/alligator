package alligator

// Order and end of a search in the DHT (SPEC 2.4, PLANUNG DH14, DH16) as functions without network,
// clock and randomness: they keep the lists of the servers a search knows and say whom to ask
// next. Sending, deadlines and locking belong to the caller (dht_lookup.go).
//
//   - A search has 1 to 4 paths ("paths"). The start contacts go to them in turn, the nearest
//     first. Each path knows only them and whom its own servers have named, and no server is asked
//     by two paths: whoever leads one path astray does not reach the others.
//   - In play on a path are always the DHTSearchWidth nearest servers that have not failed and
//     that no other path has asked. Those not asked yet are asked, nearest first, with at most
//     DHTAlpha open requests per path.
//   - Of one public /24 (IPv4) or /48 (IPv6) only the perSubnet nearest are among them as long as
//     there are servers from elsewhere, and whoever is from a subnet asked less often comes first.
//     Otherwise attackers with many IDs near the target, but few networks, would take every place.
//   - A path ends when all servers in play have answered: nobody has named a nearer one. The
//     search ends with its last path.
//   - A server that takes long gives its place to the next one; its answer still counts.
//   - A path asks each server at most once, under the address it heard first. The same server
//     under another address counts as another one until it has answered: otherwise a path of
//     attackers could take an honest server away from the others by naming a wrong address for it.
//
// Same as js/src/dht-search.ts and rust/src/dht_search.rs, checked with vectors/dht-search.json.

import (
	"bytes"
	"net"
	"slices"
)

const (
	// DHTAlpha: open requests of one path (α).
	DHTAlpha = 3
	// DHTSearchWidth: a path looks for this many nearest servers; so many store an entry too.
	DHTSearchWidth = 8
	// DHTSearchRequests: requests of one search at most, against servers that always name nearer
	// ones; each path has the same share.
	DHTSearchRequests = 100
)

type dhtSearchState int

const (
	dhtServerNew dhtSearchState = iota
	dhtServerAsked
	dhtServerSlow
	dhtServerAnswered
	dhtServerFailed
)

type dhtSearchServer struct {
	node  DHTNode
	state dhtSearchState
}

// dhtPath is one path of a search: the servers it knows, nearest first, and how many it has asked.
type dhtPath struct {
	servers  []dhtSearchServer
	requests int
}

// DHTSearch is a search: its target, the own node ID, how many servers of one subnet come first
// (0: all), how many requests it may cost (Mainline sets another number) and its paths.
type DHTSearch struct {
	Target, Self []byte
	PerSubnet    int
	MaxRequests  int
	paths        []*dhtPath
}

// NewDHTSearch starts a search with contacts from the table on so many paths (at least one).
func NewDHTSearch(target, self []byte, start []DHTNode, paths, perSubnet int) *DHTSearch {
	s := &DHTSearch{Target: target, Self: self, PerSubnet: perSubnet, MaxRequests: DHTSearchRequests}
	for range max(paths, 1) {
		s.paths = append(s.paths, &dhtPath{})
	}
	var all dhtPath
	dhtSearchAdd(s, &all, start)
	for i, x := range all.servers {
		p := s.paths[i%len(s.paths)]
		p.servers = append(p.servers, x)
	}
	return s
}

func dhtPathIndex(p *dhtPath, id []byte) int {
	return slices.IndexFunc(p.servers, func(x dhtSearchServer) bool { return bytes.Equal(x.node.ID, id) })
}

// dhtSearchAdd takes named servers into the list of a path, without the node itself, those it
// knows and those another path has asked.
func dhtSearchAdd(s *DHTSearch, p *dhtPath, nodes []DHTNode) {
	for _, n := range nodes {
		if bytes.Equal(n.ID, s.Self) || dhtPathIndex(p, n.ID) >= 0 || dhtSearchTaken(s, n) {
			continue
		}
		at := slices.IndexFunc(p.servers, func(x dhtSearchServer) bool { return DHTCompareDistance(s.Target, n.ID, x.node.ID) < 0 })
		if at < 0 {
			at = len(p.servers)
		}
		p.servers = slices.Insert(p.servers, at, dhtSearchServer{node: n})
	}
}

func dhtSameServer(a, b DHTNode) bool {
	return bytes.Equal(a.ID, b.ID) && a.IP.Equal(b.IP) && a.Port == b.Port
}

// dhtSearchTaken: has a path asked this server, at this address or with an answer at another?
func dhtSearchTaken(s *DHTSearch, n DHTNode) bool {
	return slices.ContainsFunc(s.paths, func(p *dhtPath) bool {
		i := dhtPathIndex(p, n.ID)
		if i < 0 {
			return false
		}
		x := p.servers[i]
		return x.state == dhtServerAnswered || x.state != dhtServerNew && dhtSameServer(x.node, n)
	})
}

// dhtSearchDrop takes servers out of the lists of all other paths.
func dhtSearchDrop(s *DHTSearch, p *dhtPath, drop func(dhtSearchServer) bool) {
	for _, q := range s.paths {
		if q != p {
			q.servers = slices.DeleteFunc(q.servers, drop)
		}
	}
}

// dhtSubnetOf returns the subnet whose servers are limited; "": this one counts for itself.
func dhtSubnetOf(s *DHTSearch, n DHTNode) string {
	if s.PerSubnet == 0 {
		return ""
	}
	return dhtSubnet(n.IP)
}

// dhtBest returns the indexes of the first DHTSearchWidth servers of a path that take part,
// nearest first: those beyond PerSubnet of a subnet come after all others.
func dhtBest(s *DHTSearch, p *dhtPath, takes func(dhtSearchState) bool) []int {
	var all []int
	for i, x := range p.servers {
		if takes(x.state) {
			all = append(all, i)
		}
	}
	first, rest := dhtSpread(all, func(i int) net.IP { return p.servers[i].node.IP }, s.PerSubnet)
	all = append(first, rest...)
	return all[:min(len(all), DHTSearchWidth)]
}

// dhtInPlay: the nearest 8 that count at the moment: a slow server has given its place to the next
// one.
func dhtInPlay(s *DHTSearch, p *dhtPath) []int {
	return dhtBest(s, p, func(x dhtSearchState) bool { return x != dhtServerFailed && x != dhtServerSlow })
}

// dhtAwaited: the nearest 8 with the slow ones: the search does not end before one of these has
// answered or failed.
func dhtAwaited(s *DHTSearch, p *dhtPath) []int {
	return dhtBest(s, p, func(x dhtSearchState) bool { return x != dhtServerFailed })
}

// dhtChoose returns the index of the server a path asks next, or -1: from the subnet it has asked
// least often, then the nearest.
func dhtChoose(s *DHTSearch, p *dhtPath) int {
	asked := map[string]int{}
	for _, x := range p.servers {
		if subnet := dhtSubnetOf(s, x.node); subnet != "" && x.state != dhtServerNew {
			asked[subnet]++
		}
	}
	times := func(i int) int { return asked[dhtSubnetOf(s, p.servers[i].node)] }
	next := -1
	for _, i := range dhtInPlay(s, p) {
		if p.servers[i].state != dhtServerNew {
			continue
		}
		// a lower index is nearer
		if next < 0 || times(i) < times(next) || times(i) == times(next) && i < next {
			next = i
		}
	}
	return next
}

func dhtOpenRequests(p *dhtPath) int {
	n := 0
	for _, x := range p.servers {
		if x.state == dhtServerAsked {
			n++
		}
	}
	return n
}

func dhtPathSpent(s *DHTSearch, p *dhtPath) bool {
	return p.requests >= s.MaxRequests/len(s.paths)
}

// dhtPathNext takes the next server a path may ask now.
func dhtPathNext(s *DHTSearch, p *dhtPath) (DHTNode, bool) {
	if dhtOpenRequests(p) >= DHTAlpha || dhtPathSpent(s, p) {
		return DHTNode{}, false
	}
	i := dhtChoose(s, p)
	if i < 0 {
		return DHTNode{}, false
	}
	p.servers[i].state = dhtServerAsked
	p.requests++
	n := p.servers[i].node
	// from now on it belongs to this path alone
	dhtSearchDrop(s, p, func(x dhtSearchServer) bool { return dhtSameServer(x.node, n) })
	return n, true
}

// DHTSearchNext returns whom to ask now, one per path in turn; they count as asked from here on.
func DHTSearchNext(s *DHTSearch) []DHTNode {
	var out []DHTNode
	for before := -1; before < len(out); {
		before = len(out)
		for _, p := range s.paths {
			if n, ok := dhtPathNext(s, p); ok {
				out = append(out, n)
			}
		}
	}
	return out
}

// dhtSearchWaiting returns the path that waits for the answer of this server and its place there.
func dhtSearchWaiting(s *DHTSearch, n DHTNode) (*dhtPath, *dhtSearchServer) {
	for _, p := range s.paths {
		for i := range p.servers {
			if x := &p.servers[i]; (x.state == dhtServerAsked || x.state == dhtServerSlow) && dhtSameServer(x.node, n) {
				return p, x
			}
		}
	}
	return nil, nil
}

// DHTSearchAnswered: a server that was asked has answered and named others: they are news only
// for its path. If it has answered another path before, from another address, it counts as failed
// here.
func DHTSearchAnswered(s *DHTSearch, n DHTNode, named []DHTNode) {
	p, x := dhtSearchWaiting(s, n)
	if p == nil {
		return
	}
	if slices.ContainsFunc(s.paths, func(q *dhtPath) bool {
		i := dhtPathIndex(q, n.ID)
		return i >= 0 && q.servers[i].state == dhtServerAnswered
	}) {
		x.state = dhtServerFailed
		return
	}
	x.state = dhtServerAnswered
	dhtSearchDrop(s, p, func(y dhtSearchServer) bool { return y.state == dhtServerNew && bytes.Equal(y.node.ID, n.ID) })
	dhtSearchAdd(s, p, named)
}

// DHTSearchSlow: a server has not answered for DHTSlow: its answer still counts, but the search
// asks others meanwhile. Otherwise a few invented servers near the target would use up its whole
// time.
func DHTSearchSlow(s *DHTSearch, n DHTNode) {
	if _, x := dhtSearchWaiting(s, n); x != nil {
		x.state = dhtServerSlow
	}
}

// DHTSearchFailed: a server that was asked has not answered, or not validly.
func DHTSearchFailed(s *DHTSearch, n DHTNode) {
	if _, x := dhtSearchWaiting(s, n); x != nil {
		x.state = dhtServerFailed
	}
}

// DHTSearchDone: is the search over? An open request to a server that is no longer in play does
// not count.
func DHTSearchDone(s *DHTSearch) bool {
	return !slices.ContainsFunc(s.paths, func(p *dhtPath) bool {
		slow := func(x dhtSearchServer) bool { return x.state == dhtServerSlow }
		if dhtPathSpent(s, p) && dhtOpenRequests(p) == 0 && !slices.ContainsFunc(p.servers, slow) {
			return false
		}
		return slices.ContainsFunc(dhtInPlay(s, p), func(i int) bool { return p.servers[i].state != dhtServerAnswered }) ||
			slices.ContainsFunc(dhtAwaited(s, p), func(i int) bool { return slow(p.servers[i]) })
	})
}

// DHTSearchFound returns the servers that have answered, of each path the 8 nearest (with the same
// rule for subnets); nearest first. All of them store an entry: with the 8 nearest over all paths,
// a path of attackers could take every place.
func DHTSearchFound(s *DHTSearch) []DHTNode {
	var out []DHTNode
	for _, p := range s.paths {
		for _, i := range dhtBest(s, p, func(x dhtSearchState) bool { return x == dhtServerAnswered }) {
			out = append(out, p.servers[i].node)
		}
	}
	slices.SortFunc(out, func(a, b DHTNode) int { return DHTCompareDistance(s.Target, a.ID, b.ID) })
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
