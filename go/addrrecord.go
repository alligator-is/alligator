package alligator

// Address record (SPEC 2): COSE_Sign1 with Ed25519 over [peer-id, seq, [* multiaddr], ttl,
// ? static-ek], external_aad "alligator/2 addr"; verification, creation and store with
// "highest seq wins". Same behaviour as js/src/addrrecord.ts and
// rust/src/addrrecord.rs (vectors/address-record.json).

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"sync"
)

const (
	// MaxRecordAddrs: a record has at most this many addresses.
	MaxRecordAddrs = 16
	// MaxRecordLen: size of a record without static-ek in bytes.
	MaxRecordLen = 1024
	// MaxRecordTTL: longest validity in seconds (7 days).
	MaxRecordTTL = 7 * 24 * 3600
	// MaxRecordFutureMs: seq may lie this far in the future.
	MaxRecordFutureMs = 5 * 60 * 1000
	// DefaultAddressBookSize: entries in the store until the oldest one gives way.
	DefaultAddressBookSize = 10_000
	maxSafeInt             = 1<<53 - 1
)

var (
	addrAAD = []byte("alligator/2 addr")
	// ErrAddressRecord: record invalid.
	ErrAddressRecord = errors.New("alligator: invalid address record")
	// staticEKOverhead: static-ek as CBOR bstr (head 0x59 + 2 bytes length + 1184 bytes).
	staticEKOverhead = 3 + 1184
)

// AddressRecord is the verified payload of a record.
type AddressRecord struct {
	PeerID   PeerID
	Seq      uint64
	Addrs    [][]byte
	TTL      uint64
	StaticEK []byte // only profile pq, optional
}

// CreateAddressRecord signs a record with the identity (seq = nowMs). In profile pq
// it optionally contains the static ML-KEM key.
func CreateAddressRecord(id Identity, addrs [][]byte, ttl, nowMs uint64, withStaticEK bool) ([]byte, error) {
	list := make([]any, len(addrs))
	for i, a := range addrs {
		list[i] = a
	}
	p := []any{[]byte(id.PeerID), nowMs, list, ttl}
	if withStaticEK {
		if id.MLKEM == nil {
			return nil, ErrStaticKeyProfile
		}
		p = append(p, id.MLKEM.EncapsulationKey().Bytes())
	}
	payload, err := EncodeValue(p)
	if err != nil {
		return nil, err
	}
	rec, err := signAddressRecord(id.Ed25519, payload)
	if err != nil {
		return nil, err
	}
	if _, err := ParseAddressRecord(rec); err != nil {
		return nil, err
	}
	return rec, nil
}

func signAddressRecord(key ed25519.PrivateKey, payload []byte) ([]byte, error) {
	tbs, err := EncodeValue([]any{"Signature1", hdrEdDSA, addrAAD, payload})
	if err != nil {
		return nil, err
	}
	return EncodeValue([]any{hdrEdDSA, map[any]any{}, payload, ed25519.Sign(key, tbs)})
}

// ParseAddressRecord checks a record strictly according to SPEC 2, without time: COSE structure,
// canonical encoding, signature with the key from the peer ID, addresses, ttl,
// size and in profile pq the static-ek against the peer ID.
func ParseAddressRecord(rec []byte) (AddressRecord, error) {
	bad := ErrAddressRecord
	v, err := DecodeValue(rec)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 4 || !emptyMap(a[1]) {
		return AddressRecord{}, bad
	}
	prot, ok1 := a[0].([]byte)
	payload, ok2 := a[2].([]byte)
	sig, ok3 := a[3].([]byte)
	if !ok1 || !ok2 || !ok3 || !bytes.Equal(prot, hdrEdDSA) || len(sig) != ed25519.SignatureSize {
		return AddressRecord{}, bad
	}
	pv, err := DecodeValue(payload)
	p, ok := pv.([]any)
	if err != nil || !ok || (len(p) != 4 && len(p) != 5) {
		return AddressRecord{}, bad
	}
	pid, ok1 := p[0].([]byte)
	seq, ok2 := p[1].(uint64)
	list, ok3 := p[2].([]any)
	ttl, ok4 := p[3].(uint64)
	if !ok1 || !ok2 || !ok3 || !ok4 || seq > maxSafeInt || ttl < 1 || ttl > MaxRecordTTL || len(list) > MaxRecordAddrs {
		return AddressRecord{}, bad
	}
	peer, err := ParsePeerID(pid)
	if err != nil {
		return AddressRecord{}, bad
	}
	r := AddressRecord{PeerID: peer, Seq: seq, TTL: ttl, Addrs: make([][]byte, len(list))}
	for i, x := range list {
		b, ok := x.([]byte)
		if !ok {
			return AddressRecord{}, bad
		}
		if err := CheckPeerAddr(b); err != nil {
			return AddressRecord{}, bad
		}
		r.Addrs[i] = b
	}
	size := len(rec)
	if len(p) == 5 {
		ek, ok := p[4].([]byte)
		if !ok || VerifyStaticKey(peer, ek) != nil {
			return AddressRecord{}, bad
		}
		r.StaticEK = ek
		size -= staticEKOverhead
	}
	if size > MaxRecordLen {
		return AddressRecord{}, bad
	}
	tbs, err := EncodeValue([]any{"Signature1", prot, addrAAD, payload})
	if err != nil || !ed25519.Verify(PeerIDEd25519(peer), tbs, sig) {
		return AddressRecord{}, bad
	}
	return r, nil
}

