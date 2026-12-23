package alligator

// dht.cache in the node folder (SPEC 2.4, 11.4, PLANUNG DH17): the contacts of the DHT that
// answered last, so that a node finds the network again after a restart. Same as
// js/src/dht-cache.ts and rust/src/dht_cache.rs, the form checked with vectors/dht-search.json.

import (
	"cmp"
	"errors"
	"io/fs"
	"net"
	"os"
	"slices"
	"time"
)

const (
	// DHTCacheMax: contacts in the file at most.
	DHTCacheMax = 64
	// DHTCacheFresh: contacts from the table have answered within this time.
	DHTCacheFresh = 24 * time.Hour
	// DHTCacheKeep: a contact stays in the file at most this long after its last answer.
	DHTCacheKeep = 7 * 24 * time.Hour
)

// DHTCached is a contact with the time of its last answer (Unix time in ms).
type DHTCached struct {
	PeerID PeerID
	IP     net.IP // 4 or 16 bytes
	Port   uint16
	Seen   uint64
}

// DHTCacheMerge is what the file holds next: the contacts of the table that answered in the last
// 24 h, then those it had before, each peer once, none older than 7 days, the latest first.
func DHTCacheMerge(table, before []DHTCached, nowMs uint64) []DHTCached {
	best := map[PeerID]DHTCached{}
	take := func(list []DHTCached, keep time.Duration) {
		for _, c := range list {
			// a time ahead of the clock counts as now, so that nothing stays longer
			c.Seen = min(c.Seen, nowMs)
			if old, known := best[c.PeerID]; nowMs-c.Seen <= uint64(keep/time.Millisecond) && (!known || c.Seen > old.Seen) {
				best[c.PeerID] = c
			}
		}
	}
	take(table, DHTCacheFresh)
	take(before, DHTCacheKeep)
	out := []DHTCached{}
	for _, c := range best {
		out = append(out, c)
	}
	slices.SortFunc(out, func(a, b DHTCached) int {
		return cmp.Or(cmp.Compare(b.Seen, a.Seen), cmp.Compare(a.PeerID, b.PeerID))
	})
	return out[:min(len(out), DHTCacheMax)]
}

// EncodeDHTCache returns [* [peer-id, ip, port, seen]] as CBOR.
func EncodeDHTCache(list []DHTCached) ([]byte, error) {
	out := []any{}
	for _, c := range list {
		out = append(out, []any{[]byte(c.PeerID), []byte(c.IP), uint64(c.Port), c.Seen})
	}
	return EncodeValue(out)
}

// DecodeDHTCache reads the form of EncodeDHTCache; anything else is an error.
func DecodeDHTCache(b []byte) ([]DHTCached, error) {
	bad := errors.New("alligator: invalid dht.cache")
	v, err := DecodeValue(b)
	if err != nil {
		return nil, err
	}
	list, ok := v.([]any)
	if !ok {
		return nil, bad
	}
	out := []DHTCached{}
	for _, x := range list {
		c, ok := x.([]any)
		if !ok || len(c) != 4 {
			return nil, bad
		}
		peer, ok1 := c[0].([]byte)
		ip, ok2 := c[1].([]byte)
		port, ok3 := c[2].(uint64)
		seen, ok4 := c[3].(uint64)
		if !ok1 || !ok2 || !ok3 || !ok4 || (len(ip) != net.IPv4len && len(ip) != net.IPv6len) || port == 0 || port > 65535 {
			return nil, bad
		}
		id, err := ParsePeerID(peer)
		if err != nil {
			return nil, err
		}
		out = append(out, DHTCached{PeerID: id, IP: ip, Port: uint16(port), Seen: seen})
	}
	return out, nil
}

// LoadDHTCache reads the file; missing or broken = no contacts.
func LoadDHTCache(file string, nowMs uint64) []DHTCached {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	list, err := DecodeDHTCache(b)
	if err != nil {
		return nil
	}
	return DHTCacheMerge(nil, list, nowMs)
}

// SaveDHTCache writes the file atomically; without contacts there is none.
func SaveDHTCache(file string, list []DHTCached) error {
	if len(list) == 0 {
		if err := os.Remove(file); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return nil
	}
	b, err := EncodeDHTCache(list)
	if err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", b, 0o600); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}
