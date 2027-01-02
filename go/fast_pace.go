package alligator

import (
	"math"
	"slices"
	"time"
)

// How much of a fast stream may be under way (SPEC 5.7). A CREDIT of the other side confirms 8 items. From that
// the sender learns how much the way takes and how long it needs at best, and sends only so much that at most
// `ahead` of it waits on the way. The rest waits here, where the oldest can still go and where the application
// sees it (StreamLine). Same behaviour as rust/src/fast_pace.rs and js/src/fast-pace.ts.

const (
	// paceStep: so many items one CREDIT confirms.
	paceStep = 8
	// paceLeast: so many may always be under way, so that a CREDIT comes back.
	paceLeast = 12
	// paceFirst: and so many as long as nothing is known about the way.
	paceFirst = 32
	// paceLate: the way has become slower than its rate says once a CREDIT is late by so many times ahead, or a
	// quarter of the trip if that is more.
	paceLate = 3
	// leastAhead: the clock and the other side are not more exact.
	leastAhead = 20 * time.Millisecond
	// mostAhead: what is older than that is not fast data any more.
	mostAhead = time.Minute
	// How long the quickest trip counts, the fastest rate, and the last trip for LineState.Slow.
	tripCounts = 20 * time.Second
	rateCounts = 500 * time.Millisecond
	slowCounts = 500 * time.Millisecond
	// rateOver: over so much time LineState.Rate goes.
	rateOver = 300 * time.Millisecond
	// After so much time in which the way was always slow it is clear that it is full, and the sender looks whether
	// it has become longer.
	lookAfter = 500 * time.Millisecond
	// The next time it looks only after so much time: before the quickest trip counts no more.
	lookEvery = 15 * time.Second
	// But so soon if much less goes through than the last time, or if two looks did not agree.
	lookSoon = 3 * time.Second
	// On a slow way it waits so long for a moment in which hardly anything is under way anyway: holding back would
	// cost a pause.
	lookWaits = 4 * time.Second
	// A rate that has not grown for so long is that of the way.
	rateSettled = 4 * time.Second
)

// LineState is what a sender knows about the way of a fast stream (StreamLine).
type LineState struct {
	// Slow: the way takes less than is sent. Items take longer than at best, and here one has waited for half of ahead,
	// too, or one was dropped in the last 300 ms. With datagrams: one has waited here for 30 ms, or packets take 50 ms
	// longer than at best, and some do not get through. A program that can send less does it now.
	Slow bool
	// Waiting own items here, their bytes, and for how long the oldest does.
	Waiting      int
	WaitingBytes int
	Waits        time.Duration
	// Rate is how many bytes per second went through in the last 300 ms. While Slow, this is what the way takes.
	Rate float64
	// UnderWay are the bytes without a CREDIT for them yet; 0 with datagrams.
	UnderWay int
	// Trip is how long the last items took to get there and be confirmed, Quickest the shortest of that lately;
	// 0 with datagrams.
	Trip, Quickest time.Duration
	// Dropped own items of this call never went out, because newer ones took their place.
	Dropped uint64
}

// through is what went through, and when.
type through struct {
	at    time.Time
	bytes int
}

// wentThrough adds to the last moments and forgets what is older.
func wentThrough(l []through, now time.Time, bytes int) []through {
	for len(l) > 0 && now.Sub(l[0].at) >= rateOver {
		l = l[1:]
	}
	return append(l, through{now, bytes})
}

func rateOf(l []through, now time.Time) float64 {
	sum := 0
	for _, x := range l {
		if now.Sub(x.at) < rateOver {
			sum += x.bytes
		}
	}
	return float64(sum) / rateOver.Seconds()
}

type pacedItem struct {
	at   time.Time
	size int
	// what was confirmed until then, and when the last of it was
	before   int
	beforeAt time.Time
	// full: more waited then, so the rate is that of the way and not that of the application
	full bool
}

type tripTime struct {
	at   time.Time
	took time.Duration
}

type wayRate struct {
	at   time.Time
	rate float64
}

