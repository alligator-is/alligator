package alligator

import (
	"testing"
	"time"
)

// The pace over a way that is only calculated, in a time of its own. Same tests as in
// rust/src/fast_pace_tests.rs and js/src/fast-pace.test.ts.

const (
	paceSize  = 1000
	paceQueue = 128
)

type paceArrival struct{ at, waited int }

// runPace: an application that offers an item each millisecond, and a way with 20 ms in each direction that takes
// rate(ms) bytes a second. Gives back for each item that arrived when that was and how long it waited on the way,
// and how often isSlow was said. ahead 0: without a pace.
func runPace(ms int, ahead time.Duration, rate func(ms int) float64) (arrived []paceArrival, slow int) {
	start := time.Now()
	at := func(t int) time.Time { return start.Add(time.Duration(t) * time.Millisecond) }
	var p *pace
	if ahead > 0 {
		p = newPace(ahead)
	}
	var way, credits []int
	waiting, out, room := 0, paceQueue, 0.0
	for t := range ms {
		waiting = min(waiting+1, paceQueue)
		for len(credits) > 0 && credits[0] <= t {
			credits = credits[1:]
			out += paceStep
			if p != nil {
				paceCredit(p, at(t), paceStep)
			}
		}
		for waiting > 0 && out > 0 && (p == nil || mayPace(p, at(t))) {
			waiting--
			if p != nil {
				pacedOut(p, at(t), paceSize, paceQueue-out, waiting > 0)
			}
			out--
			way = append(way, t)
		}
		if p != nil && isSlow(p, at(t)) {
			slow++
		}
		if room += rate(t) / 1000; len(way) == 0 {
			room = 0
		}
		for room >= paceSize && len(way) > 0 {
			room -= paceSize
			arrived = append(arrived, paceArrival{t + 20, t - way[0]})
			way = way[1:]
			if len(arrived)%paceStep == 0 {
				credits = append(credits, t+40)
			}
		}
	}
	return arrived, slow
}

// paceSeen: the longest wait on the way, and how many bytes a second came through.
func paceSeen(arrived []paceArrival, from, to int) (waits int, rate float64) {
	n := 0
	for _, x := range arrived {
		if x.at >= from && x.at < to {
			n++
			waits = max(waits, x.waited)
		}
	}
	return waits, float64(n*paceSize) * 1000 / float64(to-from)
}

func constantRate(r float64) func(int) float64 { return func(int) float64 { return r } }

func TestPaceSlowWayDoesNotFillUp(t *testing.T) {
	free, _ := runPace(5000, 0, constantRate(125_000))
	if waits, _ := paceSeen(free, 2000, 5000); waits <= 900 { // the whole queue is on the way
		t.Errorf("%d ms without a pace", waits)
	}
	paced, slow := runPace(5000, 50*time.Millisecond, constantRate(125_000))
	if waits, rate := paceSeen(paced, 2000, 5000); waits > 170 || rate < 115_000 || slow < 2000 {
		t.Errorf("%d ms, %.0f bytes/s, slow for %d ms", waits, rate, slow)
	}
}

func TestPaceFreeWayIsNotHeldUp(t *testing.T) {
	arrived, slow := runPace(3000, 50*time.Millisecond, constantRate(10_000_000))
	if waits, rate := paceSeen(arrived, 500, 3000); waits > 2 || rate < 990_000 || slow != 0 {
		t.Errorf("%d ms, %.0f bytes/s, slow for %d ms", waits, rate, slow)
	}
}

func TestPaceSlowerAndFreeAgain(t *testing.T) {
	arrived, _ := runPace(6000, 50*time.Millisecond, func(ms int) float64 {
		if ms >= 2000 && ms < 4000 {
			return 60_000
		}
		return 2_000_000
	})
	if waits, rate := paceSeen(arrived, 2800, 4000); waits >= 400 || rate < 50_000 {
		t.Errorf("slow: %d ms, %.0f bytes/s", waits, rate)
	}
	if waits, rate := paceSeen(arrived, 4600, 6000); waits > 20 || rate < 950_000 {
		t.Errorf("free again: %d ms, %.0f bytes/s", waits, rate)
	}
}

// Items that were under way before the pace began are not confused with later ones.
func TestPaceOlderItemsFirst(t *testing.T) {
	start := time.Now()
	ms := func(n int) time.Time { return start.Add(time.Duration(n) * time.Millisecond) }
	p := newPace(50 * time.Millisecond)
	for i := range 10 {
		pacedOut(p, ms(100), paceSize, 5+i, true) // 5 were under way
	}
	paceCredit(p, ms(110), paceStep)
	wantEqual(t, "after one", []int{len(p.sent), p.bytes}, []int{7, 7 * paceSize})
	paceCredit(p, ms(130), paceStep)
	wantEqual(t, "after two", []int{len(p.sent), p.bytes}, []int{0, 0})
	wantEqual(t, "last trip", p.lastTrip, 30*time.Millisecond)
}
