package alligator

// The ring of keys a node knows (SPEC 2.6): which apply, who is excluded, what a renewal changes, and a
// new one. Part of renewals.go; same behaviour as js/src/renewals.ts and rust/src/renewals.rs.

import (
	"bytes"
	"cmp"
	"encoding/hex"
	"fmt"
	"maps"
	"math"
	"slices"
	"unicode/utf8"
)

// CreateKeyRing is the ring of a node without renewals: only the appKey of its settings.
func CreateKeyRing(start string) *KeyRing {
	return &KeyRing{Start: start, Keys: map[string]HeldKey{}}
}

// RingKey is the key with this ID, if the node has it.
func RingKey(r *KeyRing, id []byte) (string, bool) {
	if k, ok := r.Keys[hex.EncodeToString(id)]; ok {
		return k.Key, true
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
	return sortedKeys(mergedKeys(renewalsIn(r)))
}

func sortedKeys(all map[string]RenewalKey) []RenewalKey {
	return slices.SortedFunc(maps.Values(all), newerFirst)
}

func renewalsIn(r *KeyRing) []Renewal { return renewalsOnly(r.Renewals) }

func renewalsOnly(known []KnownRenewal) []Renewal {
	out := make([]Renewal, len(known))
	for i, x := range known {
		out[i] = x.Renewal
	}
	return out
}

// mergedKeys: the keys of these renewals by ID, for each the highest (Seq, From).
func mergedKeys(by []Renewal) map[string]RenewalKey {
	all := map[string]RenewalKey{}
	for _, x := range by {
		for _, k := range x.Keys {
			if old, ok := all[string(k.ID)]; !ok || higherKey(k, old) {
				all[string(k.ID)] = k
			}
		}
	}
	return all
}

func higherKey(a, b RenewalKey) bool {
	return cmp.Or(cmp.Compare(a.Seq, b.Seq), cmp.Compare(a.From, b.From)) > 0
}

// marksOut: does this renewal itself exclude the peer or root with this mark?
func marksOut(x Renewal, who []byte) bool {
	return slices.ContainsFunc(x.Marks, func(m RenewalMark) bool { return m.Out && bytes.Equal(m.Who, who) })
}

// heldSince: since when this node has the key with this ID; 0 for the one of its settings.
func heldSince(r *KeyRing, id []byte) uint64 { return r.Keys[hex.EncodeToString(id)].Since }

// heldKeys are the keys this node has out of these and last (nil: none), newest first. A key that it
// lacks replaces no other one here.
func heldKeys(r *KeyRing, named []RenewalKey, last *RenewalKey) []RenewalKey {
	all := slices.Clone(named)
	if last != nil && !namesKey(named, last.ID) {
		all = append(all, *last)
		slices.SortFunc(all, newerFirst)
	}
	return slices.DeleteFunc(all, func(k RenewalKey) bool { _, ok := RingKey(r, k.ID); return !ok })
}

// liveKeys are the keys of the ring that still open the handshake, newest first.
func liveKeys(r *KeyRing, nowMs uint64) []RenewalKey { return liveWith(r, nowMs, r.Last) }

// liveWith are those of heldKeys that still open the handshake: until 90 days after a newer one has taken
// over. That one does so at From, but here not before this node has it: whoever renews with a clock that
// is slow, or names a key as if it were old, does not end the keys before it at once.
func liveWith(r *KeyRing, nowMs uint64, last *RenewalKey) []RenewalKey {
	taken := uint64(math.MaxUint64) // the earliest time at which a newer one has taken over
	return slices.DeleteFunc(heldKeys(r, RingKeys(r), last), func(k RenewalKey) bool {
		over := taken != math.MaxUint64 && nowMs >= taken+durationMs(RenewalGrace)
		taken = min(taken, max(k.From, heldSince(r, k.ID)))
		return over
	})
}

// keyInUse is the key in use, nil if there is none: the newest one of live that a renewal names and that
// applies. If there is none, r.Last; only without that one a key that is still to come.
func keyInUse(r *KeyRing, live []RenewalKey, nowMs uint64) *RenewalKey {
	named := RingKeys(r)
	if i := slices.IndexFunc(live, func(k RenewalKey) bool { return k.From <= nowMs && namesKey(named, k.ID) }); i >= 0 {
		return &live[i]
	}
	if r.Last != nil || len(live) == 0 {
		return r.Last
	}
	return &live[0]
}

func usedKey(r *KeyRing, nowMs uint64) *RenewalKey { return keyInUse(r, liveKeys(r, nowMs), nowMs) }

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
	live := liveKeys(r, nowMs)
	used := keyInUse(r, live, nowMs)
	if used == nil {
		return KeysNow{Active: r.Start, Accept: []string{r.Start}}
	}
	key := func(k RenewalKey) string { s, _ := RingKey(r, k.ID); return s }
	now := KeysNow{Active: key(*used)}
	last := r.Last != nil && bytes.Equal(used.ID, r.Last.ID)
	for _, k := range live {
		now.Accept = append(now.Accept, key(k))
		// of several to come the earliest is next, at the same time the newest
		if k.From > nowMs && !bytes.Equal(k.ID, used.ID) && (last || newerFirst(k, *used) < 0) && (now.Next == nil || k.From < now.Next.From) {
			now.Next = &NextKey{Key: key(k), From: k.From}
		}
	}
	return now
}