// wayLook: a look at 8 items before which hardly anything waited on the way.
type wayLook struct {
	asked  bool        // the sender wanted it (holds, wants)
	forced bool        // and held items back for it
	start  time.Time   // when they went out
	last   time.Time   // when the last CREDIT before that came; zero: none did
	ahead  []pacedItem // what was under way then
	before int         // so many of that still are
	goneAt time.Time   // when the CREDIT for the last of it came; zero: nothing was, or it has not yet
	half   bool        // the 8 have come
	// Of these: their trip and their bytes, when their CREDIT came, and how long after goneAt.
	trip  time.Duration
	bytes int
	at    time.Time
	gap   time.Duration
}

// pace is what a sender knows.
type pace struct {
	ahead       time.Duration
	started     bool
	older       int // items under way that went out before the first one here
	sent        []pacedItem
	bytes       int
	confirmed   int
	confirmedAt time.Time
	// The first is the best that still counts; behind it only what may be the best later.
	trips      []tripTime
	rates      []wayRate
	lastTrip   time.Duration
	lastTripAt time.Time
	lately     []through
	droppedAt  time.Time     // when an item was last dropped here, because more than "queue" waited
	slowSince  time.Time     // since when each CREDIT was late; zero: the last was not
	fullAt     time.Time     // when the last one came late on a way that is full
	grewAt     time.Time     // when the rate last grew
	peak       float64       // the highest since the way is slow; 0: not known yet
	dry        bool          // more went through while the sender looked: otherwise the way runs dry before the next CREDIT comes
	holds      bool          // nothing more goes out until hardly anything waits on the way; then the sender looks how long it is
	wants      bool          // it looks as soon as hardly anything waits there by itself, and holds nothing back
	look       *wayLook      // nil: none
	askedAt    time.Time     // when the last asked one ended
	askedRate  float64       // and the rate then
	longer     time.Duration // what the last one saw, if it was a longer way; it counts once a second one sees it, too
	doubt      bool          // the second one did not
}

func newPace(ahead time.Duration) *pace { return &pace{ahead: aheadWithin(ahead)} }

func aheadWithin(ahead time.Duration) time.Duration { return min(max(ahead, leastAhead), mostAhead) }

// needs is how long the way needs for these bytes at the rate that is known.
func needs(p *pace, bytes float64) time.Duration {
	if len(p.rates) == 0 {
		return 0
	}
	return time.Duration(bytes / p.rates[0].rate * float64(time.Second))
}

// stepBytes: so many bytes 8 items have.
func stepBytes(p *pace) float64 {
	if len(p.sent) == 0 {
		return 0
	}
	return float64(p.bytes) / float64(len(p.sent)) * paceStep
}

// looks: does the sender hold items back to look? Then less is under way than there may be, and what waits here says
// nothing about the way.
func looks(p *pace) bool { return p.holds || p.look != nil && p.look.forced }

// tellsSlow is what StreamLine says of it, if the oldest item here has waited for so long. Nothing during such a look, and
// nothing as long as all goes out at once: where the trip varies, most take longer than the quickest, and the way is free. An
// application that then sent less would do so for no reason. With a short "queue" none gets old here, they are dropped
// before.
func tellsSlow(p *pace, now time.Time, waits time.Duration) bool {
	return (waits >= p.ahead/2 || now.Sub(p.droppedAt) < rateOver) && !looks(p) && isSlow(p, now)
}

// latest: a CREDIT that takes even longer than this: so much waits on the way that nothing more goes out.
func latest(p *pace, best time.Duration) time.Duration { return best + paceLate*max(p.ahead, best/4) }

// drained: does hardly anything wait on the way? With so much under way it never runs dry. But where 8 items take
// longer than the quickest trip, two looks may never agree that way: once they did not, the second one waits until
// nothing at all is there.
func drained(p *pace) bool {
	if len(p.sent) == 0 {
		return true
	}
	if len(p.trips) == 0 {
		return false
	}
	best, step := p.trips[0].took, stepBytes(p)
	if p.doubt && p.longer != 0 && needs(p, step) > best {
		return false
	}
	return needs(p, float64(p.bytes)-step) <= best
}

// mostTrip: a trip that takes longer than this waited on the way. false: none is known.
func mostTrip(p *pace) (time.Duration, bool) {
	if len(p.trips) == 0 {
		return 0, false
	}
	return p.trips[0].took + p.ahead/2, true
}

