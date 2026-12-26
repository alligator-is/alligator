package alligator

// Renewing the network key (SPEC 2.6): signed renewals; the ring of keys a node knows is in
// renewals_ring.go, who is excluded in renewals_marks.go, the file renewals.key in renewals_file.go.
// Functions without network; same behaviour as js/src/renewals.ts and rust/src/renewals.rs
// (vectors/renewal.json, renewal-pq.json).

import (
	"bytes"
	"cmp"
	"crypto/rand"
	"errors"
	"slices"
	"time"

	"golang.org/x/crypto/blake2s"
)

const (
	// RenewalSpread is the time between a renewal and the switch, in which the new key spreads.
	RenewalSpread = 7 * 24 * time.Hour
	// RenewalFast is the same after a theft.
	RenewalFast = time.Hour
	// RenewalGrace: so long after the switch the old key still opens the handshake.
	RenewalGrace = 90 * 24 * time.Hour
	// MaxRenewalWait is the longest time between a renewal and its switch.
	MaxRenewalWait = 30 * 24 * time.Hour
	// MaxRenewalFuture: the time of a renewal may lie this far in the future, as for an address
	// record.
	MaxRenewalFuture = 5 * time.Minute
	// MaxRenewalKeys: keys in one renewal, the new one included.
	MaxRenewalKeys = 16
	// MaxRenewalMarks: excluded and readmitted peers in one renewal; beyond that the oldest are
	// left out.
	MaxRenewalMarks = 1000
	// RenewalMarkKeep: so long an excluded peer stays in new renewals.
	RenewalMarkKeep = 365 * 24 * time.Hour
	// MaxRenewals: renewals a node keeps; beyond that the one on whose word most of them are here gives
	// up one.
	MaxRenewals = 16
	// MaxLeftMarks: exclusions a node keeps from renewals that are gone, all together; beyond that
	// everybody may keep equally many.
	MaxLeftMarks = 16_000
	// MaxRenewalPath: through so many peers one after the other a renewal is taken on their word.
	MaxRenewalPath = 16
	// RenewalsFile is the name of the file next to node.json.
	RenewalsFile = "renewals.key"
)

const renewalFuture = "the last renewal is from the future: a clock is wrong"

var (
	renewAAD = []byte("alligator/2 renew")
	// ErrRenewal: a renewal whose form or signature is wrong.
	ErrRenewal = errors.New("alligator: invalid renewal")
	// ErrRenewalFuture: the ring names a renewal more than MaxRenewalFuture ahead, so nobody would take a
	// new one now.
	ErrRenewalFuture = errors.New("alligator: " + renewalFuture)
	// ErrRenewalsFile: a broken renewals.key.
	ErrRenewalsFile = errors.New("alligator: invalid renewals.key")
)

// RenewalKey is a key in a renewal: its ID, when it was made (Unix time in ms) and from when on
// it applies.
type RenewalKey struct {
	ID        []byte
	Seq, From uint64
}

// RenewalMark is an excluded (Out) or readmitted peer or root, as a hash, and since when (Unix
// time in ms). Own: the signer has said so itself, perhaps before somebody else did; otherwise it has
// copied it. Readmissions are always its own.
type RenewalMark struct {
	Who      []byte
	At       uint64
	Out, Own bool
}

// Renewal is the payload of a renewal: who signed it and when (Unix time in ms), the keys
// (newest first) and the marks.
type Renewal struct {
	Signer []byte
	At     uint64
	Keys   []RenewalKey
	Marks  []RenewalMark
}

// RenewalEntry is a signed renewal with what others need to check it: the token of its signer
// and the ML-DSA key of a pq root (nil if there is none).
type RenewalEntry struct {
	Note      []byte
	Token     *TokenBundle
	RootPQKey []byte
}

// KnownRenewal is a renewal the node has taken over. By: the node does not know its signer itself, it
// relies on these peers that handed it over one after the other (as in RenewalMarkOf, the last one
// first).
type KnownRenewal struct {
	Renewal Renewal
	Entry   RenewalEntry
	By      [][]byte
}

