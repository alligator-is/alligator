package alligator

// Who is excluded, whose word counts, and what stays of renewals that are gone (SPEC 2.6). Part of
// renewals.go; same behaviour as js/src/renewals.ts and rust/src/renewals.rs.

import (
	"bytes"
	"cmp"
	"encoding/hex"
	"maps"
	"math"
	"slices"
)

// marksAt are peers or roots by their mark (RenewalMarkOf), and since when.
type marksAt map[string]uint64

func raiseMark(all marksAt, who []byte, at uint64) { all[string(who)] = max(all[string(who)], at) }

// newestAt is the time of the newest of these renewals.
func newestAt(rs []Renewal) (at uint64) {
	for _, x := range rs {
		at = max(at, x.At)
	}
	return at
}

// markLasts: does a mark of this time still count at now? With the time of the newest renewal as now:
// that one would have left out an older mark.
func markLasts(at, now uint64) bool { return at+durationMs(RenewalMarkKeep) > now }

// saidBy adds to all everybody whom one of these renewals excludes, or readmits, and since when at the
// latest; all nil: a new one.
func saidBy(rs []Renewal, out bool, all marksAt) marksAt {
	if all == nil {
		all = marksAt{}
	}
	for _, x := range rs {
		for _, m := range x.Marks {
			if m.Out == out {
				raiseMark(all, m.Who, m.At)
			}
		}
	}
	return all
}

// exclusions is every exclusion the ring has heard of, whoever has said it and whether that one still
// counts.
func exclusions(r *KeyRing) marksAt {
	rs := renewalsIn(r)
	all, newest := saidBy(rs, true, nil), newestAt(rs)
	for _, l := range r.Left {
		for _, m := range l.Marks {
			raiseMark(all, m.Who, m.At)
		}
	}
	maps.DeleteFunc(all, func(_ string, at uint64) bool { return !markLasts(at, newest) })
	return all
}

func byWho(a, b RenewalMark) int { return bytes.Compare(a.Who, b.Who) }

// latestFirst orders marks: the latest first, at the same time by Who.
func latestFirst(a, b RenewalMark) int { return cmp.Or(cmp.Compare(b.At, a.At), byWho(a, b)) }

// ownFirst orders marks: the own words of the signers first, in both parts the latest first.
func ownFirst(a, b RenewalMark) int {
	if a.Own != b.Own {
		if a.Own {
			return -1
		}
		return 1
	}
	return latestFirst(a, b)
}

// RingMarks: who is excluded and who readmitted, ordered by Who; for one peer the latest counts, at the
// same time the exclusion. Own does not count here.
func RingMarks(r *KeyRing) []RenewalMark {
	rs := renewalsIn(r)
	newest, out, back := newestAt(rs), exclusions(r), saidBy(rs, false, nil)
	var all []RenewalMark
	for who, at := range back {
		if since, excluded := out[who]; markLasts(at, newest) && (!excluded || at > since) {
			all = append(all, RenewalMark{Who: []byte(who), At: at})
		}
	}
	for who, at := range out {
		if at >= back[who] {
			all = append(all, RenewalMark{Who: []byte(who), At: at, Out: true})
		}
	}
	slices.SortFunc(all, byWho)
	return all
}

// IsExcluded: is this peer or root excluded?
func IsExcluded(r *KeyRing, id []byte) bool {
	return len(r.Renewals) > 0 && IsMarkedOut(r, RenewalMarkOf(id))
}

// IsMarkedOut is the same for a peer or root of which only the RenewalMarkOf is known.
func IsMarkedOut(r *KeyRing, who []byte) bool {
	// as RingMarks, but only for this one: it runs with every new connection
	excluded, newest := false, uint64(0)
	var out, back uint64
	look := func(marks []RenewalMark) {
		for _, m := range marks {
			switch {
			case !bytes.Equal(m.Who, who):
			case m.Out:
				excluded, out = true, max(out, m.At)
			default:
				back = max(back, m.At)
			}
		}
	}
	for _, x := range r.Renewals {
		look(x.Renewal.Marks)
		newest = max(newest, x.Renewal.At)
	}
	for _, l := range r.Left {
		look(l.Marks)
	}
	return excluded && out >= back && markLasts(out, newest)
}

