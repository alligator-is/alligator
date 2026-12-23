package alligator

// Keys and entries of the own DHT (SPEC 2.1, PLANUNG DH4, DH7, DH8): everything derived from the
// network key, and the entry that carries the encrypted address record of a peer, signed with
// its blinded key of the day. No network. Same behaviour as js/src/dht-entry.ts and
// rust/src/dht_entry.rs (vectors/dht.json).

import (
	"bytes"
	"crypto/ed25519"
	"encoding/binary"
	"errors"

	"golang.org/x/crypto/blake2s"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	// DHTMaxRecordLen: an address record in the DHT has at most this many bytes.
	DHTMaxRecordLen = 768
	// DHTSealedRecordLen is the length of ct in every entry: nonce, length, record padded to
	// DHTMaxRecordLen, tag. One length for all, so that it says nothing about the owner.
	DHTSealedRecordLen = chacha20poly1305.NonceSize + 2 + DHTMaxRecordLen + chacha20poly1305.Overhead
	// DHTDayGraceMs: an entry is valid at most this long after the end of its day.
	DHTDayGraceMs = 3_600_000
	dhtDayMs      = 86_400_000
)

var (
	dhtTargetLabel = []byte("alligator/2 dht key")
	dhtEntryLabel  = []byte("alligator/2 dht entry")
	// ErrDHTEntry: bytes that are not a dht-entry (SPEC 2.1), or an entry that cannot be made.
	ErrDHTEntry = errors.New("alligator: invalid dht entry")
)

// DHTPacketKey is k_dht = BLAKE2s-256(key = k_net, "dht"), the key of every packet.
func DHTPacketKey(kNet []byte) []byte { return blake2sKeyed(kNet, []byte("dht")) }

// DHTNodeID is the place of a server in the DHT: BLAKE2s-256(key = k_net, "dht node" ‖ peer-id).
func DHTNodeID(kNet []byte, peer PeerID) []byte {
	return blake2sKeyed(kNet, []byte("dht node"), []byte(peer))
}

// DHTRecordKey is k_rec = BLAKE2s-256(key = k_net, "dht rec" ‖ peer-id ‖ uint32be(day)): only
// who knows appKey and peer ID can read the record of a peer.
func DHTRecordKey(kNet []byte, peer PeerID, day uint32) []byte {
	return blake2sKeyed(kNet, []byte("dht rec"), []byte(peer), binary.BigEndian.AppendUint32(nil, day))
}

// DHTBlindKey is the blinded key of a peer for a day, [h]A with h = DHTBlindFactor.
func DHTBlindKey(kNet []byte, peer PeerID, day uint32) ([]byte, error) {
	return BlindPublicKey(PeerIDEd25519(peer), DHTBlindFactor(kNet, peer, day))
}

// DHTTarget is the place of an entry: BLAKE2s-256("alligator/2 dht key" ‖ blind-key).
func DHTTarget(blindKey []byte) []byte {
	h := blake2s.Sum256(append(bytes.Clone(dhtTargetLabel), blindKey...))
	return h[:]
}

// DHTEntry is a dht-entry: [blind-key, seq, exp, ct, sig]. Whoever stores it learns neither
// whose it is nor what it says.
type DHTEntry struct {
	BlindKey []byte // 32 bytes
	Seq      uint64 // seq of the record in it, Unix time in ms
	Exp      uint64 // the last moment at which it is valid, Unix time in ms
	CT       []byte // DHTSealedRecordLen bytes: nonce ‖ sealed record
	Sig      []byte // 64 bytes, under BlindKey
}

func (e DHTEntry) value() []any { return []any{e.BlindKey, e.Seq, e.Exp, e.CT, e.Sig} }

// EncodeDHTEntry returns the bytes of an entry.
func EncodeDHTEntry(e DHTEntry) ([]byte, error) { return EncodeValue(e.value()) }

// dhtEntryOf checks the form of a decoded dht-entry, not the signature.
func dhtEntryOf(v any) (DHTEntry, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 5 {
		return DHTEntry{}, false
	}
	key, ok1 := a[0].([]byte)
	seq, ok2 := a[1].(uint64)
	exp, ok3 := a[2].(uint64)
	ct, ok4 := a[3].([]byte)
	sig, ok5 := a[4].([]byte)
	ok = ok1 && ok2 && ok3 && ok4 && ok5 && len(key) == 32 && seq <= maxSafeInt && exp <= maxSafeInt &&
		len(ct) == DHTSealedRecordLen && len(sig) == ed25519.SignatureSize
	return DHTEntry{key, seq, exp, ct, sig}, ok
}

// DecodeDHTEntry reads an entry strictly: deterministic CBOR, exact lengths, nothing after it.
// It does not check the signature (VerifyDHTEntry).
func DecodeDHTEntry(b []byte) (DHTEntry, error) {
	v, err := DecodeValue(b)
	if err != nil {
		return DHTEntry{}, ErrDHTEntry
	}
	e, ok := dhtEntryOf(v)
	if !ok {
		return DHTEntry{}, ErrDHTEntry
	}
	return e, nil
}

// dhtEntryTBS is what the blinded key signs.
func dhtEntryTBS(e DHTEntry) ([]byte, error) {
	b, err := EncodeValue(e.value()[:4])
	return append(bytes.Clone(dhtEntryLabel), b...), err
}

// VerifyDHTEntry checks the signature under the blinded key in the entry (strictly, SPEC 1).
// A server that stores entries can check no more than that.
func VerifyDHTEntry(e DHTEntry) bool {
	tbs, err := dhtEntryTBS(e)
	return err == nil && VerifyEd25519(e.Sig, tbs, e.BlindKey)
}

