package alligator

// The entry of a node in the Mainline DHT (SPEC 2.5, PLANUNG DH22): the packet of pkarr with the
// encrypted ticket, signed as BEP 44 wants it, under a key that changes every day and that only who
// knows appKey and peer ID can compute. The target is SHA-1(m-key).
//
// The packet is filled up to one of two sizes: otherwise its length would tell strangers which
// entries of two days belong together. Same as js/src/mainline-entry.ts and
// rust/src/mainline_entry.rs, checked with vectors/mainline.json.

import (
	"bytes"
	"crypto/sha1"
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
)

// MainlineSizes are the sizes of the packet in an own entry; the smallest one that fits. BEP 44
// wants less than 1000 bytes with the length in front.
var MainlineSizes = []int{512, 995}

// mainlineFillHead: name (root), type, class, TTL and length of the record that fills the packet up.
const mainlineFillHead = 11

// ErrMainlineSize: too many addresses for an entry in the Mainline DHT.
var ErrMainlineSize = errors.New("alligator: entry for the Mainline DHT too large")

// MainlineKey is the key of a peer in Mainline on this day (m-key), for whoever knows the network
// key.
func MainlineKey(kNet []byte, peer PeerID, day uint32) ([]byte, error) {
	return BlindPublicKey(PeerIDEd25519(peer), MainlineBlindFactor(kNet, peer, day))
}

// MainlineTarget is where an entry is stored: SHA-1(m-key).
func MainlineTarget(mKey []byte) []byte {
	h := sha1.Sum(mKey)
	return h[:]
}

// fillMainlinePacket fills a DNS packet up to the next of MainlineSizes with a TXT record of zeros
// without a name, which every reader passes over.
func fillMainlinePacket(packet []byte) ([]byte, error) {
	i := slices.IndexFunc(MainlineSizes, func(n int) bool { return len(packet)+mainlineFillHead+1 <= n })
	if i < 0 {
		return nil, fmt.Errorf("%w (%d bytes)", ErrMainlineSize, len(packet))
	}
	out := make([]byte, MainlineSizes[i])
	at := copy(out, packet)
	binary.BigEndian.PutUint16(out[10:], 1) // one additional record
	binary.BigEndian.PutUint16(out[at+1:], DNSTypeTXT)
	binary.BigEndian.PutUint16(out[at+3:], dnsClassIN)
	binary.BigEndian.PutUint16(out[at+9:], uint16(len(out)-at-mainlineFillHead))
	for at += mainlineFillHead; at < len(out); at += 256 {
		out[at] = byte(min(255, len(out)-at-1))
	}
	return out, nil
}

// MainlineFits: do these addresses fit into an entry? Its size depends on nothing but them, so that
// nobody has to search first.
func MainlineFits(peer PeerID, kNet []byte, addrs [][]byte) bool {
	packet, err := pkarrPacket(Z32Encode(make([]byte, 32)), peer, kNet, addrs, make([]byte, 12))
	if err == nil {
		_, err = fillMainlinePacket(packet)
	}
	return err == nil
}

// CreateMainlineEntry returns the own entry for a day. seq is the time in µs as with pkarr, nonce
// 12 random bytes; the caller picks only public addresses. ErrMainlineSize if they do not fit (MainlineFits).
func CreateMainlineEntry(id Identity, kNet []byte, addrs [][]byte, seq uint64, day uint32, nonce []byte) (MainlineEntry, error) {
	return createBlindedEntry(&id, kNet, MainlineBlindFactor(kNet, id.PeerID, day), addrs, seq, nonce)
}

// createBlindedEntry is the own entry under the key with the blinding factor h; also for the pkarr
// relays (pkarr_relay.go).
func createBlindedEntry(id *Identity, kNet, h []byte, addrs [][]byte, seq uint64, nonce []byte) (MainlineEntry, error) {
	key, err := NewBlindedKey(id.Seed[:], h)
	if err != nil {
		return MainlineEntry{}, err
	}
	packet, err := pkarrPacket(Z32Encode(key.PublicKey[:]), id.PeerID, kNet, addrs, nonce)
	if err != nil {
		return MainlineEntry{}, err
	}
	v, err := fillMainlinePacket(packet)
	if err != nil {
		return MainlineEntry{}, err
	}
	sig, err := SignBlinded(key, PkarrSignable(seq, v))
	if err != nil {
		return MainlineEntry{}, err
	}
	return MainlineEntry{K: key.PublicKey[:], Seq: seq, Sig: sig, V: v}, nil
}

// OpenMainlineEntry checks and opens an entry that somebody returned for the key mKey of peer
// (MainlineKey). Errors (same order in all languages): key, signature, future (more than 5 min
// ahead), then as with pkarr dns, txt, decrypt, ticket; the ticket in it must name peer. The caller
// filters the addresses like foreign ones (SPEC 2).
func OpenMainlineEntry(e MainlineEntry, mKey []byte, peer PeerID, kNet []byte, nowMs uint64) ([][]byte, string) {
	switch {
	case !bytes.Equal(e.K, mKey):
		return nil, "key"
	case !VerifyEd25519(e.Sig, PkarrSignable(e.Seq, e.V), e.K):
		return nil, "signature"
	case e.Seq > nowMs*1000+PkarrMaxFutureUs:
		return nil, "future"
	}
	return openPkarrPacket(e.V, Z32Encode(e.K), peer, kNet)
}
