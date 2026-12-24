package alligator

// Routing table of the DHT (SPEC 2.2, PLANUNG DH11, DH12, DH16) as functions without network,
// clock and randomness: they change the table and return whom the node should ask with ping
// next (nil = nobody). Sending, deadlines, limits per second, signatures and locking belong
// to the caller.
//
//   - One bucket per number of common prefix bits with the own ID, at most DHTBucketSize
//     contacts and DHTReplacements replacements, both in the order of their last answer
//     (oldest first). The order never depends on the clock.
//   - Old contacts stay: a newcomer to a full bucket waits as replacement until a contact
//     leaves DHTMaxFails requests in a row unanswered.
//   - The length of the IDs is that of the own ID: 32 bytes in the own DHT, 20 in Mainline.
//
// Same as js/src/dht-table.ts and rust/src/dht_table.rs, checked with vectors/dht-table.json.

import (
	"bytes"
	"math/bits"
	"net"
	"slices"
)

const (
	// DHTBucketSize: contacts per bucket (k).
	DHTBucketSize = 20
	// DHTReplacements: replacements per bucket.
	DHTReplacements = 4
	// DHTMaxFails: a contact drops out after this many unanswered requests in a row.
	DHTMaxFails = 3
	// DHTPerSubnet is the default of perSubnet: public contacts per /24 (IPv4) or /48 (IPv6)
	// and bucket.
	DHTPerSubnet = 2
)

// DHTNode is a node of the DHT under one address.
type DHTNode struct {
	ID      []byte // node ID, as long as the own one
	PeerID  PeerID // empty in Mainline
	IP      net.IP // 4 or 16 bytes; IPv4 in IPv6 (::ffff:a.b.c.d) counts as IPv4
	Port    uint16 // UDP port
	TCPPort uint16 // 0: none or not known
}

// DHTTableContact is a contact or replacement in the table.
type DHTTableContact struct {
	Node     DHTNode
	LastSeen uint64   // time of the last answer (Unix time in ms); only information, no rule uses it
	Fails    int      // unanswered requests in a row
	Moved    *DHTNode // another address that has answered too; it counts once Node drops out
}

// DHTBucket holds both lists in the order of the last answer, oldest first; there are
// replacements only while Contacts is full.
type DHTBucket struct {
	Contacts     []DHTTableContact
	Replacements []DHTTableContact
}

// DHTTableOptions says which nodes the table takes.
type DHTTableOptions struct {
	PerSubnet int  // public contacts per /24 or /48 and bucket, replacements included; 0 = no limit
	LAN       bool // take private addresses too ("scope": "lan")
	Loopback  bool // take loopback addresses too (only if the node itself listens on nothing else)
}

// DHTTable is the routing table; Buckets[i] holds the nodes that share exactly i leading
// bits with Self.
type DHTTable struct {
	DHTTableOptions
	Self    []byte
	Buckets []DHTBucket
}

// NewDHTTable creates an empty table for the own node ID; its length is the length of all IDs.
func NewDHTTable(self []byte, options DHTTableOptions) *DHTTable {
	return &DHTTable{DHTTableOptions: options, Self: bytes.Clone(self), Buckets: make([]DHTBucket, len(self)*8)}
}

// DHTCommonBits returns the number of leading bits that two IDs share: the bucket of b in
// the table of a.
func DHTCommonBits(a, b []byte) int {
	n := min(len(a), len(b))
	for i := range n {
		if x := a[i] ^ b[i]; x != 0 {
			return i*8 + bits.LeadingZeros8(x)
		}
	}
	return n * 8
}

// DHTCompareDistance orders by XOR distance to target: negative if a is closer than b, 0 if
// equal. All three should have the same length; only what they have in common counts.
func DHTCompareDistance(target, a, b []byte) int {
	for i := range min(len(target), len(a), len(b)) {
		if d := int(a[i]^target[i]) - int(b[i]^target[i]); d != 0 {
			return d
		}
	}
	return 0
}