// RenewalTrust is why a renewal counts: because of its signer, or on the word of the peers By. What the
// peers or roots Firm have signed stays, whoever excludes them: the node itself, or the roots its
// settings name.
type RenewalTrust struct{ By, Firm [][]byte }

// LeftMarks are exclusions from renewals the ring no longer has: they stay, whatever becomes of the one
// who said them. By: on whose word they were here, the last peer that handed the renewal over or else its
// signer, as in RenewalMarkOf. Not always the signer: a thief can invent as many as it wants. Out is true
// in each of the marks.
type LeftMarks struct {
	By    []byte
	Marks []RenewalMark
}

// HeldKey is a key the node has got from others, and since when by its own clock (Unix time in ms).
type HeldKey struct {
	Key   string
	Since uint64
}

// KeyRing is what a node knows about the keys of its network: the appKey of its settings, the
// renewals, their keys (by ID in hex) and what is left of other renewals. Last is the key in use, if no
// renewal names it any more and none of the named ones applies yet or still; otherwise nil. Plain data
// without a lock: the caller guards it.
type KeyRing struct {
	Start    string
	Renewals []KnownRenewal
	Keys     map[string]HeldKey
	Left     []LeftMarks
	Last     *RenewalKey
}

// RenewalSigner signs a renewal: a root, or a node with its own key and, if it needs one, its
// token for the right. With Root the other fields do not count.
type RenewalSigner struct {
	Root     *RootKey
	Identity *Identity
	Token    *TokenBundle
}

func shortHash(label string, data []byte) []byte {
	h, _ := blake2s.New256([]byte(label))
	h.Write(data)
	return h.Sum(nil)[:16]
}

// AppKeyID is the ID of an appKey in a renewal: the first 16 bytes of
// BLAKE2s-256(key = "alligator/2 key id", appKey).
func AppKeyID(appKey string) []byte { return shortHash("alligator/2 key id", []byte(appKey)) }

// RenewalMarkOf is what a renewal says about a peer or root: the first 16 bytes of
// BLAKE2s-256(key = "alligator/2 out", id).
func RenewalMarkOf(id []byte) []byte { return shortHash("alligator/2 out", id) }

// RenewalID is the ID of a renewal in node.key.sync: the first 16 bytes of
// BLAKE2s-256(key = "alligator/2 renewal id", note).
func RenewalID(note []byte) []byte { return shortHash("alligator/2 renewal id", note) }

// NewAppKey returns a new random appKey: 16 bytes as base32, 26 characters.
func NewAppKey() string {
	b := make([]byte, 16)
	rand.Read(b) // never fails (crypto/rand)
	return base32Lower(b)
}

// durationMs is a duration in ms, as the times in a renewal.
func durationMs(d time.Duration) uint64 { return uint64(d / time.Millisecond) }

// ---- Signed form ----

func renewalPayload(r Renewal) ([]byte, error) {
	keys := make([]any, len(r.Keys))
	for i, k := range r.Keys {
		keys[i] = []any{k.ID, k.Seq, k.From}
	}
	marks := make([]any, len(r.Marks))
	for i, m := range r.Marks {
		how := uint64(0)
		if m.Out && m.Own {
			how = 2
		} else if m.Out {
			how = 1
		}
		marks[i] = []any{m.Who, m.At, how}
	}
	return EncodeValue([]any{r.Signer, r.At, keys, marks})
}

// newerFirst orders keys: the newer first, by Seq, then by ID.
func newerFirst(a, b RenewalKey) int {
	return cmp.Or(cmp.Compare(b.Seq, a.Seq), bytes.Compare(b.ID, a.ID))
}

func isRenewalSigner(b []byte) bool {
	var err error
	if RootIDProfile(b) == "pq" {
		_, err = ParseRootID(b)
	} else {
		_, err = ParsePeerID(b)
	}
	return err == nil
}

