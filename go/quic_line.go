package alligator

import "time"

// Is the way of datagrams slow (StreamLine, SPEC 5.7)? No CREDIT confirms them, but QUIC measures the way itself. Where
// it takes less than is sent, everything takes longer than at best, and then some are dropped here or get lost on the
// way. Only both together count: the way may have become longer, and some get lost over radio on a free one, too. And
// only if most of what goes out is fast data: a large upload fills up every way, and less fast data would change
// nothing. Same behaviour as rust/src/quic_line.rs.

const (
	// datagramWaits: if one waits here longer than that, the way takes no more, whatever QUIC has measured.
	datagramWaits = 30 * time.Millisecond
	// datagramLate: so much longer than at best the packets take on average.
	datagramLate = 50 * time.Millisecond
	// datagramHeld: for so long something has waited in the place of an item that is dropped. On a free way the next
	// one goes at once, and a few at once with a short "queue" are dropped on purpose.
	datagramHeld = 5 * time.Millisecond
	// stuckAgain: that has happened before, so long ago or longer, but within stuckCounts. Where QUIC stops for a
	// moment every few seconds to measure the way, it happens only once.
	stuckAgain  = time.Second
	stuckCounts = 3 * time.Second
	// stuckEvery: so often it is noted.
	stuckEvery = 100 * time.Millisecond
	// One byte in so many gets lost, and at least so many packets, in the last moments.
	lostShare = 20
	lostLeast = 3
	lostOver  = time.Second
	// lineEvery: so often what QUIC has counted is noted.
	lineEvery = 50 * time.Millisecond
)

// lineCount is what was counted until then: the bytes that went out, those of them in datagrams, and what got lost.
type lineCount struct {
	at                time.Time
	sent, fast        uint64
	lost, lostPackets uint64
}

// countLine: c.mu is locked.
func countLine(c *RPCConn, now time.Time) (x lineCount, late time.Duration) {
	s := c.SC.Streams.conn.ConnectionStats()
	return lineCount{now, s.BytesSent, c.fast.sent.Load(), s.BytesLost, s.PacketsLost}, s.SmoothedRTT - s.MinRTT
}

// noteLine adds to what was counted in the last moments and forgets what is older, but for the newest of it.
func noteLine(l []lineCount, x lineCount) []lineCount {
	if len(l) > 0 && x.at.Sub(l[len(l)-1].at) < lineEvery {
		return l
	}
	return append(lastMoments(l, x.at), x)
}

func lastMoments(l []lineCount, now time.Time) []lineCount {
	for len(l) > 1 && now.Sub(l[1].at) >= lostOver {
		l = l[1:]
	}
	return l
}

// mostlyFast: is at least half of what went out in the last moments fast data? losesMany: and does much get lost?
// quic-go takes back what comes after all, so that can also become less.
func mostlyFast(l []lineCount, x lineCount) bool {
	l = lastMoments(l, x.at)
	return len(l) > 0 && 2*(x.fast-l[0].fast) >= x.sent-l[0].sent
}

func losesMany(l []lineCount, x lineCount) bool {
	l = lastMoments(l, x.at)
	return len(l) > 0 && x.lostPackets >= l[0].lostPackets+lostLeast && x.lost > l[0].lost+(x.sent-l[0].sent)/lostShare
}

// noteStuck: an item was dropped in whose place something had waited for long.
func noteStuck(l []time.Time, now time.Time) []time.Time {
	if len(l) > 0 && now.Sub(l[len(l)-1]) < stuckEvery {
		return l
	}
	for len(l) > 0 && now.Sub(l[0]) >= stuckCounts {
		l = l[1:]
	}
	return append(l, now)
}

// staysStuck: does that happen again and again?
func staysStuck(l []time.Time, now time.Time) bool {
	if len(l) == 0 || now.Sub(l[len(l)-1]) >= rateOver {
		return false
	}
	for _, at := range l {
		if ago := now.Sub(at); ago >= stuckAgain && ago < stuckCounts {
			return true
		}
	}
	return false
}

// stillSends: did an item go out just now? What gets lost of the last ones is noticed only after them and would count until
// the next one goes, so a program that sends nothing as long as the way is slow would never send again.
func stillSends(l []lineCount, now time.Time) bool {
	return len(l) > 0 && now.Sub(l[len(l)-1].at) < rateOver
}

// slowDatagrams is what StreamLine says of a call whose items go in datagrams, if the oldest has waited here for so
// long. c.mu is locked.
func slowDatagrams(c *RPCConn, e *callEntry, now time.Time, waits time.Duration) bool {
	if waits > datagramWaits {
		return true
	}
	x, late := countLine(c, now)
	return fullWay(c.fast.line, x, late, staysStuck(e.stuck, now))
}

func fullWay(l []lineCount, x lineCount, late time.Duration, stuck bool) bool {
	return late > datagramLate && mostlyFast(l, x) && (stuck || stillSends(l, x.at) && losesMany(l, x))
}