// RecordExpired: the record is valid up to and including seq + ttl·1000 (Unix time in ms).
func RecordExpired(r AddressRecord, nowMs uint64) bool {
	return nowMs > r.Seq+r.TTL*1000
}

// Results of PutAddressRecord.
const (
	RecordOK            = "ok"      // accepted
	RecordKnown         = "known"   // exactly this record is already stored
	RecordOld           = "old"     // seq not greater than in the stored record
	RecordExpiredResult = "expired" // expired
	RecordFuture        = "future"  // seq more than 5 min in the future
	RecordInvalid       = "invalid" // ParseAddressRecord fails
)

type bookEntry struct {
	rec []byte
	r   AddressRecord
}

// AddressBook stores per peer ID the record with the highest seq.
type AddressBook struct {
	mu      sync.Mutex
	max     int
	entries map[string]bookEntry
}

// NewAddressBook creates a store; max ≤ 0 means DefaultAddressBookSize.
func NewAddressBook(max int) *AddressBook {
	if max <= 0 {
		max = DefaultAddressBookSize
	}
	return &AddressBook{max: max, entries: map[string]bookEntry{}}
}

// PutAddressRecord checks a record and accepts it if seq is greater than in the
// stored one. If the store is full, the entry that expires earliest gives way.
func PutAddressRecord(b *AddressBook, rec []byte, nowMs uint64) (AddressRecord, string) {
	return putAddressRecordOf(b, rec, nowMs, nil)
}

// putAddressRecordOf is PutAddressRecord; with peer only a record of this peer is right, any other is
// invalid.
func putAddressRecordOf(b *AddressBook, rec []byte, nowMs uint64, peer *PeerID) (AddressRecord, string) {
	r, err := ParseAddressRecord(rec)
	if err != nil || peer != nil && r.PeerID != *peer {
		return AddressRecord{}, RecordInvalid
	}
	if r.Seq > nowMs+MaxRecordFutureMs {
		return r, RecordFuture
	}
	if RecordExpired(r, nowMs) {
		return r, RecordExpiredResult
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	k := hex.EncodeToString([]byte(r.PeerID))
	if old, ok := b.entries[k]; ok {
		if bytes.Equal(old.rec, rec) {
			return r, RecordKnown
		}
		if r.Seq <= old.r.Seq {
			return r, RecordOld
		}
	} else if len(b.entries) >= b.max {
		var victim string
		var until uint64
		for kk, e := range b.entries {
			if u := e.r.Seq + e.r.TTL*1000; victim == "" || u < until || (u == until && kk < victim) {
				victim, until = kk, u
			}
		}
		delete(b.entries, victim)
	}
	b.entries[k] = bookEntry{bytes.Clone(rec), r}
	return r, RecordOK
}

// GetAddressRecord returns the stored record of a peer ID while it is valid.
func GetAddressRecord(b *AddressBook, peer PeerID, nowMs uint64) ([]byte, AddressRecord, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	k := hex.EncodeToString([]byte(peer))
	e, ok := b.entries[k]
	if !ok {
		return nil, AddressRecord{}, false
	}
	if RecordExpired(e.r, nowMs) {
		delete(b.entries, k)
		return nil, AddressRecord{}, false
	}
	return e.rec, e.r, true
}

// ForgetAddressRecord removes the record of a peer (deletion, 13.4); false if there was none.
func ForgetAddressRecord(b *AddressBook, peer PeerID) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	key := hex.EncodeToString([]byte(peer))
	_, ok := b.entries[key]
	delete(b.entries, key)
	return ok
}