// dhtCanonicalIP returns IPv4 in IPv6 (::ffff:a.b.c.d) as its 4 bytes, everything else
// unchanged; always a copy.
func dhtCanonicalIP(ip net.IP) net.IP {
	if v4 := ip.To4(); v4 != nil {
		return bytes.Clone(v4)
	}
	return bytes.Clone(ip)
}

func dhtSameAddress(a, b DHTNode) bool { return a.Port == b.Port && bytes.Equal(a.IP, b.IP) }

func dhtIndexOf(list []DHTTableContact, id []byte) int {
	return slices.IndexFunc(list, func(c DHTTableContact) bool { return bytes.Equal(c.Node.ID, id) })
}

// dhtBucketOf returns the bucket for an ID; nil for the own ID.
func dhtBucketOf(t *DHTTable, id []byte) *DHTBucket {
	i := DHTCommonBits(t.Self, id)
	if i >= len(t.Buckets) {
		return nil
	}
	return &t.Buckets[i]
}

// dhtCopyNode returns a copy with the canonical IP.
func dhtCopyNode(n DHTNode) DHTNode {
	n.ID, n.IP = bytes.Clone(n.ID), dhtCanonicalIP(n.IP)
	return n
}

// dhtUsable returns a copy of the node if the table may hold it: another ID of the right
// length and an allowed address.
func dhtUsable(t *DHTTable, node DHTNode) (DHTNode, bool) {
	if len(node.ID) != len(t.Self) || bytes.Equal(node.ID, t.Self) {
		return DHTNode{}, false
	}
	if node.Port == 0 || (len(node.IP) != net.IPv4len && len(node.IP) != net.IPv6len) {
		return DHTNode{}, false
	}
	n := dhtCopyNode(node)
	switch ipScope(n.IP) {
	case ScopePublic:
		return n, true
	case ScopeLAN:
		return n, t.LAN
	case ScopeLoopback:
		return n, t.Loopback
	}
	return DHTNode{}, false
}

// dhtIsContact: the node is in the table, not only as replacement, under this address.
func dhtIsContact(t *DHTTable, node DHTNode) bool {
	b := dhtBucketOf(t, node.ID)
	if b == nil {
		return false
	}
	i := dhtIndexOf(b.Contacts, node.ID)
	return i >= 0 && dhtSameAddress(b.Contacts[i].Node, dhtCopyNode(node))
}

// dhtDropContacts drops all contacts but those that keep names, whatever they have answered before.
// Who has answered at another address, and replacements, take their place.
func dhtDropContacts(t *DHTTable, keep func(DHTNode) bool) {
	for i := range t.Buckets {
		b := &t.Buckets[i]
		for _, c := range slices.Clone(b.Contacts) {
			if !keep(c.Node) {
				b.Contacts[dhtIndexOf(b.Contacts, c.Node.ID)].Fails = DHTMaxFails - 1
				DHTFailed(t, c.Node)
			}
		}
	}
}

// dhtSubnet returns the /24 (IPv4) or /48 (IPv6) of a public address, for PerSubnet; "": not
// limited.
func dhtSubnet(ip net.IP) string {
	switch {
	case ipScope(ip) != ScopePublic:
		return ""
	case len(ip) == net.IPv4len:
		return string(ip[:3])
	}
	return string(ip[:6])
}

// dhtSpread splits a list, nearest first: rest are those beyond perSubnet of one public subnet
// (0: nobody).
func dhtSpread[T any](list []T, ip func(T) net.IP, perSubnet int) (first, rest []T) {
	counts := map[string]int{}
	for _, x := range list {
		subnet := ""
		if perSubnet > 0 {
			subnet = dhtSubnet(ip(x))
		}
		if counts[subnet]++; subnet == "" || counts[subnet] <= perSubnet {
			first = append(first, x)
		} else {
			rest = append(rest, x)
		}
	}
	return first, rest
}

