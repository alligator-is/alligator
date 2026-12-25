package alligator

// The ring of keys a node knows (SPEC 2.6): which apply, who is excluded, what a renewal changes, and a
// new one. Part of renewals.go; same behaviour as js/src/renewals.ts and rust/src/renewals.rs.

import (
	"bytes"
	"cmp"
	"encoding/hex"
	"fmt"
	"maps"
	"slices"
	"unicode/utf8"
)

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

// TakeRenewal takes over a renewal with the keys that came with it. trusted decides whether it counts
// here, and because of whom; it is asked before the ring changes. As long as nobody who has signed one is
// excluded, the result does not depend on the order in which renewals arrive: ok (something new), known,
// or why not: invalid (form or signature), time (from the future), signer (may not renew here), network
// (names no key this node has), key (the new key itself is missing). The ring keeps the bytes of e.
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
	before := exclusions(r)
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
		r.Keys = map[string]string{}
	}
	maps.Copy(r.Keys, fresh)
	settleRing(r, nowMs, trust.Firm, gone)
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
	if slices.ContainsFunc(r.Renewals, func(k KnownRenewal) bool { return !had[string(k.Entry.Note)] }) {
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
func fittingKeys(keys []RenewalKey, nowMs uint64, limit int) []RenewalKey {
	if used := slices.IndexFunc(keys, func(k RenewalKey) bool { return k.From <= nowMs }); used >= limit {
		return append(slices.Clone(keys[:limit-1]), keys[used])
	}
	return keys[:min(len(keys), limit)]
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
	return at
}

// MakeRenewal makes a renewal with a new key, which takes over after 7 days, with c.Fast after
// 1 hour, and names all keys and exclusions the ring still knows, and the own readmissions. Returns it
// and the key. Changes nothing itself: the caller takes it over with TakeRenewal. key is only for test
// vectors, empty = NewAppKey.
func MakeRenewal(r *KeyRing, s RenewalSigner, nowMs uint64, c RenewalChange, key string) (RenewalEntry, string, error) {
	if key == "" {
		key = NewAppKey()
	}
	at := nextRenewalAt(r, nowMs)
	changes := ownMarks(r, s, at, c)
	if len(changes) > MaxRenewalMarks {
		return RenewalEntry{}, "", fmt.Errorf("alligator: at most %d exclusions and readmissions at once", MaxRenewalMarks)
	}
	wait := RenewalSpread
	if c.Fast {
		wait = RenewalFast
	}
	keys := append([]RenewalKey{{ID: AppKeyID(key), Seq: at, From: at + durationMs(wait)}}, fittingKeys(liveKeys(RingKeys(r), nowMs), nowMs, MaxRenewalKeys-1)...)
	e, err := SignRenewal(s, Renewal{At: at, Keys: keys, Marks: passedOn(r, nowMs, signerID(s), changes, c.Firm)})
	if err != nil {
		return RenewalEntry{}, "", err
	}
	return e, key, nil
}

// ResignRenewal signs what the ring already says once more, without a new key: when the token of
// the last signer runs out.
func ResignRenewal(r *KeyRing, s RenewalSigner, nowMs uint64) (RenewalEntry, error) {
	at := nextRenewalAt(r, nowMs)
	return SignRenewal(s, Renewal{At: at, Keys: fittingKeys(liveKeys(RingKeys(r), nowMs), nowMs, MaxRenewalKeys), Marks: passedOn(r, nowMs, signerID(s), ownMarks(r, s, at, RenewalChange{}), nil)})
}

// SayAll: do these renewals of the ring say everything that ResignRenewal of signer (its ID) would say
// now? Without a signer (nil): do they say all keys and exclusions that the renewals of the ring say?
func SayAll(r *KeyRing, by []Renewal, nowMs uint64, signer []byte) bool {
	keys := mergedKeys(by)
	for _, k := range fittingKeys(liveKeys(RingKeys(r), nowMs), nowMs, MaxRenewalKeys) {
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