// excludedBy: on whose word is this peer or root excluded? The marks of everybody on whom a renewal rests
// that says so (as in RenewalMarkOf); none if it is not excluded.
func excludedBy(r *KeyRing, id []byte) [][]byte {
	if !IsExcluded(r, id) {
		return nil
	}
	who := RenewalMarkOf(id)
	var by [][]byte
	for _, x := range r.Renewals {
		if marksOut(x.Renewal, who) {
			by = append(by, restsOn(x)...)
		}
	}
	for _, l := range r.Left {
		if slices.ContainsFunc(l.Marks, func(m RenewalMark) bool { return bytes.Equal(m.Who, who) }) {
			by = append(by, l.By)
		}
	}
	return by
}

// MissesExclusion: did somebody make the newest key that still applies without knowing an exclusion the
// ring has? Then the excluded peer may have got it, and only one more renewal helps (PLANUNG GS5): two
// have renewed at the same time. A full renewal cannot name everybody: there it is only a reason if a new one would
// name the peer, and if its signer did not know of it: no renewal of the ring says so, or only one whose
// own key it does not name either.
func MissesExclusion(r *KeyRing, nowMs uint64) bool {
	live := liveKeys(r, nowMs)
	if len(live) == 0 {
		return false
	}
	out := slices.DeleteFunc(RingMarks(r), func(m RenewalMark) bool { return !m.Out || !markLasts(m.At, nowMs) })
	said := make([]marksAt, len(r.Renewals))
	for i, x := range r.Renewals {
		said[i] = saidBy([]Renewal{x.Renewal}, true, nil)
	}
	says := func(i int, m RenewalMark) bool { _, ok := said[i][string(m.Who)]; return ok }
	named := fittingKeys(r, nowMs, MaxRenewalKeys)
	var would []RenewalMark // what a new one would name
	for i, x := range r.Renewals {
		if !namesKey(x.Renewal.Keys, live[0].ID) {
			continue
		}
		if len(x.Renewal.Marks) < MaxRenewalMarks {
			if slices.ContainsFunc(out, func(m RenewalMark) bool { return !says(i, m) }) {
				return true
			}
			continue
		}
		if would == nil {
			would = inTurn(r, slices.Clone(out))
			would = would[:min(len(would), MaxRenewalMarks)]
		}
		for _, m := range would {
			if says(i, m) {
				continue
			}
			known := false
			for j, y := range r.Renewals {
				if !says(j, m) {
					continue
				}
				known = true
				if own := y.Renewal.Keys[0].ID; namesKey(named, own) && !namesKey(x.Renewal.Keys, own) {
					return true
				}
			}
			if !known {
				return true
			}
		}
	}
	return false
}

// restsOn: on whose word a renewal counts, as in RenewalMarkOf: those who handed it over, the last one
// first, and then its signer.
func restsOn(x KnownRenewal) [][]byte {
	return append(slices.Clone(x.By), RenewalMarkOf(x.Renewal.Signer))
}

// outOf is what a renewal excludes, by the one on whose word it is here.
func outOf(x KnownRenewal) LeftMarks {
	l := LeftMarks{By: restsOn(x)[0]}
	for _, m := range x.Renewal.Marks {
		if m.Out {
			l.Marks = append(l.Marks, m)
		}
	}
	return l
}

func marksOfIDs(ids [][]byte) [][]byte {
	out := make([][]byte, len(ids))
	for i, id := range ids {
		out[i] = RenewalMarkOf(id)
	}
	return out
}