// dhtSubnetHasRoom: is there room for the address of n under PerSubnet? The node's own ID
// does not count.
func dhtSubnetHasRoom(t *DHTTable, b *DHTBucket, n DHTNode) bool {
	subnet := dhtSubnet(n.IP)
	if t.PerSubnet == 0 || subnet == "" {
		return true
	}
	count := 0
	for _, list := range [][]DHTTableContact{b.Contacts, b.Replacements} {
		for _, c := range list {
			if dhtSubnet(c.Node.IP) == subnet && !bytes.Equal(c.Node.ID, n.ID) {
				count++
			}
		}
	}
	return count < t.PerSubnet
}

// dhtSeen: the answer of n counts for c too; a TCP port that is not known keeps the old one.
func dhtSeen(c DHTTableContact, n DHTNode, nowMs uint64) DHTTableContact {
	if n.TCPPort == 0 {
		n.TCPPort = c.Node.TCPPort
	}
	return DHTTableContact{Node: n, LastSeen: nowMs}
}

// DHTCandidate: someone names a node as server, in a request of its own or in an answer.
// That is only a hint, the table stays as it is. Returns the node if it is worth a ping.
func DHTCandidate(t *DHTTable, node DHTNode) *DHTNode {
	n, ok := dhtUsable(t, node)
	if !ok {
		return nil
	}
	b := dhtBucketOf(t, n.ID)
	var known *DHTTableContact
	if i := dhtIndexOf(b.Contacts, n.ID); i >= 0 {
		known = &b.Contacts[i]
	} else if j := dhtIndexOf(b.Replacements, n.ID); j >= 0 {
		known = &b.Replacements[j]
	}
	if known != nil {
		if dhtSameAddress(known.Node, n) || (known.Moved != nil && dhtSameAddress(*known.Moved, n)) {
			return nil
		}
	} else if len(b.Contacts) >= DHTBucketSize && len(b.Replacements) >= DHTReplacements {
		return nil
	}
	if !dhtSubnetHasRoom(t, b, n) {
		return nil
	}
	return &n
}

// DHTAnswered: a server has answered an own request (ping, find_node, find_value) with a
// valid signature; node holds the address that was asked. Returns the contact to ping: the
// one longest without an answer if the bucket is full, or the known address of a node that
// answers from another one.
func DHTAnswered(t *DHTTable, node DHTNode, nowMs uint64) *DHTNode {
	n, ok := dhtUsable(t, node)
	if !ok {
		return nil
	}
	b := dhtBucketOf(t, n.ID)
	if i := dhtIndexOf(b.Contacts, n.ID); i >= 0 {
		c := &b.Contacts[i]
		if dhtSameAddress(c.Node, n) {
			seen := dhtSeen(*c, n, nowMs)
			b.Contacts = append(slices.Delete(b.Contacts, i, i+1), seen)
			return nil
		}
		if !dhtSubnetHasRoom(t, b, n) {
			return nil
		}
		c.Moved = &n
		return dhtAsk(c.Node)
	}
	if !dhtSubnetHasRoom(t, b, n) {
		return nil
	}
	if j := dhtIndexOf(b.Replacements, n.ID); j >= 0 {
		seen := dhtSeen(b.Replacements[j], n, nowMs)
		b.Replacements = append(slices.Delete(b.Replacements, j, j+1), seen)
		return nil
	}
	added := DHTTableContact{Node: n, LastSeen: nowMs}
	if len(b.Contacts) < DHTBucketSize {
		b.Contacts = append(b.Contacts, added)
		return nil
	}
	if len(b.Replacements) >= DHTReplacements {
		return nil
	}
	b.Replacements = append(b.Replacements, added)
	return dhtAsk(b.Contacts[0].Node)
}

func dhtAsk(n DHTNode) *DHTNode { return &n }

