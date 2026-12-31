package alligator

import (
	"time"
)

// How much of a fast stream may be under way (SPEC 5.7). Each CREDIT of the other side confirms 8 items. From
// that the sender learns how much the way takes and how long it needs at best, and sends only so much that at
// most `ahead` of it waits on the way. The rest waits here, where the oldest can still go and where the
// application sees it (StreamLine). Same behaviour as rust/src/fast_pace.rs and js/src/fast-pace.ts.

const (
	// paceStep: so many items one CREDIT confirms.
	paceStep = 8
	// paceLeast: so many may always be under way, so that a CREDIT comes back.
	paceLeast = 12
	// paceFirst: and so many as long as nothing is known about the way.
	paceFirst = 32
	// paceLate: the way has become slower than its rate says once a CREDIT is late by so many times ahead.
	paceLate = 3
	// leastAhead: the clock and the other side are not more exact.
	leastAhead = 20 * time.Millisecond
	// How long the quickest trip counts, and the fastest rate.
	tripCounts = 20 * time.Second
	rateCounts = 500 * time.Millisecond
	// rateOver: over so much time LineState.Rate goes.
	rateOver = 300 * time.Millisecond
	// datagramWaits: QUIC measures the way of datagrams itself; if one waits longer than that, the way takes no
	// more.
	datagramWaits = 30 * time.Millisecond
)

// LineState is what a sender knows about the way of a fast stream (StreamLine).
type LineState struct {
	// Slow: the way is slower than it can be, something waits on it. A program that can send less does it now,
	// before items are dropped.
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

type pace struct {
	ahead       time.Duration
	started     bool
	older       int // items under way that went out before the first one here
	sent        []pacedItem
	bytes       int
	confirmed   int
	confirmedAt time.Time
	trips       []tripTime
	rates       []wayRate
	lastTrip    time.Duration
	lately      []through
}

func newPace(ahead time.Duration) *pace { return &pace{ahead: max(ahead, leastAhead)} }

func quickestTrip(p *pace) (quickest time.Duration, known bool) {
	for i, x := range p.trips {
		if i == 0 || x.took < quickest {
			quickest = x.took
		}
	}
	return quickest, len(p.trips) > 0
}

// isSlow: do the CREDITs take longer than at best? Then something waits on the way. Otherwise it is only the
// application that sends more than before.
func isSlow(p *pace, now time.Time) bool {
	quickest, known := quickestTrip(p)
	most := quickest + p.ahead/2
	return known && (p.lastTrip > most || len(p.sent) >= paceStep && now.Sub(p.sent[paceStep-1].at) > most)
}

// mayPace: may the next item go out? If not, it may with the next CREDIT, never only because time goes by.
func mayPace(p *pace, now time.Time) bool {
	if len(p.sent) < paceLeast {
		return true
	}
	quickest, known := quickestTrip(p)
	if !known || len(p.rates) == 0 {
		return len(p.sent) < paceFirst
	}
	if now.Sub(p.sent[paceStep-1].at) > quickest+paceLate*p.ahead {
		return false
	}
	most := 0.0
	for _, x := range p.rates {
		most = max(most, x.rate)
	}
	if !isSlow(p, now) {
		most *= 2 // a free way may take more than it had to until now
	}
	halfAStep := float64(p.bytes / len(p.sent) * paceStep / 2)
	return float64(p.bytes) < most*(quickest+p.ahead).Seconds()+halfAStep
}

// pacedOut: an item goes out. underWay: how many are there without a CREDIT; full: more wait.
func pacedOut(p *pace, now time.Time, size, underWay int, full bool) {
	if !p.started {
		p.started, p.older = true, underWay
	}
	if len(p.sent) == 0 {
		p.confirmedAt = now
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
	last, before := p.sent[of-1], p.confirmed
	for _, x := range p.sent[:of] {
		p.bytes -= x.size
		p.confirmed += x.size
	}
	p.sent = p.sent[of:]
	p.lately = wentThrough(p.lately, now, p.confirmed-before)
	p.confirmedAt, p.lastTrip = now, now.Sub(last.at)
	p.trips = append(p.trips, tripTime{now, p.lastTrip})
	for now.Sub(p.trips[0].at) >= tripCounts {
		p.trips = p.trips[1:]
	}
	took := max(now.Sub(last.beforeAt), p.lastTrip, time.Millisecond)
	rate := float64(p.confirmed-last.before) / took.Seconds()
	fastest := true
	for _, x := range p.rates {
		fastest = fastest && rate >= x.rate
	}
	if last.full || fastest {
		p.rates = append(p.rates, wayRate{now, rate})
	}
	for len(p.rates) > 1 && now.Sub(p.rates[0].at) > rateCounts { // an old one goes only if there is a newer one
		p.rates = p.rates[1:]
	}
}

// StreamPace: from now on at most so much of what this side sends in this fast stream waits on the way, for example
// 50 ms. Without it a slow way fills up with items that are old when they arrive. What does not go out waits here,
// up to "queue" items, and StreamLine says so. A handler finds its stream in Request.Stream.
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
		s.e.pace.ahead = max(ahead, leastAhead)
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
		l.Rate, l.Slow = rateOf(e.lately, now), l.Waits > datagramWaits
	} else if p := e.pace; p != nil {
		l.Rate, l.Slow, l.UnderWay, l.Trip = rateOf(p.lately, now), isSlow(p, now), p.bytes, p.lastTrip
		l.Quickest, _ = quickestTrip(p)
	}
	return l
}

// inDatagrams: do the own items of this call go in datagrams? With StreamPace they go over its stream, unless the
// other side turns out to be one that lets no more than 16 come at once (SPEC 5.7). c.mu is locked.
func inDatagrams(c *RPCConn, e *callEntry) bool {
	wide := fastQueue(c, e) > StreamWindow && (e.firstCredit == 0 || peerWidened(c, e))
	return c.fast.datagrams && !(e.pace != nil && wide && !e.sentDatagram)
}

// peerWidened: has the other side let more items come at once than the initial window (widen)? c.mu is locked.
func peerWidened(c *RPCConn, e *callEntry) bool {
	first := e.firstCredit > 0 && int(min(e.firstCredit, MaxFastQueue))+StreamWindow == fastQueue(c, e)
	return e.laterWide || first && (e.earlyCredit || e.firstCredit != paceStep)
}

// onCredit: a CREDIT for what this side sends, before the step of the call. c.mu is locked.
func onCredit(c *RPCConn, e *callEntry, n uint64) {
	before := peerWidened(c, e)
	if e.firstCredit == 0 {
		// before one for 8 items can come
		e.firstCredit, e.earlyCredit = n, e.st.Out+paceStep > StreamWindow
	}
	if n != paceStep && int(min(n, MaxFastQueue))+StreamWindow == fastQueue(c, e) {
		e.laterWide = true
	}
	if !before && peerWidened(c, e) {
		return // it confirms nothing
	}
	if e.pace != nil {
		paceCredit(e.pace, time.Now(), int(min(n, MaxFastQueue)))
	}
}
