package alligator

import (
	"slices"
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
// rate(ms) bytes a second. ahead 0: without a pace.
func runPace(ms int, ahead time.Duration, rate func(ms int) float64) (arrived []paceArrival, slow []int) {
	return runPaceOver(ms, paceQueue, 0, ahead, rate, func(int) int { return 20 })
}

// runPaceOver: with oneWay(ms) in each direction, and with pictures above 0 so many items each 33 ms. Gives back for
// each item that arrived when that was and how long it waited on the way, and when tellsSlow was said.
func runPaceOver(ms, queue, pictures int, ahead time.Duration, rate func(ms int) float64, oneWay func(ms int) int) (arrived []paceArrival, slow []int) {
	start := time.Now()
	at := func(t int) time.Time { return start.Add(time.Duration(t) * time.Millisecond) }
	var p *pace
	if ahead > 0 {
		p = newPace(ahead)
	}
	var way, credits, waiting []int // waiting: since when
	window := max(queue, StreamWindow)
	out, room := window, 0.0
	for t := range ms {
		for len(credits) > 0 && credits[0] <= t {
			credits = credits[1:]
			out += paceStep
			if p != nil {
				paceCredit(p, at(t), paceStep)
			}
		}
		offered := 1
		if pictures > 0 && t%33 != 0 {
			offered = 0
		} else if pictures > 0 {
			offered = pictures
		}
		for i := 0; i <= offered; i++ {
			if i > 0 {
				waiting = append(waiting, t)
			}
			if len(waiting) > queue {
				waiting = waiting[1:]
				if p != nil {
					p.droppedAt = at(t)
				}
			}
			for len(waiting) > 0 && out > 0 && (p == nil || mayPace(p, at(t))) {
				waiting = waiting[1:]
				if p != nil {
					pacedOut(p, at(t), paceSize, window-out, len(waiting) > 0)
				}
				out--
				way = append(way, t)
			}
		}
		waits := time.Duration(0)
		if len(waiting) > 0 {
			waits = at(t).Sub(at(waiting[0]))
		}
		if p != nil && tellsSlow(p, at(t), waits) {
			slow = append(slow, t)
		}
		if room += rate(t) / 1000; len(way) == 0 {
			room = 0
		}
		for room >= paceSize && len(way) > 0 {
			room -= paceSize
			arrived = append(arrived, paceArrival{t + oneWay(t), t - way[0]})
			way = way[1:]
			if len(arrived)%paceStep == 0 {
				credits = append(credits, t+2*oneWay(t))
			}
		}
		if len(way) == 0 {
			room = 0 // what the way could have taken is over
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

// paceMostWait: so long four of five waited on the way at most.
func paceMostWait(arrived []paceArrival, from, to int) int {
	var waited []int
	for _, x := range arrived {
		if x.at >= from && x.at < to {
			waited = append(waited, x.waited)
		}
	}
	slices.Sort(waited)
	return waited[len(waited)*4/5]
}

func constantRate(r float64) func(int) float64 { return func(int) float64 { return r } }

func TestPaceSlowWayDoesNotFillUp(t *testing.T) {
	free, _ := runPace(5000, 0, constantRate(125_000))
	if waits, _ := paceSeen(free, 2000, 5000); waits <= 900 { // the whole queue is on the way
		t.Errorf("%d ms without a pace", waits)
	}
	paced, slow := runPace(5000, 50*time.Millisecond, constantRate(125_000))
	if waits, rate := paceSeen(paced, 2000, 5000); waits > 170 || rate < 115_000 || len(slow) < 2000 {
		t.Errorf("%d ms, %.0f bytes/s, slow for %d ms", waits, rate, len(slow))
	}
}

func TestPaceFreeWayIsNotHeldUp(t *testing.T) {
	arrived, slow := runPace(3000, 50*time.Millisecond, constantRate(10_000_000))
	if waits, rate := paceSeen(arrived, 500, 3000); waits > 2 || rate < 990_000 || len(slow) != 0 {
		t.Errorf("%d ms, %.0f bytes/s, slow for %d ms", waits, rate, len(slow))
	}
}

func TestPaceSlowerAndFreeAgain(t *testing.T) {
	arrived, _ := runPace(9000, 50*time.Millisecond, func(ms int) float64 {
		if ms >= 2000 && ms < 7000 {
			return 60_000
		}
		return 2_000_000
	})
	// Until then what was on the way has gone through.
	if waits, rate := paceSeen(arrived, 5000, 7000); waits >= 400 || rate < 58_000 {
		t.Errorf("slow: %d ms, %.0f bytes/s", waits, rate)
	}
	if most := paceMostWait(arrived, 5000, 7000); most >= 200 {
		t.Errorf("slow: mostly %d ms", most)
	}
	if waits, rate := paceSeen(arrived, 7600, 9000); waits > 20 || rate < 950_000 {
		t.Errorf("free again: %d ms, %.0f bytes/s", waits, rate)
	}
}

// slowFrom: for how many ms the way was slow from then on.
func slowFrom(slow []int, from int) int {
	i, _ := slices.BinarySearch(slow, from)
	return len(slow) - i
}

// From one network to another: the CREDITs take longer, but nothing waits on the way.
func TestPaceLongerWay(t *testing.T) {
	arrived, slow := runPaceOver(10_000, paceQueue, 0, 50*time.Millisecond, constantRate(10_000_000), func(ms int) int {
		if ms < 3000 {
			return 20
		}
		return 60
	})
	if waits, rate := paceSeen(arrived, 5000, 10_000); waits > 2 || rate < 990_000 || slowFrom(slow, 5000) != 0 {
		t.Errorf("%d ms, %.0f bytes/s, slow for %d ms", waits, rate, slowFrom(slow, 5000))
	}
}

// Over WLAN hardly a trip is as short as the quickest. The CREDITs are late then, but nothing waits here.
func TestPaceTripThatVariesIsNotSlow(t *testing.T) {
	for _, x := range []struct{ ahead, by, queue, pictures int }{{20, 20, paceQueue, 0}, {50, 30, paceQueue, 0}, {20, 20, 1, 1}, {50, 30, 1, 1}} {
		_, slow := runPaceOver(10_000, x.queue, x.pictures, time.Duration(x.ahead)*time.Millisecond, constantRate(10_000_000), func(ms int) int {
			return 20 + ms*7%x.by
		})
		if late := slowFrom(slow, 1000); late != 0 {
			t.Errorf("%d ms ahead, up to %d ms longer, queue %d: slow for %d ms", x.ahead, x.by, x.queue, late)
		}
	}
}

// With a short queue the oldest is dropped before it gets old here.
func TestPaceSlowWithAShortQueue(t *testing.T) {
	for _, queue := range []int{1, 4} {
		for _, part := range []float64{0.3, 0.9} {
			rate := func(ms int) float64 {
				if ms < 3000 {
					return 10_000_000
				}
				return part * paceSize * 3 * 1000 / 33
			}
			_, slow := runPaceOver(10_000, queue, 3, 50*time.Millisecond, rate, func(int) int { return 20 })
			if before, then := slowBetween(slow, 0, 3000), slowFrom(slow, 5000); before != 0 || then <= 4000 {
				t.Errorf("queue %d, %v of what is sent: slow for %d ms, then for %d ms", queue, part, before, then)
			}
		}
	}
}

// What is known about the way without anything on it counts only for a time; it has to be looked at again.
func TestPaceStaysSlowDoesNotFillUpLater(t *testing.T) {
	arrived, slow := runPace(60_000, 50*time.Millisecond, func(ms int) float64 {
		if ms < 2000 {
			return 2_000_000
		}
		return 40_000
	})
	most := paceMostWait(arrived, 40_000, 60_000)
	if _, rate := paceSeen(arrived, 40_000, 60_000); most > 300 || rate < 38_000 || slowFrom(slow, 40_000) <= 19_000 {
		t.Errorf("%d ms, %.0f bytes/s, slow for %d ms", most, rate, slowFrom(slow, 40_000))
	}
}

// The longer the way, the later the sender learns what it did. It must not send too much, then nothing, and again.
func TestPaceFarAndSlowWayDoesNotRunDry(t *testing.T) {
	for _, x := range []struct {
		ahead, oneWay int
		slowly        float64
	}{{50, 50, 125_000}, {50, 100, 60_000}, {50, 100, 250_000}, {20, 100, 125_000}, {20, 100, 250_000}} {
		arrived, _ := runPaceOver(20_000, paceQueue, 0, time.Duration(x.ahead)*time.Millisecond, func(ms int) float64 {
			if ms < 3000 {
				return 5 * x.slowly
			}
			return x.slowly
		}, func(int) int { return x.oneWay })
		most := paceMostWait(arrived, 8000, 20_000)
		if _, rate := paceSeen(arrived, 8000, 20_000); rate < 0.97*x.slowly || most > 135 {
			t.Errorf("%+v: %.0f bytes/s, %d ms", x, rate, most)
		}
	}
}

// Two things at once: the way is slow, and then it becomes longer, too. The sender has to tell one from the other.
func TestPaceSlowerAndThenLongerWay(t *testing.T) {
	for _, x := range []struct {
		queue, ahead, before int
		slowly, least        float64
	}{
		{128, 60, 30, 60_000, 58_000},
		{128, 60, 60, 60_000, 58_000},
		{128, 20, 60, 125_000, 121_000},
		{24, 50, 60, 60_000, 58_000},
		{24, 60, 30, 125_000, 121_000},
		{16, 50, 30, 60_000, 58_000},
	} {
		arrived, _ := runPaceOver(40_000, x.queue, 0, time.Duration(x.ahead)*time.Millisecond, func(ms int) float64 {
			if ms < 3000 {
				return 5 * x.slowly
			}
			return x.slowly
		}, func(ms int) int {
			if ms < 8000 {
				return x.before
			}
			return 2 * x.before
		})
		most := paceMostWait(arrived, 28_000, 40_000)
		if _, rate := paceSeen(arrived, 28_000, 40_000); rate < x.least || most > 200 {
			t.Errorf("%+v: %.0f bytes/s, %d ms", x, rate, most)
		}
	}
}

// To see how long the way is now, the sender lets less out for a moment. Pictures must not stand still because of that.
func TestPacePicturesKeepComing(t *testing.T) {
	for _, rate := range []float64{500_000, 1_250_000} {
		arrived, slow := runPaceOver(10_000, paceQueue, 10, 50*time.Millisecond, constantRate(rate), func(ms int) int {
			if ms < 3000 {
				return 20
			}
			return 60
		})
		pause, last := 0, 0
		for _, x := range arrived {
			if x.at >= 3200 && last > 0 {
				pause = max(pause, x.at-last)
			}
			last = x.at
		}
		if pause >= 120 || slow[len(slow)-1] >= 8500 {
			t.Errorf("%.0f bytes/s: nothing for %d ms, slow until %d ms", rate, pause, slow[len(slow)-1])
		}
	}
}

// slowBetween: for how many ms of these the way was slow.
func slowBetween(slow []int, from, to int) int { return slowFrom(slow, from) - slowFrom(slow, to) }

// Where 8 items take long, holding back for a look costs a pause. So nothing is held back at first: Slow is said all
// the time.
func TestPaceWaitsWithALook(t *testing.T) {
	_, slow := runPace(9000, 50*time.Millisecond, func(ms int) float64 {
		if ms < 2000 {
			return 2_000_000
		}
		return 37_500
	})
	if first, then := slowBetween(slow, 3000, 6000), slowFrom(slow, 6000); first <= 2900 || then >= 2000 {
		t.Errorf("slow for %d ms, then for %d ms", first, then)
	}
}

// If hardly anything is under way by itself for a moment, the look costs nothing.
func TestPaceSeesALongerWayWithoutHoldingBack(t *testing.T) {
	_, slow := runPaceOver(12_000, paceQueue, 3, 50*time.Millisecond, constantRate(500_000), func(ms int) int {
		if ms < 3000 {
			return 60
		}
		return 120
	})
	if first, late := slowBetween(slow, 3500, 4500), slowFrom(slow, 6000); first != 1000 || late != 0 {
		t.Errorf("slow for %d ms, later for %d ms", first, late)
	}
}

// An application that stops is not told for ever that the way is slow.
func TestPaceSlowEnds(t *testing.T) {
	start := time.Now()
	ms := func(n int) time.Time { return start.Add(time.Duration(n) * time.Millisecond) }
	p := newPace(50 * time.Millisecond)
	for i := range 24 {
		pacedOut(p, ms(0), paceSize, i, true)
	}
	for _, at := range []int{40, 200, 360} {
		paceCredit(p, ms(at), paceStep)
	}
	wantEqual(t, "nothing under way", []bool{isSlow(p, ms(361)), isSlow(p, ms(859)), isSlow(p, ms(860))}, []bool{true, true, false})
	half := 25 * time.Millisecond
	wantEqual(t, "told", []bool{tellsSlow(p, ms(361), 0), tellsSlow(p, ms(361), half-1), tellsSlow(p, ms(361), half)}, []bool{false, false, true})
	p.holds = true // now the sender itself lets less out, to see how long the way is
	wantEqual(t, "told while it looks", tellsSlow(p, ms(361), time.Second), false)
	p.holds = false
	for i := range 8 {
		pacedOut(p, ms(1000), paceSize, i, true)
	}
	wantEqual(t, "those do not arrive", []bool{isSlow(p, ms(1065)), isSlow(p, ms(1066)), isSlow(p, ms(9000))}, []bool{false, true, true})
}

// Only what may still be the best is kept.
// The library confirms 8 items at a time, another one may confirm more with one CREDIT.
func TestPaceOneCreditForAllWhileLooking(t *testing.T) {
	start := time.Now()
	p, now := newPace(50*time.Millisecond), start
	send := func() {
		for len(p.sent) < 64 && mayPace(p, now) {
			pacedOut(p, now, paceSize, 0, true)
		}
	}
	for range 40 {
		send()
		now = now.Add(10 * time.Millisecond)
		paceCredit(p, now, paceStep)
	}
	for p.look == nil || !p.look.forced || p.look.before <= 0 || len(p.sent) < p.look.before+16 {
		if now.Sub(start) > 30*time.Second {
			t.Fatal("no look")
		}
		send()
		now = now.Add(5 * time.Millisecond)
		if len(p.sent) >= paceStep && now.Sub(p.sent[paceStep-1].at) >= 300*time.Millisecond {
			paceCredit(p, now, paceStep)
		}
	}
	paceCredit(p, now, len(p.sent))
	if p.look.before != 0 || !mayPace(p, now) {
		t.Errorf("%d before the look", p.look.before)
	}
	if send(); len(p.sent) < paceStep { // the next CREDIT can come
		t.Errorf("%d under way", len(p.sent))
	}
}

// Before the first look no CREDIT has come, so nothing can have waited.
func TestPaceFirstLook(t *testing.T) {
	start := time.Now()
	at := func(ms int) time.Time { return start.Add(time.Duration(ms) * time.Millisecond) }
	p := newPace(50 * time.Millisecond)
	for i := range 16 {
		pacedOut(p, at(i/8*250), paceSize, 0, false)
	}
	paceCredit(p, at(300), paceStep) // 300 ms
	paceCredit(p, at(310), paceStep) // 60 ms
	if p.longer != 300*time.Millisecond {
		t.Errorf("longer: %v", p.longer)
	}
}

func TestPaceKeepsLittle(t *testing.T) {
	start := time.Now()
	p := newPace(50 * time.Millisecond)
	for i := range 80_000 { // 10 a millisecond
		at := start.Add(time.Duration(i) * 100 * time.Microsecond)
		pacedOut(p, at, paceSize, 0, false)
		if i%8 == 7 {
			paceCredit(p, at.Add(time.Duration(5+i%3)*time.Millisecond), paceStep)
		}
	}
	if len(p.trips) >= 5 || len(p.rates) >= 50 || len(p.lately) >= 400 {
		t.Errorf("%d trips, %d rates, %d lately", len(p.trips), len(p.rates), len(p.lately))
	}
}

func TestWhichCreditsWiden(t *testing.T) {
	for _, x := range []struct {
		n, underWay, window uint64
		queue               int
		want                bool
	}{
		{48, 10, 16, 64, true},
		{4, 10, 16, 24, true}, // a queue of 24: two for 4
		{4, 10, 20, 24, true},
		{4, 10, 24, 24, false}, // more than the queue
		{8, 10, 16, 24, false},
		{8, 7, 16, 24, true}, // for more than are under way
		{8, 7, 16, 16, false},
		{0, 10, 16, 64, true},
		{48, 10, 16, 0, true},
		{8, 10, 16, 0, false},
		{16, 16, 16, 1, false},
	} {
		if widens(x.n, x.underWay, x.window, x.queue) != x.want {
			t.Errorf("%+v", x)
		}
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

// maxCredit is the largest CREDIT a frame can carry.
const maxCredit = 1<<53 - 1

// A receiver that gives credits without end and confirms late: the sender still keeps no more than a "queue" can have
// under way, and goes on with the next CREDIT (FQ33).
func TestPaceCreditsWithoutEnd(t *testing.T) {
	now := time.Now()
	p := newPace(time.Hour)
	wantEqual(t, "ahead", p.ahead, time.Minute)
	send := func() {
		for i := 0; i < 10_000 && mayPace(p, now); i++ {
			pacedOut(p, now, paceSize, 0, true)
		}
	}
	send()
	wantEqual(t, "at first", len(p.sent), paceFirst)
	now = now.Add(time.Second)
	paceCredit(p, now, paceFirst)
	send()
	wantEqual(t, "without a CREDIT", len(p.sent), MaxFastQueue)
	now = now.Add(time.Second)
	paceCredit(p, now, paceStep)
	wantEqual(t, "after one", len(p.sent), MaxFastQueue-paceStep)
	send()
	wantEqual(t, "and again", len(p.sent), MaxFastQueue)
}

// Any CREDITs at any time: nothing breaks, the sender keeps little, and it goes on as soon as all is confirmed (FQ33).
func TestPaceRandomCredits(t *testing.T) {
	x := uint32(1)
	random := func(n int) int { // the same numbers in all three languages
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		return int(x % uint32(n))
	}
	most := 0
	for run := range 300 {
		now := time.Now()
		p := newPace(time.Duration([]int{0, 50, 1000, 100_000}[random(4)]) * time.Millisecond)
		for range 500 {
			now = now.Add(time.Duration([]int{0, 1, 3, 10, 40, 400}[random(6)]) * time.Millisecond)
			offered, underWay := random(40), random(20)
			for i := 0; i < offered && mayPace(p, now); i++ {
				pacedOut(p, now, 1+random(1024), underWay, i+1 < offered)
			}
			tellsSlow(p, now, time.Duration(random(100))*time.Millisecond)
			most = max(most, len(p.sent))
			if random(3) > 0 {
				paceCredit(p, now, []int{0, 1, 7, 8, 9, 256, maxCredit}[random(7)])
			}
			bytes := 0
			for _, s := range p.sent {
				bytes += s.size
			}
			if bytes != p.bytes || len(p.sent) > MaxFastQueue || len(p.trips) > 500 || len(p.rates) > 500 {
				t.Fatalf("run %d: %d of %d bytes, %d items, %d trips, %d rates", run, p.bytes, bytes, len(p.sent), len(p.trips), len(p.rates))
			}
		}
		paceCredit(p, now, maxCredit)
		for i := range paceLeast { // so that the next CREDIT can come
			if !mayPace(p, now) {
				t.Fatalf("run %d stands still after %d", run, i)
			}
			pacedOut(p, now, paceSize, 0, true)
		}
	}
	if most < 100 {
		t.Errorf("at most %d under way, that tests little", most)
	}
}

// A huge CREDIT before $fast: no items count as under way that are not there (FQ33).
func TestHugeCreditBeforeFast(t *testing.T) {
	e := &callEntry{}
	onCredit(&RPCConn{}, e, maxCredit)
	onCredit(&RPCConn{}, e, maxCredit)
	e.st.Out = maxCredit
	wantEqual(t, "wider", e.wider, uint64(MaxFastQueue))
	wantEqual(t, "under way", underWay(e), uint64(0))
}