// dhtMoveUp puts moved or else the latest replacement first in the bucket; returns it for a
// ping.
func dhtMoveUp(t *DHTTable, b *DHTBucket, moved *DHTTableContact) *DHTNode {
	var next DHTTableContact
	switch last := len(b.Replacements) - 1; {
	case moved != nil && dhtSubnetHasRoom(t, b, moved.Node):
		next = *moved
	case last >= 0:
		next = b.Replacements[last]
		b.Replacements = slices.Delete(b.Replacements, last, last+1)
	default:
		return nil
	}
	b.Contacts = slices.Insert(b.Contacts, 0, next)
	return dhtAsk(next.Node)
}

// DHTFailed: a node has not answered an own request in time; node holds the address that
// was asked. Returns the contact to ping: the same one again while another waits for its
// place, or the one that has just moved up.
func DHTFailed(t *DHTTable, node DHTNode) *DHTNode {
	n := dhtCopyNode(node)
	b := dhtBucketOf(t, n.ID)
	if b == nil {
		return nil
	}
	if j := dhtIndexOf(b.Replacements, n.ID); j >= 0 && dhtSameAddress(b.Replacements[j].Node, n) {
		b.Replacements = slices.Delete(b.Replacements, j, j+1)
	}
	i := dhtIndexOf(b.Contacts, n.ID)
	if i < 0 || !dhtSameAddress(b.Contacts[i].Node, n) {
		return nil
	}
	b.Contacts[i].Fails++
	c := b.Contacts[i]
	if c.Fails < DHTMaxFails {
		if c.Moved == nil && len(b.Replacements) == 0 {
			return nil
		}
		return dhtAsk(c.Node)
	}
	b.Contacts = slices.Delete(b.Contacts, i, i+1)
	if c.Moved == nil {
		return dhtMoveUp(t, b, nil)
	}
	return dhtMoveUp(t, b, &DHTTableContact{Node: *c.Moved, LastSeen: c.LastSeen})
}

// DHTRemove removes a node from the table (14.4). Returns the replacement that moved up,
// for a ping.
func DHTRemove(t *DHTTable, id []byte) *DHTNode {
	b := dhtBucketOf(t, id)
	if b == nil {
		return nil
	}
	if j := dhtIndexOf(b.Replacements, id); j >= 0 {
		b.Replacements = slices.Delete(b.Replacements, j, j+1)
	}
	i := dhtIndexOf(b.Contacts, id)
	if i < 0 {
		return nil
	}
	b.Contacts = slices.Delete(b.Contacts, i, i+1)
	return dhtMoveUp(t, b, nil)
}

// dhtByDistance returns all contacts, closest to target first; replacements do not count.
func dhtByDistance(t *DHTTable, target []byte) []DHTNode {
	var all []DHTNode
	for _, b := range t.Buckets {
		for _, c := range b.Contacts {
			all = append(all, c.Node)
		}
	}
	slices.SortFunc(all, func(a, b DHTNode) int { return DHTCompareDistance(target, a.ID, b.ID) })
	return all
}

func dhtNodeIP(n DHTNode) net.IP { return n.IP }

// DHTNearest returns the up to n contacts closest to target, closest first, but those beyond
// PerSubnet of one public subnet only after all others: PerSubnet holds per bucket, and near the
// own ID one subnet could fill many of them.
func DHTNearest(t *DHTTable, target []byte, n int) []DHTNode {
	first, rest := dhtSpread(dhtByDistance(t, target), dhtNodeIP, t.PerSubnet)
	all := append(first, rest...)
	return all[:min(n, len(all))]
}

// DHTCloserCount says how many contacts are closer to target than the node itself, of one public
// subnet at most PerSubnet (for "far", dht_store.go).
func DHTCloserCount(t *DHTTable, target []byte) int {
	all := dhtByDistance(t, target)
	far := slices.IndexFunc(all, func(n DHTNode) bool { return DHTCompareDistance(target, n.ID, t.Self) >= 0 })
	if far >= 0 {
		all = all[:far]
	}
	first, _ := dhtSpread(all, dhtNodeIP, t.PerSubnet)
	return len(first)
}
