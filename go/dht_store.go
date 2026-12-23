package alligator

// Entries that a server of the DHT keeps for others (SPEC 2.2, PLANUNG DH9, DH16): per target
// the one with the highest seq. No network, no clock, no cryptography, no locking: the
// caller passes the time and a function that checks the signature.
//
// Same as js/src/dht-store.ts and rust/src/dht_store.rs, checked with vectors/dht-table.json.

import (
	"bytes"
	"net"
)

const (
	// DHTMaxStored: entries in total.
	DHTMaxStored = 10_000
	// DHTMaxStoredPerIP: entries per source, an IPv4 address or IPv6 /64.
	DHTMaxStoredPerIP = 256
	// DHTMaxCloser: a server keeps an entry only if at most this many of its contacts are
	// closer to the target.
	DHTMaxCloser = 7
	// DHTMaxSeqAheadMs: seq may be this far ahead of the clock.
	DHTMaxSeqAheadMs = 5 * 60_000
	// DHTMaxExpAheadMs: exp may be this far ahead of the clock.
	DHTMaxExpAheadMs = 26 * 3_600_000
)

// Results of DHTStorePut.
const (
	DHTStoreOK      = "ok"      // stored
	DHTStoreKnown   = "known"   // exactly this entry is there already
	DHTStoreOld     = "old"     // seq not greater than the stored one's
	DHTStoreExpired = "expired" // no longer valid
	DHTStoreFuture  = "future"  // seq or exp too far ahead
	DHTStoreInvalid = "invalid" // wrong signature
	DHTStoreFar     = "far"     // too many contacts are closer to the target
	DHTStoreFull    = "full"    // a limit is reached
)

// DHTPut is what a store brings: the entry, its fields, where it came from and how near the
// node is.
type DHTPut struct {
	Target []byte
	Seq    uint64 // Unix time in ms
	Exp    uint64 // Unix time in ms, the last moment at which the entry is valid
	Entry  []byte // the whole dht-entry
	IP     net.IP // source, 4 or 16 bytes
	Closer int    // contacts closer to the target than the node (DHTCloserCount)
}

// DHTStored is a stored entry; Source is the key of the IP that stored it first.
type DHTStored struct {
	Seq    uint64
	Exp    uint64
	Entry  []byte
	Source string
}

// DHTStore holds the entries per target and their number per source (both keys as raw
// bytes).
type DHTStore struct {
	Max     int
	PerIP   int
	Entries map[string]DHTStored
	Sources map[string]int
}

// NewDHTStore creates an empty store, usually with DHTMaxStored and DHTMaxStoredPerIP.
func NewDHTStore(max, perIP int) *DHTStore {
	return &DHTStore{Max: max, PerIP: perIP, Entries: map[string]DHTStored{}, Sources: map[string]int{}}
}

// dhtAlive: still valid? An Exp too far ahead means that the clock has jumped back since.
func dhtAlive(e DHTStored, nowMs uint64) bool {
	return nowMs <= e.Exp && e.Exp <= nowMs+DHTMaxExpAheadMs
}

func dhtDrop(s *DHTStore, key string, e DHTStored) {
	delete(s.Entries, key)
	if s.Sources[e.Source]--; s.Sources[e.Source] <= 0 {
		delete(s.Sources, e.Source)
	}
}

// dhtLookUp returns the stored entry; one that is no longer valid drops out here.
func dhtLookUp(s *DHTStore, key string, nowMs uint64) (DHTStored, bool) {
	e, ok := s.Entries[key]
	if ok && !dhtAlive(e, nowMs) {
		dhtDrop(s, key, e)
		return DHTStored{}, false
	}
	return e, ok
}

// DHTStorePut stores an entry if every rule allows it. valid checks signature and form; it
// is called last and at most once, so that everything cheap is refused before. A higher seq
// replaces the entry also when the store is full; it still counts for its first source.
func DHTStorePut(s *DHTStore, p DHTPut, valid func() bool, nowMs uint64) string {
	switch {
	case nowMs > p.Exp:
		return DHTStoreExpired
	case p.Seq > nowMs+DHTMaxSeqAheadMs || p.Exp > nowMs+DHTMaxExpAheadMs:
		return DHTStoreFuture
	case p.Closer > DHTMaxCloser:
		return DHTStoreFar
	}
	key := string(p.Target)
	old, have := dhtLookUp(s, key, nowMs)
	source := old.Source
	if !have {
		source, _ = ipKeyOf(p.IP)
	}
	switch {
	case have && bytes.Equal(old.Entry, p.Entry):
		return DHTStoreKnown
	case have && p.Seq <= old.Seq:
		return DHTStoreOld
	case !have && (len(s.Entries) >= s.Max || s.Sources[source] >= s.PerIP):
		return DHTStoreFull
	case !valid():
		return DHTStoreInvalid
	}
	if !have {
		s.Sources[source]++
	}
	s.Entries[key] = DHTStored{Seq: p.Seq, Exp: p.Exp, Entry: bytes.Clone(p.Entry), Source: source}
	return DHTStoreOK
}

// DHTStoreGet returns the entry for a target as long as it is valid.
func DHTStoreGet(s *DHTStore, target []byte, nowMs uint64) ([]byte, bool) {
	e, ok := dhtLookUp(s, string(target), nowMs)
	return e.Entry, ok
}

// DHTStoreSweep drops everything that is no longer valid (once a minute); returns how many
// entries that were.
func DHTStoreSweep(s *DHTStore, nowMs uint64) int {
	before := len(s.Entries)
	for key, e := range s.Entries {
		if !dhtAlive(e, nowMs) {
			dhtDrop(s, key, e)
		}
	}
	return before - len(s.Entries)
}