func namesKey(keys []RenewalKey, id []byte) bool {
	return slices.ContainsFunc(keys, func(k RenewalKey) bool { return bytes.Equal(k.ID, id) })
}

// renewalUint reads an unsigned integer up to 2^53 - 1, so that all three languages decide the
// same way.
func renewalUint(v any) (uint64, bool) {
	n, ok := v.(uint64)
	return n, ok && n <= maxSafeInt
}

// id16 reads the hash of a key or a peer.
func id16(v any) ([]byte, bool) {
	b, ok := v.([]byte)
	return b, ok && len(b) == 16
}

// ParseRenewalPayload reads the payload of a renewal strictly, without its signature; false if it
// does not match exactly. DecodeValue encodes again what it has read and compares the bytes: a
// second encoding of the same renewal does not pass, nor does a float in place of an integer.
func ParseRenewalPayload(payload []byte) (Renewal, bool) {
	v, err := DecodeValue(payload)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 4 {
		return Renewal{}, false
	}
	signer, ok1 := a[0].([]byte)
	at, ok2 := renewalUint(a[1])
	ks, ok3 := a[2].([]any)
	ms, ok4 := a[3].([]any)
	if !ok1 || !ok2 || !ok3 || !ok4 || len(ks) < 1 || len(ks) > MaxRenewalKeys || len(ms) > MaxRenewalMarks || !isRenewalSigner(signer) {
		return Renewal{}, false
	}
	r := Renewal{Signer: signer, At: at}
	for i, x := range ks {
		k, ok := parseRenewalKey(x)
		if !ok || k.Seq > at || namesKey(r.Keys, k.ID) || (i > 0 && newerFirst(r.Keys[i-1], k) >= 0) {
			return Renewal{}, false
		}
		r.Keys = append(r.Keys, k)
	}
	for i, x := range ms {
		m, ok := parseRenewalMark(x)
		if !ok || m.At > at || (i > 0 && bytes.Compare(r.Marks[i-1].Who, m.Who) >= 0) {
			return Renewal{}, false
		}
		r.Marks = append(r.Marks, m)
	}
	return r, true
}

// parseRenewalKey reads [key-id, seq, from] with seq <= from <= seq + MaxRenewalWait.
func parseRenewalKey(v any) (RenewalKey, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 3 {
		return RenewalKey{}, false
	}
	id, ok1 := id16(a[0])
	seq, ok2 := renewalUint(a[1])
	from, ok3 := renewalUint(a[2])
	// first from < seq: the difference of unsigned numbers must not wrap
	if !ok1 || !ok2 || !ok3 || from < seq || from-seq > durationMs(MaxRenewalWait) {
		return RenewalKey{}, false
	}
	return RenewalKey{ID: id, Seq: seq, From: from}, true
}

// parseRenewalMark reads [who, at, how]: 0 = readmitted, 1 = excluded and only copied, 2 = excluded by the
// signer itself.
func parseRenewalMark(v any) (RenewalMark, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 3 {
		return RenewalMark{}, false
	}
	who, ok1 := id16(a[0])
	at, ok2 := renewalUint(a[1])
	how, ok3 := a[2].(uint64)
	return RenewalMark{Who: who, At: at, Out: how != 0, Own: how != 1}, ok1 && ok2 && ok3 && how <= 2
}

// VerifyRenewal checks a renewal strictly (SPEC 2.6): deterministic encoding, outside too, and the
// signature of its signer, a pq root with both signatures and its ML-DSA key. What the signer does
// not need must not be there: nobody would check it, and the node would keep it and pass it on.
// Says nothing about whether the signer may renew.
func VerifyRenewal(e RenewalEntry) (Renewal, error) {
	_, payload, _, ok := coseParts(e.Note)
	if !ok {
		return Renewal{}, ErrRenewal
	}
	r, ok := ParseRenewalPayload(payload)
	if !ok {
		return Renewal{}, ErrRenewal
	}
	pq := RootIDProfile(r.Signer) == "pq"
	if (pq && e.Token != nil) || (!pq && e.RootPQKey != nil) {
		return Renewal{}, ErrRenewal
	}
	aad, err := renewalAAD(e.Token)
	if err != nil {
		return Renewal{}, ErrRenewal
	}
	if pq {
		_, ok = verifyRootCose(e.Note, r.Signer, aad, e.RootPQKey)
	} else {
		_, ok = verifyCose1(e.Note, PeerIDEd25519(PeerID(r.Signer)), aad)
	}
	if !ok {
		return Renewal{}, ErrRenewal
	}
	return r, nil
}

