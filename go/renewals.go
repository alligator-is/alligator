package alligator

// Renewing the network key (SPEC 2.6): signed renewals, the ring of keys a node knows and the
// file renewals.key. Functions without network; same behaviour as js/src/renewals.ts and
// rust/src/renewals.rs (vectors/renewal.json, renewal-pq.json).

import (
	"bytes"
	"cmp"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"maps"
	"os"
	"slices"
	"time"
	"unicode/utf8"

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
	// MaxRenewals: renewals a node keeps; beyond that the oldest are left out.
	MaxRenewals = 16
	// RenewalsFile is the name of the file next to node.json.
	RenewalsFile = "renewals.key"
)

var (
	renewAAD = []byte("alligator/2 renew")
	// ErrRenewal: a renewal whose form or signature is wrong.
	ErrRenewal = errors.New("alligator: invalid renewal")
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
// time in ms).
type RenewalMark struct {
	Who []byte
	At  uint64
	Out bool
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

// KnownRenewal is a renewal the node has taken over.
type KnownRenewal struct {
	Renewal Renewal
	Entry   RenewalEntry
}

// KeyRing is what a node knows about the keys of its network: the appKey of its settings, the
// renewals and their keys (by ID in hex). Plain data without a lock: the caller guards it.
type KeyRing struct {
	Start    string
	Renewals []KnownRenewal
	Keys     map[string]string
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
		marks[i] = []any{m.Who, m.At, m.Out}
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

// parseRenewalMark reads [who, at, out].
func parseRenewalMark(v any) (RenewalMark, bool) {
	a, ok := v.([]any)
	if !ok || len(a) != 3 {
		return RenewalMark{}, false
	}
	who, ok1 := id16(a[0])
	at, ok2 := renewalUint(a[1])
	out, ok3 := a[2].(bool)
	return RenewalMark{Who: who, At: at, Out: out}, ok1 && ok2 && ok3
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
	if pq {
		_, ok = verifyRootCose(e.Note, r.Signer, renewAAD, e.RootPQKey)
	} else {
		_, ok = verifyCose1(e.Note, PeerIDEd25519(PeerID(r.Signer)), renewAAD)
	}
	if !ok {
		return Renewal{}, ErrRenewal
	}
	return r, nil
}

// SignRenewal signs a renewal; r.Signer does not count, the ID of the signer goes in.
func SignRenewal(s RenewalSigner, r Renewal) (RenewalEntry, error) {
	switch {
	case s.Root != nil:
		r.Signer = s.Root.ID
	case s.Identity != nil:
		r.Signer = []byte(s.Identity.PeerID)
	default:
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
	note, err := signCose1(s.Identity.Ed25519, renewAAD, payload)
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

// ---- Ring ----

// CreateKeyRing is the ring of a node without renewals: only the appKey of its settings.
func CreateKeyRing(start string) *KeyRing {
	return &KeyRing{Start: start, Keys: map[string]string{}}
}

// RingKey is the key with this ID, if the node has it.
func RingKey(r *KeyRing, id []byte) (string, bool) {
	if k, ok := r.Keys[hex.EncodeToString(id)]; ok {
		return k, true
	}
	if bytes.Equal(AppKeyID(r.Start), id) {
		return r.Start, true
	}
	return "", false
}

// RingKeys: all keys named in the renewals, newest first; for one ID the highest (Seq, From)
// counts. Without renewals the start key.
func RingKeys(r *KeyRing) []RenewalKey {
	if len(r.Renewals) == 0 {
		return []RenewalKey{{ID: AppKeyID(r.Start)}}
	}
	all := map[string]RenewalKey{}
	for _, x := range r.Renewals {
		for _, k := range x.Renewal.Keys {
			if old, ok := all[string(k.ID)]; !ok || higherKey(k, old) {
				all[string(k.ID)] = k
			}
		}
	}
	return slices.SortedFunc(maps.Values(all), newerFirst)
}

func higherKey(a, b RenewalKey) bool {
	return cmp.Or(cmp.Compare(a.Seq, b.Seq), cmp.Compare(a.From, b.From)) > 0
}

func higherMark(a, b RenewalMark) bool {
	return a.At > b.At || (a.At == b.At && a.Out && !b.Out)
}

func byWho(a, b RenewalMark) int { return bytes.Compare(a.Who, b.Who) }

// RingMarks: the marks of all renewals, ordered by Who; for one peer the latest counts, at the
// same time the exclusion.
func RingMarks(r *KeyRing) []RenewalMark {
	all := map[string]RenewalMark{}
	for _, x := range r.Renewals {
		for _, m := range x.Renewal.Marks {
			if old, ok := all[string(m.Who)]; !ok || higherMark(m, old) {
				all[string(m.Who)] = m
			}
		}
	}
	return slices.SortedFunc(maps.Values(all), byWho)
}

// IsExcluded: is this peer or root excluded?
func IsExcluded(r *KeyRing, id []byte) bool {
	if len(r.Renewals) == 0 {
		return false
	}
	// as RingMarks, but only for this one
	who := RenewalMarkOf(id)
	var last RenewalMark
	for _, x := range r.Renewals {
		for _, m := range x.Renewal.Marks {
			if bytes.Equal(m.Who, who) && (last.Who == nil || higherMark(m, last)) {
				last = m
			}
		}
	}
	return last.Out
}

// liveKeys: the keys that still open the handshake: until 90 days after a newer one has taken
// over. keys are ordered newest first.
func liveKeys(keys []RenewalKey, nowMs uint64) []RenewalKey {
	var live []RenewalKey
	var taken uint64 // the earliest From of the newer ones
	for i, k := range keys {
		if i == 0 || nowMs < taken+durationMs(RenewalGrace) {
			live = append(live, k)
		}
		if i == 0 || k.From < taken {
			taken = k.From
		}
	}
	return live
}

// KeysNow are the keys of a node at a moment: Active is used to dial, to announce and to search,
// Accept open the handshake (newest first, Active and Next included), Next takes over at its From
// (nil if none is to come).
type KeysNow struct {
	Active string
	Accept []string
	Next   *NextKey
}

// NextKey is a key that takes over at From (Unix time in ms).
type NextKey struct {
	Key  string
	From uint64
}

// RingAt: which keys apply at nowMs (Unix time in ms)?
func RingAt(r *KeyRing, nowMs uint64) KeysNow {
	var live []NextKey
	for _, k := range liveKeys(RingKeys(r), nowMs) {
		if key, ok := RingKey(r, k.ID); ok {
			live = append(live, NextKey{Key: key, From: k.From})
		}
	}
	if len(live) == 0 {
		return KeysNow{Active: r.Start, Accept: []string{r.Start}}
	}
	// does none apply yet, then the newest
	i := max(slices.IndexFunc(live, func(k NextKey) bool { return k.From <= nowMs }), 0)
	now := KeysNow{Active: live[i].Key}
	for _, k := range live {
		now.Accept = append(now.Accept, k.Key)
	}
	// of several to come the earliest is next, at the same time the newest
	for _, k := range live[:i] {
		if now.Next == nil || k.From < now.Next.From {
			now.Next = &k
		}
	}
	return now
}

// settleRing leaves out renewals that say nothing the newer ones do not say as well, and keys that no
// longer open anything.
func settleRing(r *KeyRing, nowMs uint64) {
	live := map[string]bool{} // by ID in hex, as r.Keys
	for _, k := range liveKeys(RingKeys(r), nowMs) {
		live[hex.EncodeToString(k.ID)] = true
	}
	sorted := slices.SortedStableFunc(slices.Values(r.Renewals), func(a, b KnownRenewal) int {
		return cmp.Or(cmp.Compare(b.Renewal.At, a.Renewal.At), bytes.Compare(b.Entry.Note, a.Entry.Note))
	})
	keys := map[string]RenewalKey{}
	marks := map[string]RenewalMark{}
	var kept []KnownRenewal
	for _, x := range sorted {
		adds := false
		for _, k := range x.Renewal.Keys {
			id := hex.EncodeToString(k.ID)
			if old, ok := keys[id]; live[id] && (!ok || higherKey(k, old)) {
				keys[id] = k
				adds = true
			}
		}
		for _, m := range x.Renewal.Marks {
			if old, ok := marks[string(m.Who)]; !ok || higherMark(m, old) {
				marks[string(m.Who)] = m
				adds = true
			}
		}
		if adds && len(kept) < MaxRenewals {
			kept = append(kept, x)
		}
	}
	r.Renewals = kept
	maps.DeleteFunc(r.Keys, func(id, _ string) bool { return !live[id] })
}

// TakeRenewal takes over a renewal with the keys that came with it. trusted decides whether its
// signer may renew. The result does not depend on the order in which renewals arrive: ok
// (something new), known, or why not: invalid (form or signature), time (from the future), signer
// (may not renew here), network (names no key this node has), key (the new key itself is missing).
// The ring keeps the bytes of e.
func TakeRenewal(r *KeyRing, e RenewalEntry, keys []string, nowMs uint64, trusted func(Renewal, RenewalEntry) bool) string {
	x, err := VerifyRenewal(e)
	if err != nil {
		return "invalid"
	}
	if x.At > nowMs+durationMs(MaxRenewalFuture) {
		return "time"
	}
	if !trusted(x, e) {
		return "signer"
	}
	has := func(id []byte) bool { _, ok := RingKey(r, id); return ok }
	if !slices.ContainsFunc(x.Keys, func(k RenewalKey) bool { return has(k.ID) }) {
		return "network"
	}
	fresh := map[string]string{}
	for _, key := range keys {
		// an appKey is text: other bytes could not be written to the file
		if id := AppKeyID(key); utf8.ValidString(key) && !has(id) && namesKey(x.Keys, id) {
			fresh[hex.EncodeToString(id)] = key
		}
	}
	newest := x.Keys[0].ID
	if _, ok := fresh[hex.EncodeToString(newest)]; !ok && !has(newest) {
		return "key"
	}
	had := map[string]bool{}
	for _, k := range r.Renewals {
		had[string(k.Entry.Note)] = true
	}
	if !had[string(e.Note)] {
		r.Renewals = append(r.Renewals, KnownRenewal{Renewal: x, Entry: e})
	}
	if r.Keys == nil {
		r.Keys = map[string]string{}
	}
	maps.Copy(r.Keys, fresh)
	settleRing(r, nowMs)
	for id := range fresh {
		if _, ok := r.Keys[id]; ok {
			return "ok"
		}
	}
	if slices.ContainsFunc(r.Renewals, func(k KnownRenewal) bool { return !had[string(k.Entry.Note)] }) {
		return "ok"
	}
	return "known"
}

// RenewalChange is what a new renewal changes: Fast after a theft, peer IDs or root IDs to exclude
// (Out) and to readmit (Back). Who is in both is excluded.
type RenewalChange struct {
	Fast      bool
	Out, Back [][]byte
}

// nextRenewalAt is the time of the next renewal: now, but later than everything the ring already
// names.
func nextRenewalAt(r *KeyRing, nowMs uint64) uint64 {
	at := nowMs
	for _, x := range r.Renewals {
		at = max(at, x.Renewal.At+1)
	}
	return at
}

// keptMarks: the marks of a new renewal: more (by Who) and those of the ring that are not too old,
// at most MaxRenewalMarks, the latest.
func keptMarks(r *KeyRing, nowMs uint64, more map[string]RenewalMark) []RenewalMark {
	all := slices.Collect(maps.Values(more))
	for _, m := range RingMarks(r) {
		if _, named := more[string(m.Who)]; !named && m.At+durationMs(RenewalMarkKeep) > nowMs {
			all = append(all, m)
		}
	}
	slices.SortFunc(all, func(a, b RenewalMark) int { return cmp.Or(cmp.Compare(b.At, a.At), byWho(a, b)) })
	all = all[:min(len(all), MaxRenewalMarks)]
	slices.SortFunc(all, byWho)
	return all
}

func firstKeys(keys []RenewalKey) []RenewalKey { return keys[:min(len(keys), MaxRenewalKeys)] }

// MakeRenewal makes a renewal with a new key, which takes over after 7 days, with c.Fast after
// 1 hour, and names all keys and exclusions the ring still knows. Returns it and the key. Changes
// nothing itself: the caller takes it over with TakeRenewal. key is only for test vectors, empty =
// NewAppKey.
func MakeRenewal(r *KeyRing, s RenewalSigner, nowMs uint64, c RenewalChange, key string) (RenewalEntry, string, error) {
	if key == "" {
		key = NewAppKey()
	}
	at := nextRenewalAt(r, nowMs)
	marks := map[string]RenewalMark{}
	for _, id := range c.Back {
		who := RenewalMarkOf(id)
		marks[string(who)] = RenewalMark{Who: who, At: at}
	}
	for _, id := range c.Out {
		who := RenewalMarkOf(id)
		marks[string(who)] = RenewalMark{Who: who, At: at, Out: true}
	}
	wait := RenewalSpread
	if c.Fast {
		wait = RenewalFast
	}
	keys := append([]RenewalKey{{ID: AppKeyID(key), Seq: at, From: at + durationMs(wait)}}, liveKeys(RingKeys(r), nowMs)...)
	e, err := SignRenewal(s, Renewal{At: at, Keys: firstKeys(keys), Marks: keptMarks(r, nowMs, marks)})
	if err != nil {
		return RenewalEntry{}, "", err
	}
	return e, key, nil
}

// ResignRenewal signs what the ring already says once more, without a new key: when the token of
// the last signer runs out.
func ResignRenewal(r *KeyRing, s RenewalSigner, nowMs uint64) (RenewalEntry, error) {
	return SignRenewal(s, Renewal{At: nextRenewalAt(r, nowMs), Keys: firstKeys(liveKeys(RingKeys(r), nowMs)), Marks: keptMarks(r, nowMs, nil)})
}

// ---- File ----

// EncodeKeyRing is [1, start: key-id, [* renewal-entry], [* appKey]] (appendix C).
func EncodeKeyRing(r *KeyRing) ([]byte, error) {
	entries := make([]any, len(r.Renewals))
	for i, x := range r.Renewals {
		entries[i] = RenewalEntryValue(x.Entry)
	}
	keys := []any{}
	for _, k := range RingKeys(r) {
		if key, ok := RingKey(r, k.ID); ok {
			keys = append(keys, key)
		}
	}
	return EncodeValue([]any{uint64(1), AppKeyID(r.Start), entries, keys})
}

// DecodeKeyRing reads the content of renewals.key for the appKey of the settings; ErrRenewalsFile
// for a broken file. If that appKey was replaced by hand by one that no renewal names, it belongs
// to another network: then nothing in the file counts.
func DecodeKeyRing(b []byte, start string) (*KeyRing, error) {
	v, err := DecodeValue(b)
	a, ok := v.([]any)
	if err != nil || !ok || len(a) != 4 || a[0] != uint64(1) {
		return nil, ErrRenewalsFile
	}
	was, ok1 := a[1].([]byte)
	entries, ok2 := a[2].([]any)
	keys, ok3 := a[3].([]any)
	if !ok1 || !ok2 || !ok3 || len(entries) > MaxRenewals {
		return nil, ErrRenewalsFile
	}
	r := CreateKeyRing(start)
	for _, x := range entries {
		e, ok := RenewalEntryFromValue(x)
		if !ok {
			return nil, ErrRenewalsFile
		}
		renewal, err := VerifyRenewal(e)
		if err != nil {
			return nil, ErrRenewalsFile
		}
		r.Renewals = append(r.Renewals, KnownRenewal{Renewal: renewal, Entry: e})
	}
	for _, x := range keys {
		key, ok := x.(string)
		if !ok {
			return nil, ErrRenewalsFile
		}
		r.Keys[hex.EncodeToString(AppKeyID(key))] = key
	}
	if len(r.Renewals) == 0 {
		return CreateKeyRing(start), nil
	}
	id, names := AppKeyID(start), RingKeys(r)
	if !bytes.Equal(was, id) && !namesKey(names, id) {
		return CreateKeyRing(start), nil
	}
	if _, ok := RingKey(r, names[0].ID); !ok {
		return nil, ErrRenewalsFile
	}
	return r, nil
}

// LoadKeyRing reads renewals.key; a missing file is a ring without renewals, a broken one an error.
func LoadKeyRing(file, start string) (*KeyRing, error) {
	b, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return CreateKeyRing(start), nil
	}
	if err != nil {
		return nil, err
	}
	return DecodeKeyRing(b, start)
}

// SaveKeyRing writes renewals.key via a temporary file and renaming, readable only for the user.
// It is on the disk before it takes the place of the old one: with a broken file the node would
// not start.
func SaveKeyRing(file string, r *KeyRing) error {
	b, err := EncodeKeyRing(r)
	if err != nil {
		return err
	}
	tmp := file + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	// a file left behind keeps its rights when opened
	if err = f.Chmod(0o600); err == nil {
		if _, err = f.Write(b); err == nil {
			err = f.Sync()
		}
	}
	if err := errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}
