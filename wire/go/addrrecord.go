package wire

// Adress-Record (SPEC 2): COSE_Sign1 mit Ed25519 über [peer-id, seq, [* multiaddr], ttl,
// ? static-ek], external_aad "alligator-wire/2 addr"; Prüfung, Erzeugung und Speicher mit
// „höchste seq gewinnt“. Gleiches Verhalten wie js/src/addrrecord.ts und
// rust/src/addrrecord.rs (vectors/address-record.json).

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"sync"
)

const (
	// MaxRecordAddrs: höchstens so viele Adressen hat ein Record.
	MaxRecordAddrs = 16
	// MaxRecordLen: Größe eines Records ohne static-ek in Byte.
	MaxRecordLen = 1024
	// MaxRecordTTL: längste Gültigkeit in Sekunden (7 Tage).
	MaxRecordTTL = 7 * 24 * 3600
	// MaxRecordFutureMs: so weit darf seq in der Zukunft liegen.
	MaxRecordFutureMs = 5 * 60 * 1000
	// DefaultAddressBookSize: Einträge im Speicher, bis der älteste weicht.
	DefaultAddressBookSize = 10_000
	maxSafeInt             = 1<<53 - 1
)

var (
	addrAAD = []byte("alligator-wire/2 addr")
	// ErrAddressRecord: Record ungültig.
	ErrAddressRecord = errors.New("wire: Adress-Record ungültig")
	// staticEKOverhead: static-ek als CBOR-bstr (Kopf 0x59 + 2 Byte Länge + 1184 Byte).
	staticEKOverhead = 3 + 1184
)

// AddressRecord ist die geprüfte Payload eines Records.
type AddressRecord struct {
	PeerID   PeerID
	Seq      uint64
	Addrs    [][]byte
	TTL      uint64
	StaticEK []byte // nur Profil pq, optional
}

// CreateAddressRecord signiert einen Record mit der Identität (seq = nowMs). Im Profil pq
// enthält er auf Wunsch den statischen ML-KEM-Schlüssel.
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

// ParseAddressRecord prüft einen Record streng nach SPEC 2, ohne Zeit: COSE-Aufbau,
// kanonische Codierung, Signatur mit dem Schlüssel aus der Peer-ID, Adressen, ttl,
// Größe und im Profil pq den static-ek gegen die Peer-ID.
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
		if _, err := MultiaddrComponents(b); err != nil {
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

// RecordExpired: Der Record gilt bis seq + ttl·1000 (Unix-Zeit in ms) einschließlich.
func RecordExpired(r AddressRecord, nowMs uint64) bool {
	return nowMs > r.Seq+r.TTL*1000
}

// Ergebnisse von PutAddressRecord.
const (
	RecordOK            = "ok"      // übernommen
	RecordKnown         = "known"   // genau dieser Record ist schon gespeichert
	RecordOld           = "old"     // seq nicht größer als beim gespeicherten Record
	RecordExpiredResult = "expired" // abgelaufen
	RecordFuture        = "future"  // seq mehr als 5 min in der Zukunft
	RecordInvalid       = "invalid" // ParseAddressRecord scheitert
)

type bookEntry struct {
	rec []byte
	r   AddressRecord
}

// AddressBook speichert pro Peer-ID den Record mit der höchsten seq.
type AddressBook struct {
	mu      sync.Mutex
	max     int
	entries map[string]bookEntry
}

// NewAddressBook legt einen Speicher an; max ≤ 0 heißt DefaultAddressBookSize.
func NewAddressBook(max int) *AddressBook {
	if max <= 0 {
		max = DefaultAddressBookSize
	}
	return &AddressBook{max: max, entries: map[string]bookEntry{}}
}

// PutAddressRecord prüft einen Record und übernimmt ihn, wenn seq größer ist als beim
// gespeicherten. Ist der Speicher voll, weicht der Eintrag, der am frühesten abläuft.
func PutAddressRecord(b *AddressBook, rec []byte, nowMs uint64) (AddressRecord, string) {
	r, err := ParseAddressRecord(rec)
	if err != nil {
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

// GetAddressRecord gibt den gespeicherten Record einer Peer-ID, solange er gilt.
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