// counting: whose word counts, for each of these renewals: whoever is excluded has no say any more, also
// not for what came before, whatever time it names. Otherwise a thief could readmit itself in advance, or
// keep a key that only it knows in use. Somebody excluded counts again if one who counts has readmitted
// them later. It begins with those who were never excluded: two thieves who readmit each other do not
// count.
func counting(rs []KnownRenewal, out marksAt, firm [][]byte) []bool {
	stay := marksOfIDs(firm)
	need := make([][][]byte, len(rs))
	for i, x := range rs {
		need[i] = slices.DeleteFunc(restsOn(x), func(who []byte) bool {
			_, excluded := out[string(who)]
			return !excluded || hasID(stay, who)
		})
	}
	good, back := make([]bool, len(rs)), marksAt{}
	for more := true; more; {
		more = false
		for i, x := range rs {
			if good[i] || slices.ContainsFunc(need[i], func(who []byte) bool { return back[string(who)] <= out[string(who)] }) {
				continue
			}
			good[i], more = true, true
			saidBy([]Renewal{x.Renewal}, false, back)
		}
	}
	return good
}

// renewalsSaid is what a row of renewals has said so far, newest first: the keys by ID, and who is
// excluded and readmitted.
type renewalsSaid struct {
	keys      map[string]RenewalKey
	out, back marksAt
}

func newRenewalsSaid() *renewalsSaid {
	return &renewalsSaid{map[string]RenewalKey{}, marksAt{}, marksAt{}}
}

// saysMore adds x to what was said; true if that was something new. Keys that no longer open anything and
// marks that no longer last at the time of the newest renewal do not count.
func saysMore(said *renewalsSaid, x Renewal, live []RenewalKey, newest uint64) bool {
	more := false
	for _, k := range x.Keys {
		if old, ok := said.keys[string(k.ID)]; namesKey(live, k.ID) && (!ok || higherKey(k, old)) {
			said.keys[string(k.ID)] = k
			more = true
		}
	}
	for _, m := range x.Marks {
		out, back := said.out[string(m.Who)], said.back[string(m.Who)]
		switch {
		case !markLasts(m.At, newest):
		case m.Out && m.At > out && m.At >= back:
			said.out[string(m.Who)] = m.At
			more = true
		case !m.Out && m.At > max(out, back):
			said.back[string(m.Who)] = m.At
			more = true
		}
	}
	return more
}

// settleRing puts the ring in order: it leaves out renewals that say nothing the newer ones of the same
// signer do not say as well, and keys that no longer open anything. What only another one repeats stays:
// that one may be excluded later. Beyond 16 one after the other goes (oneTooMany). The exclusions of all
// that go, also of those in gone, stay in r.Left, except those of firm. used is the key that was in use
// before (usedKey): it stays as r.Last if no renewal gives the node another one, so it never goes back to a
// key that was replaced long ago and that nobody else accepts any more.
func settleRing(r *KeyRing, nowMs uint64, firm [][]byte, gone []KnownRenewal, used *RenewalKey) {
	sorted := slices.SortedStableFunc(slices.Values(r.Renewals), func(a, b KnownRenewal) int {
		return cmp.Or(cmp.Compare(b.Renewal.At, a.Renewal.At), bytes.Compare(b.Entry.Note, a.Entry.Note))
	})
	rs := renewalsOnly(sorted)
	live, newest := liveWith(r, nowMs, used), newestAt(rs)
	all, each := newRenewalsSaid(), map[string]*renewalsSaid{}
	repeats := make([]bool, len(rs))
	var kept []int // in sorted
	for i, x := range rs {
		own := each[string(x.Signer)]
		if own == nil {
			own = newRenewalsSaid()
			each[string(x.Signer)] = own
		}
		more := saysMore(own, x, live, newest)
		repeats[i] = !saysMore(all, x, live, newest)
		if more {
			kept = append(kept, i)
		}
	}
	for len(kept) > MaxRenewals {
		i := oneTooMany(sorted, kept, repeats)
		kept = slices.DeleteFunc(kept, func(k int) bool { return k == i })
	}
	r.Renewals, gone = nil, slices.Clone(gone)
	for i, x := range sorted {
		if slices.Contains(kept, i) {
			r.Renewals = append(r.Renewals, x)
		} else {
			gone = append(gone, x)
		}
	}
	names := RingKeys(r)
	stays := map[string]bool{} // by ID in hex, as r.Keys
	for _, k := range names {
		stays[hex.EncodeToString(k.ID)] = namesKey(live, k.ID)
	}
	r.Last = nil
	if used != nil && !slices.ContainsFunc(liveWith(r, nowMs, used), func(k RenewalKey) bool { return k.From <= nowMs && namesKey(names, k.ID) }) {
		r.Last = used
		stays[hex.EncodeToString(used.ID)] = true
	}
	maps.DeleteFunc(r.Keys, func(id string, _ HeldKey) bool { return !stays[id] })
	slices.SortStableFunc(gone, func(a, b KnownRenewal) int {
		return cmp.Or(cmp.Compare(a.Renewal.At, b.Renewal.At), bytes.Compare(a.Entry.Note, b.Entry.Note))
	})
	more := make([]LeftMarks, len(gone))
	for i, x := range gone {
		more[i] = outOf(x)
	}
	leaveMarks(r, more, marksOfIDs(firm))
}

