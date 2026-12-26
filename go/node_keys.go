package alligator

// The keys of a running node (SPEC 2.6): which appKey it uses at the moment to dial, to announce
// itself and to search, from the ring in renewals.key. Same behaviour as js/src/node-keys.ts and
// rust/src/node_keys.rs.

import (
	"maps"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// SwitchClock: a node announces itself under both keys so long before and after a switch in
	// the LAN: clocks differ.
	SwitchClock = 5 * time.Minute
	// SwitchAhead: so long before the switch it also publishes under the new key, so that it is
	// found there at once.
	SwitchAhead = time.Hour
)

// NodeKeys is the ring of a node and its clock. Many goroutines read the ring while another one
// takes over a renewal: a ring that has been stored here is never changed again, ChangeRing puts
// a changed copy in its place. So readers need no lock and never see half a change.
type NodeKeys struct {
	// Now is the clock; set only before the node starts.
	Now  func() time.Time
	ring atomic.Pointer[KeyRing]
	mu   sync.Mutex // held by whoever changes the ring
}

// NewNodeKeys are the keys of a node with this ring, which must not be changed any more; now nil:
// time.Now.
func NewNodeKeys(ring *KeyRing, now func() time.Time) *NodeKeys {
	if now == nil {
		now = time.Now
	}
	k := &NodeKeys{Now: now}
	k.ring.Store(ring)
	return k
}

// NodeRing is the ring as it is at the moment, only for reading: use ChangeRing to change it.
func NodeRing(k *NodeKeys) *KeyRing { return k.ring.Load() }

// ChangeRing changes the ring: change gets a copy, which then takes the place of the old one. One
// change at a time.
func ChangeRing(k *NodeKeys, change func(r *KeyRing)) {
	k.mu.Lock()
	defer k.mu.Unlock()
	r := copyRing(k.ring.Load())
	change(r)
	k.ring.Store(r)
}

// copyRing: the renewals themselves, what is left of others and the last key are never changed, so both
// rings may share them.
func copyRing(r *KeyRing) *KeyRing {
	return &KeyRing{Start: r.Start, Renewals: slices.Clone(r.Renewals), Keys: maps.Clone(r.Keys), Left: slices.Clone(r.Left), Last: r.Last}
}

func keysNowMs(k *NodeKeys) uint64 { return uint64(k.Now().UnixMilli()) }

// NetworkKeysOf is what the handshake needs of the keys.
func NetworkKeysOf(k *NodeKeys) *NetworkKeys {
	return &NetworkKeys{
		Now:      func() KeysNow { return NodeKeysNow(k) },
		Excluded: func(peer PeerID) bool { return IsExcluded(NodeRing(k), []byte(peer)) },
	}
}

// NodeKeysNow are the keys that apply at the moment.
func NodeKeysNow(k *NodeKeys) KeysNow { return RingAt(NodeRing(k), keysNowMs(k)) }

// ActiveKey is the appKey that applies now: for dialing, searching and new invitations.
func ActiveKey(k *NodeKeys) string { return NodeKeysNow(k).Active }

// AnnounceKeys are the network keys (k_net) under which a node announces itself: the active one,
// for keep after a switch also the one before, and from ahead before a switch also the next.
func AnnounceKeys(k *NodeKeys, keep, ahead time.Duration) [][]byte {
	r, now := NodeRing(k), keysNowMs(k)
	var keys []string
	for _, t := range []uint64{now, now + durationMs(ahead), now - min(durationMs(keep), now)} {
		if key := RingAt(r, t).Active; !slices.Contains(keys, key) {
			keys = append(keys, key)
		}
	}
	return netKeys(keys)
}

// SearchKeys are the network keys under which a node looks for others where a question tells
// nobody anything: the active one, then up to older ones for peers that have not heard of the new
// one yet.
func SearchKeys(k *NodeKeys, older int) [][]byte { return netKeys(keysToTry(NodeKeysNow(k), older)) }

// keysToTry: the active key, then at most so many older ones that still count, newest first.
func keysToTry(k KeysNow, older int) []string {
	keys := k.Accept[slices.Index(k.Accept, k.Active):]
	return keys[:min(len(keys), 1+older)]
}

func netKeys(keys []string) [][]byte {
	out := make([][]byte, len(keys))
	for i, key := range keys {
		out[i] = NetKey(key)
	}
	return out
}
