package alligator

// What stays of renewals the ring no longer has (SPEC 2.6): the exclusions in KeyRing.Left, how many, and
// what a full renewal says about them. Same cases in js/src/renewals.test.ts.

import (
	"bytes"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// madeUp is the ID of an invented peer.
func madeUp(i int) []byte {
	return append(bytes.Repeat([]byte{byte(i >> 8)}, 17), bytes.Repeat([]byte{byte(i)}, 17)...)
}

// madeUps are n of them, from this number on.
func madeUps(from, n int) [][]byte {
	out := make([][]byte, n)
	for i := range out {
		out[i] = madeUp(from + i)
	}
	return out
}

func leftSigner(t *testing.T, b byte) RenewalSigner { return classicSigner(t, seedOf(b)) }

// leftTake makes a renewal of this signer from a ring and takes it into another one.
func leftTake(t *testing.T, r, from *KeyRing, s byte, now uint64, c RenewalChange) Renewal {
	t.Helper()
	e, key := mustMakeRenewal(t, from, leftSigner(t, s), now, c, "")
	wantEqual(t, "taken", TakeRenewal(r, e, []string{key}, now, anySigner), "ok")
	x, err := VerifyRenewal(e)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

// leftBy is what is left on the word of the one with this mark.
func leftBy(r *KeyRing, by []byte) []RenewalMark {
	for _, l := range r.Left {
		if bytes.Equal(l.By, by) {
			return l.Marks
		}
	}
	return nil
}

func countOut(r *KeyRing, ids [][]byte) (n int) {
	for _, id := range ids {
		if IsExcluded(r, id) {
			n++
		}
	}
	return n
}

// leftAgain: the file keeps what is left.
func leftAgain(t *testing.T, r *KeyRing) {
	t.Helper()
	again, err := DecodeKeyRing(mustEncodeRing(t, r), r.Start)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(again.Left, r.Left) {
		t.Error("the file says something else about what is left")
	}
}

// Of one signer at most 1000 exclusions, first those of its last renewal, then the latest; the own words
// of the signers stay, although the copies are newer.
func TestRingLeftOfOne(t *testing.T) {
	r, thief := CreateKeyRing("start"), leftSigner(t, 0x21).Root.ID
	leftTake(t, r, CreateKeyRing("start"), 0x21, renewNow, RenewalChange{Out: madeUps(0, 600)})
	leftTake(t, r, CreateKeyRing("start"), 0x21, renewNow+1, RenewalChange{Out: madeUps(600, 600)})
	x := leftTake(t, r, r, 7, renewNow+10, RenewalChange{Out: [][]byte{thief}})
	wantEqual(t, "renewals and what is left", []int{len(r.Renewals), len(r.Left), len(leftBy(r, RenewalMarkOf(thief)))}, []int{1, 1, 1000})
	wantEqual(t, "marks", len(x.Marks), 1000)
	wantEqual(t, "the last renewal in full, 400 of the first", []int{countOut(r, madeUps(600, 600)), countOut(r, madeUps(0, 600))}, []int{600, 400})
	leftAgain(t, r)
	other := RenewalMarkOf(madeUp(9000))
	l := LeftMarks{By: other}
	for i, id := range madeUps(5000, 1200) {
		m := RenewalMark{Who: RenewalMarkOf(id), At: renewNow, Out: true}
		if i >= 600 {
			m.At, m.Own = renewNow-1000, true
		}
		l.Marks = append(l.Marks, m)
	}
	r.Left = []LeftMarks{l}
	leftTake(t, r, r, 7, renewNow+20, RenewalChange{})
	row := leftBy(r, other)
	own := slices.DeleteFunc(slices.Clone(row), func(m RenewalMark) bool { return !m.Own })
	wantEqual(t, "all and own words", []int{len(row), len(own)}, []int{1000, 600})
}

// Own words that are left stay, although a renewal of the same signer leaves later with 1000 newer copies.
func TestRingLeftOwnBeforeCopies(t *testing.T) {
	r, src := CreateKeyRing("start"), CreateKeyRing("start")
	l := LeftMarks{By: RenewalMarkOf(leftSigner(t, 0x22).Root.ID)}
	for _, id := range madeUps(5000, 600) {
		l.Marks = append(l.Marks, RenewalMark{Who: RenewalMarkOf(id), At: renewNow - 1000, Out: true, Own: true})
	}
	r.Left = []LeftMarks{l}
	leftTake(t, src, CreateKeyRing("start"), 0x21, renewNow, RenewalChange{Out: madeUps(0, 1000)})
	isOwn := func(m RenewalMark) bool { return m.Own }
	x := leftTake(t, r, src, 0x22, renewNow+1, RenewalChange{})
	wantEqual(t, "copies", []any{len(x.Marks), slices.ContainsFunc(x.Marks, isOwn)}, []any{1000, false})
	leftTake(t, r, r, 7, renewNow+10, RenewalChange{Out: [][]byte{leftSigner(t, 0x22).Root.ID}})
	wantEqual(t, "the renewal with the copies has left", []int{len(r.Renewals), len(r.Left)}, []int{1, 1})
	row := leftBy(r, l.By)
	wantEqual(t, "all and own words", []int{len(row), len(slices.DeleteFunc(slices.Clone(row), isOwn))}, []int{1000, 400})
}

// What is only left of others is not missing in the renewals; whoever signs would say it.
func TestSayAllWithoutWhatIsLeft(t *testing.T) {
	r := CreateKeyRing("start")
	x := leftTake(t, r, r, 7, renewNow, RenewalChange{Out: [][]byte{madeUp(1)}})
	r.Left = []LeftMarks{{By: RenewalMarkOf(madeUp(9)), Marks: []RenewalMark{{Who: RenewalMarkOf(madeUp(2)), At: renewNow, Out: true, Own: true}}}}
	wantEqual(t, "without and with a signer", []bool{SayAll(r, []Renewal{x}, renewNow, nil), SayAll(r, []Renewal{x}, renewNow, leftSigner(t, 7).Root.ID)}, []bool{true, false})
}

// At most 16000 all together: everybody may keep equally many, so whoever has said little loses nothing.
func TestRingLeftOfAll(t *testing.T) {
	r := CreateKeyRing("start")
	leftTake(t, r, r, 0x21, renewNow, RenewalChange{})
	mark := func(i int, at uint64) RenewalMark {
		return RenewalMark{Who: RenewalMarkOf(madeUp(i)), At: at, Out: true, Own: true}
	}
	for i := range 18 { // 17 have excluded 1000 each, the later ones with the smaller number, and one only two
		l := LeftMarks{By: RenewalMarkOf(madeUp(100 + i))}
		if i == 5 {
			l.Marks = []RenewalMark{mark(5, renewNow-5000), mark(6, renewNow-6000)}
		} else {
			for k := range 1000 {
				l.Marks = append(l.Marks, mark(1000*(i+1)+k, renewNow-uint64(k)))
			}
		}
		r.Left = append(r.Left, l)
	}
	x := leftTake(t, r, r, 7, renewNow, RenewalChange{})
	of := func(i int) int { return len(leftBy(r, RenewalMarkOf(madeUp(100+i)))) }
	wantEqual(t, "17 * 941 + 2 = 15999", []int{len(r.Left), of(5), of(0), of(17)}, []int{18, 2, 941, 941})
	wantEqual(t, "who has said little", countOut(r, [][]byte{madeUp(5), madeUp(6)}), 2)
	out := func(k int) bool { // and not only because the new renewal says so
		return IsExcluded(r, madeUp(1000+k)) && !marksOut(x, RenewalMarkOf(madeUp(1000+k)))
	}
	wantEqual(t, "the latest stay", []bool{out(940), out(941)}, []bool{true, false})
	leftAgain(t, r)
}

// The key of a thief goes with its renewal, and nobody can say more than fits into a renewal.
func TestRingLeftNoKey(t *testing.T) {
	r, thief := CreateKeyRing("start"), leftSigner(t, 0x21)
	leftTake(t, r, CreateKeyRing("start"), 0x21, renewNow, RenewalChange{})
	leftTake(t, r, CreateKeyRing("start"), 7, renewNow+1, RenewalChange{Out: [][]byte{thief.Root.ID}})
	wantEqual(t, "keys", []int{len(r.Keys), len(RingAt(r, renewNow+1).Accept)}, []int{1, 2})
	// 1000 and its own readmission
	if _, _, err := MakeRenewal(r, thief, renewNow, RenewalChange{Out: madeUps(0, 1000)}, ""); err == nil || !strings.Contains(err.Error(), "at most 1000 exclusions and readmissions at once") {
		t.Errorf("1001 changes: %v", err)
	}
	if _, _, err := MakeRenewal(r, thief, renewNow, RenewalChange{Out: madeUps(0, 999)}, ""); err != nil {
		t.Errorf("1000 changes: %v", err)
	}
}

// A full renewal is a reason for another one only if its signer did not know who says more.
func TestRingMissesInFull(t *testing.T) {
	r, other, later := CreateKeyRing("start"), CreateKeyRing("start"), uint64(renewNow+100*86_400_000)
	for i := range 2 {
		leftTake(t, r, CreateKeyRing("start"), 0x21+byte(i), renewNow+uint64(i), RenewalChange{Out: madeUps(700*i, 700)})
	}
	wantEqual(t, "two that do not know each other", MissesExclusion(r, renewNow), true)
	leftTake(t, r, r, 7, renewNow+10, RenewalChange{})
	wantEqual(t, "one that knows both cannot name all 1400: that is enough", MissesExclusion(r, renewNow+10), false)
	wantEqual(t, "nor once the keys of the others no longer apply", MissesExclusion(r, later), false)
	e, key := mustMakeRenewal(t, other, leftSigner(t, 7), renewNow+5, RenewalChange{Out: [][]byte{madeUp(5000)}}, "")
	wantEqual(t, "taken", TakeRenewal(r, e, []string{key}, renewNow+20, anySigner), "ok")
	wantEqual(t, "one more that it did not know", MissesExclusion(r, renewNow+20), true)
	wantEqual(t, "a new one would not name its key any more either", MissesExclusion(r, later), false)
	leftTake(t, r, r, 7, renewNow+30, RenewalChange{})
	wantEqual(t, "made up for", []bool{MissesExclusion(r, renewNow+30), IsExcluded(r, madeUp(5000))}, []bool{false, true})
}

// What the signer of a full renewal knew and has left out is no reason for another one, also if it would
// be its turn now, because somebody has signed again without a new key and copied it.
func TestRingMissesLeftOut(t *testing.T) {
	r, other := CreateKeyRing("start"), CreateKeyRing("start")
	take := func(e RenewalEntry, keys ...string) {
		t.Helper()
		wantEqual(t, "taken", TakeRenewal(r, e, keys, renewNow+20, anySigner), "ok")
	}
	first, key := mustMakeRenewal(t, CreateKeyRing("start"), leftSigner(t, 3), renewNow-5, RenewalChange{}, "")
	take(first, key)
	early, key2 := mustMakeRenewal(t, CreateKeyRing("start"), leftSigner(t, 2), renewNow, RenewalChange{Out: madeUps(0, 400)}, "")
	take(early, key2)
	wantEqual(t, "taken", TakeRenewal(other, first, []string{key}, renewNow, anySigner), "ok")
	wantEqual(t, "taken", TakeRenewal(other, early, []string{key2}, renewNow, anySigner), "ok")
	leftTake(t, r, CreateKeyRing("start"), 2, renewNow+1, RenewalChange{Out: madeUps(1000, 700)})
	leftTake(t, r, CreateKeyRing("start"), 1, renewNow+2, RenewalChange{Out: madeUps(2000, 700)})
	x := leftTake(t, r, r, 7, renewNow+10, RenewalChange{})
	wantEqual(t, "full, without the early ones", []any{len(x.Marks), marksOut(x, RenewalMarkOf(madeUp(0))), IsExcluded(r, madeUp(0))}, []any{1000, false, true})
	again, err := ResignRenewal(other, leftSigner(t, 3), renewNow+3)
	if err != nil {
		t.Fatal(err)
	}
	take(again)
	wantEqual(t, "no reason", MissesExclusion(r, renewNow+20), false)
	wantEqual(t, "in the next renewal", marksOut(leftTake(t, r, r, 7, renewNow+30, RenewalChange{}), RenewalMarkOf(madeUp(0))), true)
}

// A thief that has excluded somebody with a time a little ahead and is excluded itself: the others can
// renew at once all the same.
func TestRingLeftAhead(t *testing.T) {
	r, thief := CreateKeyRing("start"), leftSigner(t, 0x21).Root.ID
	ahead := uint64(renewNow + 4*60_000)
	e, key := mustMakeRenewal(t, CreateKeyRing("start"), leftSigner(t, 0x21), ahead, RenewalChange{Out: [][]byte{madeUp(1)}}, "")
	wantEqual(t, "taken", TakeRenewal(r, e, []string{key}, renewNow, anySigner), "ok")
	leftTake(t, r, CreateKeyRing("start"), 7, renewNow, RenewalChange{Out: [][]byte{thief}})
	x := leftTake(t, r, r, 7, renewNow+1000, RenewalChange{Back: [][]byte{madeUp(1)}})
	wantEqual(t, "later than what is left, so that the readmission counts", []any{x.At, IsExcluded(r, madeUp(1))}, []any{ahead + 1, false})
}

// A thief hands over the renewals of many invented signers: they share its place, and what the others
// have said stays, also in the next renewal.
func TestRingInventedSigners(t *testing.T) {
	r, now, by := CreateKeyRing("start"), uint64(renewNow), marksOf(9)
	step := func(s byte, from *KeyRing, c RenewalChange, by [][]byte) Renewal {
		t.Helper()
		now += 1000
		e, key := mustMakeRenewal(t, from, leftSigner(t, s), now, c, "")
		TakeRenewal(r, e, []string{key}, now, func(Renewal, RenewalEntry) (RenewalTrust, bool) { return RenewalTrust{By: by}, true })
		x, err := VerifyRenewal(e)
		if err != nil {
			t.Fatal(err)
		}
		return x
	}
	honest := [][]byte{madeUp(71), madeUp(72)}
	step(1, r, RenewalChange{Out: honest}, nil)
	step(9, CreateKeyRing("start"), RenewalChange{Out: [][]byte{leftSigner(t, 1).Root.ID}}, nil)
	for i := range 20 { // each of them excludes one, and then says nothing about it any more
		alone := CreateKeyRing("start")
		step(byte(100+i), alone, RenewalChange{Out: [][]byte{madeUp(200 + i)}}, by)
		step(byte(100+i), alone, RenewalChange{}, by)
	}
	wantEqual(t, "renewals and what is left", []int{len(r.Renewals), len(r.Left), countOut(r, honest)}, []int{MaxRenewals, 2, 2})
	x := step(2, r, RenewalChange{Out: append(outIDs(9), leftSigner(t, 9).Root.ID)}, nil)
	wantEqual(t, "after the exclusion of the thief", []int{len(r.Renewals), countOut(r, honest)}, []int{1, 2})
	for _, id := range honest {
		wantEqual(t, "in the next renewal", marksOut(x, RenewalMarkOf(id)), true)
	}
}

// An own word stays, although a later renewal of the same signer only copies it: made at a node that had
// heard it from somebody else.
func TestRingLeftOwnWord(t *testing.T) {
	who, one := RenewalMarkOf(madeUp(72)), leftSigner(t, 1)
	r, second, third := CreateKeyRing("start"), CreateKeyRing("start"), CreateKeyRing("start")
	e, key := mustMakeRenewal(t, r, one, renewNow, RenewalChange{Out: [][]byte{madeUp(72)}}, "")
	for _, x := range []*KeyRing{r, second} {
		wantEqual(t, "taken", TakeRenewal(x, e, []string{key}, renewNow, anySigner), "ok")
	}
	copied, key2 := mustMakeRenewal(t, second, leftSigner(t, 2), renewNow+1, RenewalChange{}, "")
	wantEqual(t, "taken", TakeRenewal(third, copied, []string{key2, key}, renewNow+1, anySigner), "ok")
	later, key3 := mustMakeRenewal(t, third, one, renewNow+2, RenewalChange{}, "")
	wantEqual(t, "taken", TakeRenewal(r, later, []string{key3}, renewNow+2, anySigner), "ok")
	wantEqual(t, "a copy", r.Renewals[0].Renewal.Marks, []RenewalMark{{Who: who, At: renewNow, Out: true}})
	wantEqual(t, "renewals and what is left", []any{len(r.Renewals), r.Left}, []any{1, []LeftMarks{{By: RenewalMarkOf(one.Root.ID), Marks: []RenewalMark{{Who: who, At: renewNow, Out: true, Own: true}}}}})
}

// Excluded and readmitted at the same time: the exclusion counts, also for the word of that one.
func TestRingSameTime(t *testing.T) {
	r, nine := CreateKeyRing("start"), leftSigner(t, 9).Root.ID
	leftTake(t, r, CreateKeyRing("start"), 9, renewNow-10, RenewalChange{Out: [][]byte{madeUp(1)}, Back: [][]byte{madeUp(2)}})
	leftTake(t, r, CreateKeyRing("start"), 1, renewNow, RenewalChange{Back: [][]byte{nine}})
	leftTake(t, r, CreateKeyRing("start"), 2, renewNow, RenewalChange{Out: [][]byte{nine}})
	wantEqual(t, "out, renewals, and what is left", []any{IsExcluded(r, nine), len(r.Renewals), len(leftBy(r, RenewalMarkOf(nine)))}, []any{true, 2, 1})
	leftTake(t, r, CreateKeyRing("start"), 9, renewNow+1, RenewalChange{}) // what is taken last stays in any case
	leftTake(t, r, CreateKeyRing("start"), 1, renewNow+2, RenewalChange{Back: [][]byte{nine}})
	leftTake(t, r, CreateKeyRing("start"), 9, renewNow+3, RenewalChange{})
	wantEqual(t, "readmitted later", []any{IsExcluded(r, nine), len(r.Renewals)}, []any{false, 5})
}

// A node that has only heard a copy of an exclusion passes it on, also against 1000 words of a thief, and
// although the thief says the same with an old time.
func TestRingCopyInFullRenewal(t *testing.T) {
	second := CreateKeyRing("start")
	leftTake(t, second, CreateKeyRing("start"), 1, renewNow, RenewalChange{Out: [][]byte{madeUp(9072)}})
	e, key := mustMakeRenewal(t, second, leftSigner(t, 2), renewNow+1000, RenewalChange{}, "")
	r := CreateKeyRing("start")
	wantEqual(t, "joins", TakeRenewal(r, e, []string{key}, renewNow+1000, anySigner), "ok")
	wantEqual(t, "a copy", r.Renewals[0].Renewal.Marks, []RenewalMark{{Who: RenewalMarkOf(madeUp(9072)), At: renewNow, Out: true}})
	early := CreateKeyRing("start")
	leftTake(t, early, early, 9, renewNow-1000, RenewalChange{Out: [][]byte{madeUp(9072)}})
	leftTake(t, r, early, 9, renewNow+2000, RenewalChange{Out: append(madeUps(0, 998), leftSigner(t, 2).Root.ID)})
	x := leftTake(t, r, r, 3, renewNow+3000, RenewalChange{Out: [][]byte{leftSigner(t, 9).Root.ID}})
	wantEqual(t, "marks", []any{len(x.Marks), marksOut(x, RenewalMarkOf(madeUp(9072)))}, []any{1000, true})
	wantEqual(t, "nothing is missing", MissesExclusion(r, renewNow+3000), false)
}

// Who asks for the own data also gets the times of the exclusions that are left on its word, each time once.
func TestPrivacyLeft(t *testing.T) {
	x, from, thief := renewNode(t, 1), [][]byte{RenewalMarkOf(peerOf(13))}, leftSigner(t, 9)
	take := func(s RenewalSigner, at uint64, by [][]byte, c RenewalChange) {
		t.Helper()
		e, key := mustMakeRenewal(t, CreateKeyRing(NodeRing(x.n.Keys).Start), s, at, c, "")
		ChangeRing(x.n.Keys, func(r *KeyRing) {
			took := TakeRenewal(r, e, []string{key}, x.now(), func(Renewal, RenewalEntry) (RenewalTrust, bool) { return RenewalTrust{By: by}, true })
			wantEqual(t, "taken", took, "ok")
		})
	}
	now := x.now()
	take(thief, now-3000, from, RenewalChange{Out: outIDs(21, 22)})
	take(thief, now-2000, from, RenewalChange{Out: outIDs(23)})
	take(leftSigner(t, 7), now-1000, nil, RenewalChange{Out: [][]byte{thief.Root.ID}})
	take(leftSigner(t, 8), now, from, RenewalChange{})
	wantEqual(t, "renewals and what is left", []int{len(NodeRing(x.n.Keys).Renewals), len(NodeRing(x.n.Keys).Left)}, []int{2, 1})
	wantEqual(t, "on its word", renewalsOf(x.n, peerOf(13)), []any{map[string]any{"out": nil, "time": nil, "waiting": nil, "signed": []any{}, "passed": []any{now, now - 2000, now - 3000}}})
	wantEqual(t, "of the signer only what it has signed", renewalsOf(x.n, thief.Root.ID)[0].(map[string]any)["signed"], []any{})
}