// oneTooMany: which of these renewals goes: the peer on whose word the most are here gives one up, of
// these again the next one on the path, down to the signer; first those that only repeat others, then the
// oldest. Otherwise a thief could push out what others have said, also with invented signers. from are
// the ones that are left, in sorted, newest first.
func oneTooMany(sorted []KnownRenewal, from []int, repeats []bool) int {
	paths := map[int]string{}
	longest := 0
	for _, i := range from {
		paths[i] = string(slices.Concat(restsOn(sorted[i])...))
		longest = max(longest, len(paths[i]))
	}
	for end := 16; end <= longest; end += 16 {
		group := func(i int) string { return paths[i][:min(end, len(paths[i]))] }
		size, most := map[string]int{}, 0
		for _, i := range from {
			size[group(i)]++
			most = max(most, size[group(i)])
		}
		from = slices.DeleteFunc(slices.Clone(from), func(i int) bool { return size[group(i)] < most })
	}
	for _, i := range slices.Backward(from) {
		if repeats[i] {
			return i
		}
	}
	return from[len(from)-1]
}

// markWords are whom somebody excludes, or others on whose word it is here, by Who.
type markWords map[string]RenewalMark

// addWord: the later one counts, at the same time the own word of a signer.
func addWord(all markWords, m RenewalMark) {
	if old, ok := all[string(m.Who)]; !ok || m.At > old.At || (m.At == old.At && m.Own) {
		all[string(m.Who)] = m
	}
}

// wordsIn are exclusions by the one on whose word they are here.
func wordsIn(ls []LeftMarks) map[string]markWords {
	all := map[string]markWords{}
	for _, l := range ls {
		if all[string(l.By)] == nil {
			all[string(l.By)] = markWords{}
		}
		for _, m := range l.Marks {
			addWord(all[string(l.By)], m)
		}
	}
	return all
}

// outsOf are the exclusions of the renewals of the ring.
func outsOf(r *KeyRing) []LeftMarks {
	out := make([]LeftMarks, len(r.Renewals))
	for i, x := range r.Renewals {
		out[i] = outOf(x)
	}
	return out
}