// isSlow: do the CREDITs take longer than at best? Then something waits on the way. Otherwise it is only the
// application that sends more than before.
func isSlow(p *pace, now time.Time) bool {
	most, known := mostTrip(p)
	return known && (p.lastTrip > most && now.Sub(p.lastTripAt) < slowCounts ||
		len(p.sent) >= paceStep && now.Sub(p.sent[paceStep-1].at) > most)
}

// mayPace: may the next item go out? If not, it may with the next CREDIT, never only because time goes by.
func mayPace(p *pace, now time.Time) bool {
	if len(p.sent) >= MaxFastQueue {
		return false // no "queue" allows more, whatever credits the other side gives
	}
	if p.holds {
		return len(p.sent)%paceStep != 0 || drained(p) // a CREDIT comes only for 8
	}
	least := paceLeast
	if p.look != nil && p.look.forced {
		least = p.look.before + 2*paceStep
	}
	if len(p.sent) < least {
		return true
	}
	if len(p.trips) == 0 || len(p.rates) == 0 {
		return len(p.sent) < paceFirst
	}
	best := p.trips[0].took
	if now.Sub(p.sent[paceStep-1].at) > latest(p, best) {
		return false
	}
	half, room := needs(p, stepBytes(p))/2, p.ahead
	if p.dry {
		room = max(room, half)
	}
	room += best
	calm := best + p.ahead // so long after a late CREDIT
	if now.Sub(p.grewAt) > rateSettled {
		calm *= 2
	}
	if !isSlow(p, now) && now.Sub(p.fullAt) >= calm {
		room *= 2 // a free way may take more than it had to until now
	}
	return needs(p, float64(p.bytes)) < room+half
}

// pacedOut: an item goes out. underWay: how many are there without a CREDIT; full: more wait.
func pacedOut(p *pace, now time.Time, size, underWay int, full bool) {
	if !p.started {
		p.started, p.older = true, underWay
	}
	if len(p.sent) == 0 {
		p.confirmedAt = now
	}
	// Without holding back: where nothing waits here, or where the way is so long that a few items more do not count.
	may := p.holds || p.wants && p.look == nil && (!full || p.trips[0].took > p.ahead)
	if len(p.sent) == 0 && p.older == 0 || may && len(p.sent)%paceStep == 0 && drained(p) {
		p.look = &wayLook{asked: p.holds || p.wants, forced: p.holds, start: now, last: p.lastTripAt, ahead: slices.Clone(p.sent), before: len(p.sent)}
		p.holds, p.wants = false, false
	}
	p.sent = append(p.sent, pacedItem{at: now, size: size, before: p.confirmed, beforeAt: p.confirmedAt, full: full})
	p.bytes += size
}

// paceCredit: a CREDIT confirms the n oldest items.
func paceCredit(p *pace, now time.Time, n int) {
	older := min(p.older, n)
	p.older -= older
	of := min(n-older, len(p.sent))
	if of == 0 {
		return
	}
	held := len(p.sent) >= paceLeast && p.sent[len(p.sent)-1].full // items waited here because of the pace
	many := held || len(p.sent) >= 2*paceLeast
	looked := p.holds || p.look != nil && p.look.asked
	last, before := p.sent[of-1], p.confirmed
	for _, x := range p.sent[:of] {
		p.bytes -= x.size
		p.confirmed += x.size
	}
	p.sent = p.sent[of:]
	p.lately = wentThrough(p.lately, now, p.confirmed-before)
	took := now.Sub(last.at)
	p.confirmedAt, p.lastTrip, p.lastTripAt = now, took, now
	for len(p.trips) > 0 && p.trips[len(p.trips)-1].took >= took {
		p.trips = p.trips[:len(p.trips)-1]
	}
	p.trips = append(p.trips, tripTime{now, took})
	for now.Sub(p.trips[0].at) >= tripCounts {
		p.trips = p.trips[1:]
	}
	rate := float64(p.confirmed-last.before) / max(now.Sub(last.beforeAt), took, time.Millisecond).Seconds()
	known := 0.0
	if len(p.rates) > 0 {
		known = p.rates[0].rate
	}
	if rate > 1.1*known {
		p.grewAt, p.fullAt = now, time.Time{}
	}
	if looked && len(p.rates) > 0 && rate > 1.05*p.rates[len(p.rates)-1].rate {
		p.dry = true
	}
	if last.full && !looked || rate >= known {
		for len(p.rates) > 0 && p.rates[len(p.rates)-1].rate <= rate {
			p.rates = p.rates[:len(p.rates)-1]
		}
		p.rates = append(p.rates, wayRate{now, rate})
	}
	if looked {
		p.rates[0].at = now
	}
	bytes := p.confirmed - before
	// An old one goes only if there is a newer one, and not while less goes through only because the pace lets less out.
	for len(p.rates) > 1 && now.Sub(p.rates[0].at) > rateCounts && (!held || took > p.trips[0].took+needs(p, float64(bytes))) {
		p.rates = p.rates[1:]
	}
	if p.slowSince.IsZero() {
		p.peak = 0
	} else if now.Sub(p.slowSince) >= lookAfter {
		p.peak = max(p.peak, rate)
	}
	lookAtWay(p, now, of, bytes, many)
}