func dhtDayEndMs(day uint32) uint64 { return (uint64(day) + 1) * dhtDayMs }

// CreateDHTEntry makes the entry of the identity for a day: a new address record (seq = nowMs)
// without static-ek, sealed and signed with the blinded key. Later addresses that do not fit
// into DHTMaxRecordLen are left out. exp is the end of the record, at most an hour after the end
// of the day. nonce: 12 random bytes. The entries for two days need two calls with different
// nowMs: the same seq would show that they belong together.
func CreateDHTEntry(id Identity, kNet []byte, addrs [][]byte, ttl, nowMs uint64, day uint32, nonce []byte) (DHTEntry, error) {
	if len(nonce) != chacha20poly1305.NonceSize {
		return DHTEntry{}, ErrDHTEntry
	}
	for _, a := range addrs {
		if err := CheckPeerAddr(a); err != nil {
			return DHTEntry{}, err
		}
	}
	addrs = addrs[:min(len(addrs), MaxRecordAddrs)]
	rec, err := CreateAddressRecord(id, addrs, ttl, nowMs, false)
	for len(addrs) > 0 && (err != nil || len(rec) > DHTMaxRecordLen) {
		addrs = addrs[:len(addrs)-1]
		rec, err = CreateAddressRecord(id, addrs, ttl, nowMs, false)
	}
	if err != nil {
		return DHTEntry{}, err
	}
	e := DHTEntry{Seq: nowMs, Exp: min(nowMs+ttl*1000, dhtDayEndMs(day)+DHTDayGraceMs)}
	if e.Exp < nowMs {
		return DHTEntry{}, ErrDHTEntry // the day is over
	}
	return SealDHTEntry(id.Seed[:], kNet, id.PeerID, day, e.Seq, e.Exp, rec, nonce)
}

// SealDHTEntry encrypts a record and signs the entry as given, without checking either: the
// lower half of CreateDHTEntry, for tests and vectors.
func SealDHTEntry(seed, kNet []byte, peer PeerID, day uint32, seq, exp uint64, record, nonce []byte) (DHTEntry, error) {
	if len(record) > DHTMaxRecordLen || len(nonce) != chacha20poly1305.NonceSize {
		return DHTEntry{}, ErrDHTEntry
	}
	k, err := NewBlindedKey(seed, DHTBlindFactor(kNet, peer, day))
	if err != nil {
		return DHTEntry{}, err
	}
	aead, err := chacha20poly1305.New(DHTRecordKey(kNet, peer, day))
	if err != nil {
		return DHTEntry{}, err
	}
	e := DHTEntry{BlindKey: k.PublicKey[:], Seq: seq, Exp: exp}
	e.CT = aead.Seal(bytes.Clone(nonce), nonce, dhtPad(record, 2+DHTMaxRecordLen), nil)
	tbs, err := dhtEntryTBS(e)
	if err != nil {
		return DHTEntry{}, err
	}
	e.Sig, err = SignBlinded(k, tbs)
	return e, err
}

// dhtPad is uint16be(len(b)) ‖ b ‖ zero bytes, size bytes in all.
func dhtPad(b []byte, size int) []byte {
	out := make([]byte, size)
	binary.BigEndian.PutUint16(out, uint16(len(b)))
	copy(out[2:], b)
	return out
}

// dhtUnpad takes b out of dhtPad(b); false if the length does not fit or the rest is not zero.
func dhtUnpad(p []byte) ([]byte, bool) {
	if len(p) < 2 {
		return nil, false
	}
	n := int(binary.BigEndian.Uint16(p))
	if n > len(p)-2 {
		return nil, false
	}
	for _, x := range p[2+n:] {
		if x != 0 {
			return nil, false
		}
	}
	return p[2 : 2+n], true
}

// OpenDHTEntry checks an entry found for a peer and a day and opens its record. The second result
// is "" or why it is rejected, by the first check that fails (same order in all languages):
// key (blind-key of another peer or day), signature, future (seq more than 5 min ahead), expired,
// exp (later than an hour after the day), decrypt, record (SPEC 2, of this peer, without
// static-ek), seq (not that of the record), exp (later than the end of the record). The caller
// filters the addresses like foreign addresses (SPEC 2).
func OpenDHTEntry(e DHTEntry, kNet []byte, peer PeerID, day uint32, nowMs uint64) ([]byte, string) {
	key, err := DHTBlindKey(kNet, peer, day)
	if err != nil || !bytes.Equal(key, e.BlindKey) {
		return nil, "key"
	}
	if !VerifyDHTEntry(e) {
		return nil, "signature"
	}
	if e.Seq > nowMs+MaxRecordFutureMs {
		return nil, RecordFuture
	}
	if nowMs > e.Exp {
		return nil, RecordExpiredResult
	}
	if e.Exp > dhtDayEndMs(day)+DHTDayGraceMs {
		return nil, "exp"
	}
	aead, err := chacha20poly1305.New(DHTRecordKey(kNet, peer, day))
	if err != nil || len(e.CT) != DHTSealedRecordLen {
		return nil, "decrypt"
	}
	plain, err := aead.Open(nil, e.CT[:chacha20poly1305.NonceSize], e.CT[chacha20poly1305.NonceSize:], nil)
	if err != nil {
		return nil, "decrypt"
	}
	rec, ok := dhtUnpad(plain)
	if !ok {
		return nil, "decrypt"
	}
	r, err := ParseAddressRecord(rec)
	if err != nil || r.PeerID != peer || r.StaticEK != nil {
		return nil, "record"
	}
	if r.Seq != e.Seq {
		return nil, "seq"
	}
	if e.Exp > r.Seq+r.TTL*1000 {
		return nil, "exp"
	}
	return rec, ""
}
