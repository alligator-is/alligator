package alligator

// mainline.cache in the node folder (SPEC 2.5, 11.4, PLANUNG DH23): the nodes of the Mainline DHT
// that answered last, as start contacts after a restart. Rules and form are those of dht.cache
// (dht_cache.go), with the ID of the node in PeerID and only IPv4. Same as js/src/mainline-cache.ts
// and rust/src/mainline_cache.rs, checked with vectors/mainline.json.

import (
	"errors"
	"net"
	"os"
)

// DecodeMainlineCache reads [* [id, ip, port, seen]] (written by EncodeDHTCache); anything else is
// an error.
func DecodeMainlineCache(b []byte) ([]DHTCached, error) {
	bad := errors.New("alligator: invalid mainline.cache")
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
		id, ok1 := c[0].([]byte)
		ip, ok2 := c[1].([]byte)
		port, ok3 := c[2].(uint64)
		seen, ok4 := c[3].(uint64)
		if !ok1 || !ok2 || !ok3 || !ok4 || len(id) != MainlineIDLength || len(ip) != net.IPv4len || port == 0 || port > 65535 {
			return nil, bad
		}
		out = append(out, DHTCached{PeerID: PeerID(id), IP: ip, Port: uint16(port), Seen: seen})
	}
	return out, nil
}

// LoadMainlineCache reads the file; missing or broken = no contacts.
func LoadMainlineCache(file string, nowMs uint64) []DHTCached {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	list, err := DecodeMainlineCache(b)
	if err != nil {
		return nil
	}
	return DHTCacheMerge(nil, list, nowMs)
}