// lookAtWay: has the way become longer, or does something wait on it? In both cases the CREDITs are late, and less
// under way helps only against the second. The first items after hardly anything waited there tell: from the time
// between their CREDIT and that for the next 8 follows how long 8 items take one after the other, and so how long
// these waited for one another and for what was there before. If the rest is still clearly longer than the quickest
// trip, twice in a row, then the way is, and what was known about it counts no more. Otherwise that is confirmed.
// many: so much is under way that this never comes by itself, and while the way is slow the sender has to hold items
// back for it now and then. Where 8 items take long that costs a pause. There it first waits for a moment that comes
// by itself.
func lookAtWay(p *pace, now time.Time, n, bytes int, many bool) {
	if most, _ := mostTrip(p); p.lastTrip <= most {
		p.slowSince = time.Time{}
	} else {
		if p.slowSince.IsZero() {
			p.slowSince = now
		}
		if now.Sub(p.slowSince) >= lookAfter || now.Sub(p.grewAt) > lookAfter {
			p.fullAt = now
		}
	}
	l := p.look
	if l != nil && l.before > 0 {
		if l.before = max(l.before-n, 0); l.before == 0 { // one CREDIT may confirm more than that
			l.goneAt = now
		}
		return
	}
	first := l != nil && !l.half
	if first {
		l.half, l.trip, l.bytes, l.at = true, p.lastTrip, bytes, now
		if !l.goneAt.IsZero() {
			l.gap = now.Sub(l.goneAt)
		}
		if len(p.sent) >= paceStep {
			return
		}
	}
	if l != nil {
		best := &p.trips[0]
		// For each byte: as long as between two CREDITs, but no longer than at the rate that is known. Without holding
		// back it is not certain that the 8 followed one another; then also no longer than at the highest since then.
		gap := 1 / p.rates[0].rate
		if !l.forced && p.peak > 0 {
			gap = 1 / p.peak
		}
		if own := l.gap.Seconds() / float64(l.bytes); !l.goneAt.IsZero() && (l.forced || own < gap) {
			gap = own
		}
		if !first || !l.asked { // otherwise no 8 came after them
			gap = min(now.Sub(l.at).Seconds()/float64(bytes), gap)
		}
		each := max((p.lastTrip-l.trip).Seconds()/float64(bytes), gap) * float64(time.Second)
		wait := time.Duration(math.MinInt64) // for what was ahead: until it was through, from when these could be
		if !l.last.IsZero() {
			wait = l.last.Sub(l.start) - best.took
		}
		for _, x := range l.ahead {
			wait = max(wait, x.at.Sub(l.start)) + time.Duration(each*float64(x.size))
		}
		alone := l.trip - time.Duration(each*float64(l.bytes)) - max(wait, 0)
		p.look = nil
		if l.asked {
			p.askedAt, p.askedRate = now, p.rates[0].rate
		}
		if alone <= best.took*9/8+p.ahead/2 {
			if p.doubt = p.longer != 0; p.doubt {
				p.askedAt = now.Add(lookSoon - lookEvery)
			}
			p.longer = 0
			if alone > best.took {
				p.trips = []tripTime{{now, alone}}
			} else {
				best.at = now
			}
		} else if p.longer == 0 {
			p.longer = l.trip
		} else {
			p.trips = []tripTime{{now, min(l.trip, p.longer)}}
			p.slowSince, p.askedAt, p.longer, p.dry, p.doubt = time.Time{}, time.Time{}, 0, false, false
		}
	}
	p.wants = false
	best, step := p.trips[0].took, needs(p, stepBytes(p))
	if p.slowSince.IsZero() || now.Sub(p.slowSince) < lookAfter+2*best {
		return // the pace gets that long to let less out
	}
	if p.rates[len(p.rates)-1].at.Before(p.slowSince) {
		return // the rate is still that of before
	}
	every := lookEvery
	if p.rates[0].rate < 0.8*p.askedRate {
		every = lookSoon
	}
	if p.longer == 0 && now.Sub(p.askedAt) < every {
		return
	}
	if many && (step <= best/2 || now.Sub(p.slowSince) > lookWaits) {
		p.holds = true // until the look begins, also if fewer are under way until then
	} else {
		p.wants = true
	}
}