// leaveMarks adds exclusions to what is left, one after the other, without those that a renewal of the
// ring says as well on the word of the same one, and without the marks in except. For each one at most
// 1000 stay: the own words of the signers, then those added last, then the latest. If all together are too
// many, everybody may keep equally many: so whoever has said little loses nothing.
func leaveMarks(r *KeyRing, more []LeftMarks, except [][]byte) {
	newest, says := newestAt(renewalsIn(r)), wordsIn(outsOf(r))
	all := map[string][]RenewalMark{}
	for _, l := range slices.Concat(r.Left, more) {
		by, fresh := string(l.By), markWords{}
		for _, m := range l.Marks {
			x, ok := says[by][string(m.Who)]
			known := ok && (x.At > m.At || (x.At == m.At && (x.Own || !m.Own)))
			if markLasts(m.At, newest) && !known && !hasID(except, m.Who) {
				addWord(fresh, m)
			}
		}
		var old []RenewalMark
		for _, m := range all[by] {
			if _, ok := fresh[string(m.Who)]; ok {
				addWord(fresh, m)
			} else {
				old = append(old, m)
			}
		}
		slices.SortFunc(old, latestFirst)
		row := append(slices.SortedFunc(maps.Values(fresh), latestFirst), old...)
		// a stable order: of the own words, and of the others, those just added come first
		slices.SortStableFunc(row, func(a, b RenewalMark) int {
			if a.Own == b.Own {
				return 0
			}
			return ownFirst(a, b)
		})
		all[by] = row[:min(len(row), MaxRenewalMarks)]
	}
	sum := func(most int) (n int) {
		for _, marks := range all {
			n += min(len(marks), most)
		}
		return n
	}
	most := MaxRenewalMarks
	for sum(most) > MaxLeftMarks {
		most--
	}
	r.Left = nil
	for _, by := range slices.Sorted(maps.Keys(all)) {
		if marks := all[by][:min(len(all[by]), most)]; len(marks) > 0 {
			slices.SortFunc(marks, byWho)
			r.Left = append(r.Left, LeftMarks{By: []byte(by), Marks: marks})
		}
	}
}

// MergeKeyRing adds what r knows to another ring of the same network, e.g. from its file, and goes on
// with that; true if there was something new. Whoever may write the file is trusted, as at the start: if
// two exclude each other, the file has the last word, but not over those in firm (FirmIDs). What else
// those have excluded who no longer count, stays.
func MergeKeyRing(r, from *KeyRing, nowMs uint64, firm [][]byte) bool {
	if len(from.Renewals) == 0 {
		return false
	}
	old, next := copyRing(r), copyRing(from)
	settleRing(old, nowMs, firm, nil, usedKey(old, nowMs))
	settleRing(next, nowMs, firm, nil, usedKey(next, nowMs))
	stay := marksOfIDs(firm)
	keys := []string{old.Start}
	for _, k := range old.Keys {
		keys = append(keys, k.Key)
	}
	rest := slices.Clone(old.Left)
	for _, x := range slices.Backward(old.Renewals) {
		took := ""
		if !slices.ContainsFunc(restsOn(x), func(who []byte) bool { return !hasID(stay, who) && IsMarkedOut(next, who) }) {
			took = TakeRenewal(next, x.Entry, keys, nowMs, func(Renewal, RenewalEntry) (RenewalTrust, bool) {
				return RenewalTrust{By: x.By, Firm: firm}, true
			})
		}
		if took != "ok" && took != "known" {
			rest = append(rest, outOf(x))
		}
	}
	except := stay
	for _, x := range from.Renewals {
		except = append(except, restsOn(x)...)
	}
	leaveMarks(next, rest, except)
	// what this node has had and used it knows better than the file
	used := usedKey(old, nowMs)
	for id, k := range old.Keys {
		if _, ok := next.Keys[id]; ok || (used != nil && id == hex.EncodeToString(used.ID)) {
			next.Keys[id] = k
		}
	}
	if used == nil {
		used = usedKey(next, nowMs)
	}
	settleRing(next, nowMs, firm, nil, used)
	before, err1 := EncodeKeyRing(old)
	after, err2 := EncodeKeyRing(next)
	*r = *next
	return err1 != nil || err2 != nil || !bytes.Equal(before, after)
}