// renewalAAD is what the signature covers besides the note: the token next to it as well, otherwise
// somebody could pass the note on with a limited one.
func renewalAAD(token *TokenBundle) ([]byte, error) {
	if token == nil {
		return renewAAD, nil
	}
	b, err := EncodeValue(BundleValue(*token))
	return slices.Concat(renewAAD, b), err
}

// signerID is the root ID or peer ID of a signer; nil if it is none.
func signerID(s RenewalSigner) []byte {
	switch {
	case s.Root != nil:
		return s.Root.ID
	case s.Identity != nil:
		return []byte(s.Identity.PeerID)
	}
	return nil
}

// SignRenewal signs a renewal; r.Signer does not count, the ID of the signer goes in.
func SignRenewal(s RenewalSigner, r Renewal) (RenewalEntry, error) {
	if r.Signer = signerID(s); r.Signer == nil {
		return RenewalEntry{}, errors.New("alligator: a renewal needs a root or an identity to sign it")
	}
	payload, err := renewalPayload(r)
	if err != nil {
		return RenewalEntry{}, err
	}
	if _, ok := ParseRenewalPayload(payload); !ok {
		return RenewalEntry{}, ErrRenewal
	}
	if s.Root != nil {
		note, err := signRootCose(s.Root, renewAAD, payload)
		return RenewalEntry{Note: note, RootPQKey: s.Root.PQKey}, err
	}
	aad, err := renewalAAD(s.Token)
	if err != nil {
		return RenewalEntry{}, err
	}
	note, err := signCose1(s.Identity.Ed25519, aad, payload)
	return RenewalEntry{Note: note, Token: s.Token}, err
}

// RenewalEntryValue is [note, token-result / null, root-pq-key / null] (appendix C).
func RenewalEntryValue(e RenewalEntry) []any {
	v := []any{e.Note, nil, nil}
	if e.Token != nil {
		v[1] = BundleValue(*e.Token)
	}
	if e.RootPQKey != nil {
		v[2] = e.RootPQKey
	}
	return v
}

// RenewalEntryFromValue reads [note, token-result / null, root-pq-key / null]; false if it does
// not fit.
func RenewalEntryFromValue(v any) (RenewalEntry, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 3 {
		return RenewalEntry{}, false
	}
	var e RenewalEntry
	if e.Note, ok = a[0].([]byte); !ok {
		return RenewalEntry{}, false
	}
	if a[1] != nil {
		t, ok := BundleFromValue(a[1])
		if !ok {
			return RenewalEntry{}, false
		}
		e.Token = &t
	}
	if a[2] != nil {
		if e.RootPQKey, ok = a[2].([]byte); !ok {
			return RenewalEntry{}, false
		}
	}
	return e, true
}

// renewalPathValue is a renewal-path (appendix C).
func renewalPathValue(by [][]byte) []any {
	v := make([]any, len(by))
	for i, p := range by {
		v[i] = p
	}
	return v
}

// RenewalPathFromValue reads a renewal-path: at most 16 marks; false if it is none.
func RenewalPathFromValue(v any) ([][]byte, bool) {
	list, ok := v.([]any)
	if !ok || len(list) > MaxRenewalPath {
		return nil, false
	}
	by := make([][]byte, len(list))
	for i, x := range list {
		if by[i], ok = id16(x); !ok {
			return nil, false
		}
	}
	return by, true
}