// StreamPace: from now on at most so much of what this side sends in this fast stream waits on the way, for example
// 50 ms. Without it a slow way fills up with items that are old when they arrive. What does not go out waits here,
// up to "queue" items, and StreamLine says so. A handler finds its stream in Request.Stream. Less than 20 ms counts
// as 20 ms, more than a minute as a minute.
//
// Over QUIC the items of a method with a "queue" above 16 then go over the stream of the call and not in datagrams,
// if the other side lets enough of them come at once: QUIC sends again there what is lost. It has to be called
// before the first item. With a smaller "queue" and to older nodes nothing changes.
func StreamPace(s *Stream, ahead time.Duration) {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	if s.e.pace == nil {
		s.e.pace = newPace(ahead)
	} else {
		s.e.pace.ahead = aheadWithin(ahead)
	}
}

// StreamLine says how the way of a fast stream is right now. Rate and Slow need StreamPace, except with datagrams.
func StreamLine(s *Stream) LineState {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	e, now := s.e, time.Now()
	l := LineState{Waiting: len(e.own), Dropped: e.dropped}
	for _, x := range e.own {
		l.WaitingBytes += len(x.frame)
	}
	if len(e.own) > 0 {
		l.Waits = now.Sub(e.own[0].since)
	}
	if inDatagrams(s.c, e) {
		l.Rate, l.Slow = rateOf(e.lately, now), slowDatagrams(s.c, e, now, l.Waits)
	} else if p := e.pace; p != nil {
		l.Rate, l.Slow, l.UnderWay, l.Trip = rateOf(p.lately, now), tellsSlow(p, now, l.Waits), p.bytes, p.lastTrip
		if len(p.trips) > 0 {
			l.Quickest = p.trips[0].took
		}
	}
	return l
}

// inDatagrams: do the own items of this call go in datagrams? With StreamPace they go over its stream, unless the
// other side turns out to be one that lets no more than 16 come at once (SPEC 5.7). c.mu is locked.
func inDatagrams(c *RPCConn, e *callEntry) bool {
	wide := fastQueue(c, e) > StreamWindow && (e.wider > 0 || !e.credited)
	return c.fast.datagrams && !(e.pace != nil && wide && !e.sentDatagram)
}

// underWay: so many items this side has sent without a CREDIT for them yet, of the initial window and of what came
// to it (widen). c.mu is locked.
func underWay(e *callEntry) uint64 {
	window := StreamWindow + e.wider
	return window - min(e.st.Out, window)
}

// widens: does a CREDIT come from widen, so that it confirms nothing? That is one for other than 8 items, or for
// more than are under way, as long as the window is no larger than "queue" with it. queue 0: not known yet.
func widens(n, underWay, window uint64, queue int) bool {
	return (n != paceStep || underWay < n) && (queue == 0 || n <= MaxFastQueue && window+n <= uint64(queue))
}

// onCredit: a CREDIT for what this side sends, before the step of the call. c.mu is locked.
func onCredit(c *RPCConn, e *callEntry, n uint64) {
	queue := 0
	if e.callee || c.fast.peer != nil {
		queue = fastQueue(c, e)
	}
	if widens(n, underWay(e), StreamWindow+e.wider, queue) {
		e.wider = min(e.wider+n, MaxFastQueue)
		return
	}
	e.credited = true
	if e.pace != nil {
		paceCredit(e.pace, time.Now(), int(min(n, MaxFastQueue)))
	}
}