// ownMarks are the changes of a new renewal, each peer or root once. Whoever signs counts again itself:
// otherwise the new renewal would say that its own signer is excluded.
func ownMarks(r *KeyRing, s RenewalSigner, at uint64, c RenewalChange) []RenewalMark {
	all := markWords{}
	add := func(id []byte, out bool) {
		who := RenewalMarkOf(id)
		all[string(who)] = RenewalMark{Who: who, At: at, Out: out, Own: true}
	}
	if id := signerID(s); IsExcluded(r, id) {
		add(id, false)
	}
	for _, id := range c.Back {
		add(id, false)
	}
	for _, id := range c.Out {
		add(id, true)
	}
	return slices.SortedFunc(maps.Values(all), byWho)
}

// passedOn: the marks a renewal of signer (its ID) has, more, its changes, included: every exclusion the
// ring has heard of, but a readmission only if it was its own. A copy would outlive the word of the one it
// is from: if a thief has readmitted itself in advance, the copy of an honest node would undo the
// exclusion that follows. Whoever is excluded in the same renewal no longer counts: whom they had
// readmitted is out again. What the signer has excluded itself stays its own word, unless it has
// readmitted them since.
func passedOn(r *KeyRing, nowMs uint64, signer []byte, more []RenewalMark, firm [][]byte) []RenewalMark {
	out, good := exclusions(r), renewalsIn(r)
	excludes, named := false, map[string]bool{}
	for _, m := range more {
		named[string(m.Who)] = true
		if m.Out {
			raiseMark(out, m.Who, m.At)
			excludes = true
		}
	}
	if excludes {
		counts := counting(r.Renewals, out, append([][]byte{signer}, firm...))
		good = nil
		for i, x := range r.Renewals {
			if counts[i] {
				good = append(good, x.Renewal)
			}
		}
	}
	back, own := saidBy(good, false, nil), marksAt{}
	for _, x := range good {
		if bytes.Equal(x.Signer, signer) {
			saidBy([]Renewal{x}, false, own)
		}
	}
	words := wordsIn(append(outsOf(r), r.Left...))[string(RenewalMarkOf(signer))]
	var still, mine []RenewalMark
	for who, at := range out {
		if markLasts(at, nowMs) && !named[who] && at >= back[who] {
			w := words[who]
			still = append(still, RenewalMark{Who: []byte(who), At: at, Out: true, Own: w.Own && w.At >= own[who]})
		}
	}
	for who, at := range own {
		if since, excluded := out[who]; markLasts(at, nowMs) && !named[who] && (!excluded || at > since) {
			mine = append(mine, RenewalMark{Who: []byte(who), At: at, Own: true})
		}
	}
	slices.SortFunc(mine, latestFirst)
	all := slices.Concat(more, inTurn(r, still), mine)
	all = all[:min(len(all), MaxRenewalMarks)]
	slices.SortFunc(all, byWho)
	return all
}

// inTurn orders exclusions as they go into a renewal if there are too many: the first one that is here
// because of each peer, then the second one of each, and so on; for each peer first the own words of the
// signers, then what they have copied, always the latest first. So a thief who excludes 1000 invented ones
// does not push out those of the others, also if nobody here knows any more who has said them first.
func inTurn(r *KeyRing, marks []RenewalMark) []RenewalMark {
	turn := map[string]int{}
	for _, m := range marks {
		turn[string(m.Who)] = math.MaxInt
	}
	for _, said := range wordsIn(append(outsOf(r), r.Left...)) {
		maps.DeleteFunc(said, func(who string, _ RenewalMark) bool { _, wanted := turn[who]; return !wanted })
		for i, m := range slices.SortedFunc(maps.Values(said), ownFirst) {
			turn[string(m.Who)] = min(turn[string(m.Who)], i)
		}
	}
	slices.SortFunc(marks, func(a, b RenewalMark) int {
		return cmp.Or(cmp.Compare(turn[string(a.Who)], turn[string(b.Who)]), latestFirst(a, b))
	})
	return marks
}