// keyTimes: since when the key in use applies here, when the next one takes over, and how long an older
// one still opens the handshake (Unix time in ms); 0 = there is none.
func keyTimes(r *KeyRing, nowMs uint64) (since, next, old uint64) {
	live := liveKeys(r, nowMs)
	used := keyInUse(r, live, nowMs)
	if used == nil {
		return 0, 0, 0
	}
	since = max(used.From, heldSince(r, used.ID))
	if n := RingAt(r, nowMs).Next; n != nil {
		next = n.From
	}
	if slices.ContainsFunc(live, func(k RenewalKey) bool { return newerFirst(*used, k) < 0 }) {
		old = since + durationMs(RenewalGrace)
	}
	return since, next, old
}

// TakeRenewal takes over a renewal with the keys that came with it. trusted decides whether it counts
// here, and because of whom; it is asked before the ring changes. As long as nobody who has signed one is
// excluded, the result does not depend on the order in which renewals arrive: ok (the ring says something
// else than before), known, or why not: invalid (form or signature), time (from the future), signer (may
// not renew here), network (names no key this node has), key (the new key itself is missing). The ring
// keeps the bytes of e.
func TakeRenewal(r *KeyRing, e RenewalEntry, keys []string, nowMs uint64, trusted func(Renewal, RenewalEntry) (RenewalTrust, bool)) string {
	x, err := VerifyRenewal(e)
	if err != nil {
		return "invalid"
	}
	if x.At > nowMs+durationMs(MaxRenewalFuture) {
		return "time"
	}
	trust, ok := trusted(x, e)
	if !ok {
		return "signer"
	}
	has := func(id []byte) bool { _, ok := RingKey(r, id); return ok }
	if !slices.ContainsFunc(x.Keys, func(k RenewalKey) bool { return has(k.ID) }) {
		return "network"
	}
	fresh := map[string]HeldKey{}
	for _, key := range keys {
		// an appKey is text: other bytes could not be written to the file
		if id := AppKeyID(key); utf8.ValidString(key) && !has(id) && namesKey(x.Keys, id) {
			fresh[hex.EncodeToString(id)] = HeldKey{Key: key, Since: nowMs}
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
	before, used := exclusions(r), usedKey(r, nowMs)
	var gone []KnownRenewal
	if !had[string(e.Note)] {
		all := append(slices.Clone(r.Renewals), KnownRenewal{Renewal: x, Entry: e, By: trust.By})
		r.Renewals = all
		good := counting(all, exclusions(r), trust.Firm)
		// the new one stays in any case: its signer counted when it came, and a ring never loses all its keys
		good[len(all)-1] = true
		r.Renewals = nil
		for i, y := range all {
			if good[i] {
				r.Renewals = append(r.Renewals, y)
			} else {
				gone = append(gone, y)
			}
		}
	}
	if r.Keys == nil {
		r.Keys = map[string]HeldKey{}
	}
	maps.Copy(r.Keys, fresh)
	settleRing(r, nowMs, trust.Firm, gone, used)
	for who, at := range exclusions(r) {
		if at > before[who] {
			return "ok"
		}
	}
	for id := range fresh {
		if _, ok := r.Keys[id]; ok {
			return "ok"
		}
	}
	// also if one is only gone
	if len(r.Renewals) != len(had) || slices.ContainsFunc(r.Renewals, func(k KnownRenewal) bool { return !had[string(k.Entry.Note)] }) {
		return "ok"
	}
	return "known"
}

// RenewalChange is what a new renewal changes: Fast after a theft, peer IDs or root IDs to exclude
// (Out) and to readmit (Back). Who is in both is excluded. Firm as in RenewalTrust.
type RenewalChange struct {
	Fast            bool
	Out, Back, Firm [][]byte
}

// fittingKeys are the keys that fit into a renewal, newest first. The one in use is always among them:
// whoever only gets this renewal would switch at once otherwise.
func fittingKeys(r *KeyRing, nowMs uint64, limit int) []RenewalKey {
	keys := liveKeys(r, nowMs)
	fit := keys[:min(len(keys), limit)]
	if used := keyInUse(r, keys, nowMs); used != nil && !namesKey(fit, used.ID) {
		return append(slices.Clone(keys[:limit-1]), *used)
	}
	return fit
}

// RoomForRenewal: may the key be renewed now on request? Not while so many new keys are still to come
// that they no longer fit into a renewal together with the one in use. Who is to be excluded does not wait
// for that.
func RoomForRenewal(r *KeyRing, nowMs uint64) bool {
	coming := 0
	for _, k := range RingKeys(r) {
		if k.From > nowMs {
			coming++
		}
	}
	return coming <= MaxRenewalKeys-2
}

// nextRenewalAt is the time of the next renewal: now, but later than everything the ring already
// names.
func nextRenewalAt(r *KeyRing, nowMs uint64) uint64 {
	at := nowMs
	for _, x := range r.Renewals {
		at = max(at, x.Renewal.At+1)
	}
	for _, l := range r.Left {
		for _, m := range l.Marks {
			at = max(at, m.At+1)
		}
	}
	if r.Last != nil {
		at = max(at, r.Last.Seq+1)
	}
	return at
}

// fromFuture is the time of the last renewal, if it is from the future: no other one is possible until
// then; otherwise 0.
func fromFuture(r *KeyRing, nowMs uint64) uint64 {
	if at := nextRenewalAt(r, nowMs); at > nowMs+durationMs(MaxRenewalFuture) {
		return at - 1
	}
	return 0
}

// newRenewalAt is the time for a new renewal. If the ring names one more than 5 minutes ahead, nobody
// would take a later one now, this node neither: its clock is slow, or somebody has renewed with one that
// was fast.
func newRenewalAt(r *KeyRing, nowMs uint64) (uint64, error) {
	if fromFuture(r, nowMs) > 0 {
		return 0, ErrRenewalFuture
	}
	return nextRenewalAt(r, nowMs), nil
}

// MakeRenewal makes a renewal with a new key, which takes over after 7 days, with c.Fast after
// 1 hour, and names all keys and exclusions the ring still knows, and the own readmissions. Returns it
// and the key. Changes nothing itself: the caller takes it over with TakeRenewal. key is only for test
// vectors, empty = NewAppKey.
func MakeRenewal(r *KeyRing, s RenewalSigner, nowMs uint64, c RenewalChange, key string) (RenewalEntry, string, error) {
	if key == "" {
		key = NewAppKey()
	}
	at, err := newRenewalAt(r, nowMs)
	if err != nil {
		return RenewalEntry{}, "", err
	}
	changes := ownMarks(r, s, at, c)
	if len(changes) > MaxRenewalMarks {
		return RenewalEntry{}, "", fmt.Errorf("alligator: at most %d exclusions and readmissions at once", MaxRenewalMarks)
	}
	wait := RenewalSpread
	if c.Fast {
		wait = RenewalFast
	}
	keys := append([]RenewalKey{{ID: AppKeyID(key), Seq: at, From: at + durationMs(wait)}}, fittingKeys(r, nowMs, MaxRenewalKeys-1)...)
	e, err := SignRenewal(s, Renewal{At: at, Keys: keys, Marks: passedOn(r, nowMs, signerID(s), changes, c.Firm)})
	if err != nil {
		return RenewalEntry{}, "", err
	}
	return e, key, nil
}

// ResignRenewal signs what the ring already says once more, without a new key: when the token of
// the last signer runs out.
func ResignRenewal(r *KeyRing, s RenewalSigner, nowMs uint64) (RenewalEntry, error) {
	at, err := newRenewalAt(r, nowMs)
	if err != nil {
		return RenewalEntry{}, err
	}
	return SignRenewal(s, Renewal{At: at, Keys: fittingKeys(r, nowMs, MaxRenewalKeys), Marks: passedOn(r, nowMs, signerID(s), ownMarks(r, s, at, RenewalChange{}), nil)})
}

// SayAll: do these renewals of the ring say everything that ResignRenewal of signer (its ID) would say
// now? Without a signer (nil): do they say all keys and exclusions that the renewals of the ring say?
func SayAll(r *KeyRing, by []Renewal, nowMs uint64, signer []byte) bool {
	keys := mergedKeys(by)
	for _, k := range fittingKeys(r, nowMs, MaxRenewalKeys) {
		if x, ok := keys[string(k.ID)]; !ok || x.Seq != k.Seq || x.From != k.From {
			return false
		}
	}
	out, back := saidBy(by, true, nil), saidBy(by, false, nil)
	if signer == nil {
		said := saidBy(renewalsIn(r), true, nil)
		return !slices.ContainsFunc(RingMarks(r), func(m RenewalMark) bool { return m.Out && out[string(m.Who)] < said[string(m.Who)] })
	}
	return !slices.ContainsFunc(passedOn(r, nowMs, signer, nil, nil), func(m RenewalMark) bool {
		return m.Out && out[string(m.Who)] < m.At || !m.Out && back[string(m.Who)] < m.At
	})
}
