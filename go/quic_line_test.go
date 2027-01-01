package alligator

import (
	"testing"
	"time"
)

// When datagrams say that their way is slow (PLANUNG FQ32); over a connection: TestDatagramsWithAShortQueue. Same tests
// as in rust/src/quic_line_tests.rs.

// Only the time counts for which something has waited in the place of the one that is dropped.
func TestWhenADroppedDatagramCounts(t *testing.T) {
	c, e := &RPCConn{}, &callEntry{callee: true, queue: 1}
	for _, x := range []struct {
		held  time.Duration
		stuck int
	}{{-time.Hour, 0}, {datagramHeld, 1}} { // an hour in the future: however long this test takes
		e.own, e.stuck = []fastItem{{held: time.Now().Add(-x.held)}}, nil
		keepOwn(c, e, fastItem{})
		if len(e.stuck) != x.stuck {
			t.Errorf("held for %v: %v", x.held, e.stuck)
		}
	}
	if time.Since(e.own[0].held) < datagramHeld || time.Since(e.own[0].since) > time.Minute {
		t.Error("the next one does not take over the time")
	}
}

func TestStuckAgainAndAgain(t *testing.T) {
	start := time.Now()
	at := func(ms int) time.Time { return start.Add(time.Duration(ms) * time.Millisecond) }
	for _, x := range []struct {
		name  string
		until int // dropped every 20 ms until then
		again int // and once more
		now   int
		stuck bool
		noted int
	}{
		{"for a moment", 700, 700, 700, false, 8},
		{"for longer", 1100, 1100, 1100, true, 12},
		{"not any more", 1100, 1100, 1400, false, 12},
		{"once more", 100, 2000, 2000, true, 3},
		{"once more, much later", 100, 4000, 4000, false, 1},
	} {
		var l []time.Time
		for ms := 0; ms <= x.until; ms += 20 {
			l = noteStuck(l, at(ms))
		}
		l = noteStuck(l, at(x.again))
		if staysStuck(l, at(x.now)) != x.stuck || len(l) != x.noted {
			t.Errorf("%s: %d noted", x.name, len(l))
		}
	}
}

// Each of it alone also happens where the way is free.
func TestWhenTheWayIsFull(t *testing.T) {
	now := time.Now()
	fast, half := uint64(90_000), uint64(40_000) // of 100 000
	for _, x := range []struct {
		late, last  time.Duration // how much longer it takes, and when the last item went out
		fast, lost  uint64
		stuck, slow bool
	}{
		{60 * time.Millisecond, 0, fast, 0, true, true},
		{60 * time.Millisecond, 0, fast, 9000, false, true},
		{60 * time.Millisecond, 0, fast, 0, false, false},                         // a longer way
		{40 * time.Millisecond, 0, fast, 9000, true, false},                       // over radio
		{60 * time.Millisecond, 0, half, 9000, true, false},                       // beside an upload
		{60 * time.Millisecond, 300 * time.Millisecond, fast, 9000, false, false}, // nothing is sent any more
		{60 * time.Millisecond, 300 * time.Millisecond, fast, 0, true, true},      // it is, but the way takes none
	} {
		l := []lineCount{{at: now.Add(-500 * time.Millisecond)}, {at: now.Add(-x.last), sent: 100_000}}
		if fullWay(l, lineCount{now, 100_000, x.fast, x.lost, 9}, x.late, x.stuck) != x.slow {
			t.Errorf("%+v", x)
		}
	}
}

func TestWhatWentOutInTheLastMoments(t *testing.T) {
	start := time.Now()
	at := func(ms int, sent, fast, lost, packets uint64) lineCount {
		return lineCount{start.Add(time.Duration(ms) * time.Millisecond), sent, fast, lost, packets}
	}
	for i, x := range []struct {
		before     []lineCount
		now        lineCount
		fast, many bool
	}{
		{nil, at(0, 9000, 9000, 9000, 9), false, false}, // nothing is known yet
		{[]lineCount{at(-900, 1000, 0, 0, 0)}, at(0, 61_000, 30_000, 3100, 3), true, true},
		{[]lineCount{at(-900, 1000, 0, 0, 0)}, at(0, 61_000, 29_000, 2900, 3), false, false},
		{[]lineCount{at(-900, 1000, 0, 0, 0)}, at(0, 21_000, 20_000, 2000, 2), true, false},                              // too few to say
		{[]lineCount{at(-900, 1000, 0, 5000, 5)}, at(0, 9000, 8000, 4000, 4), true, false},                               // one came after all
		{[]lineCount{at(-5000, 0, 0, 0, 0), at(-1000, 9000, 9000, 9000, 9)}, at(0, 19_000, 9000, 9000, 9), false, false}, // long ago
	} {
		if fast, many := mostlyFast(x.before, x.now), losesMany(x.before, x.now); fast != x.fast || many != x.many {
			t.Errorf("%d: %v %v", i, fast, many)
		}
	}
	var l []lineCount
	for i := range 100 {
		l = noteLine(l, at(i*20, 0, 0, 0, 0))
	}
	if first := l[0].at.Sub(start); len(l) > 20 || first > time.Second || first < 800*time.Millisecond {
		t.Errorf("%d kept, the first of %v", len(l), first)
	}
}
