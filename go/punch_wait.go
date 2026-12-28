package alligator

// Waiting time of the automatic hole punching per peer (PLANUNG VM7, VM-F6, step 4f.6):
// after a failed hole punching (3 attempts) 30 min, doubled after each further failure up to
// 24 h. Back to 30 min after a network change (then a new attempt at once) and once it has
// worked with this peer. In the first 6 min after a network change a failure waits only 3 min (NW3): the
// router may still hold the own port for the old address, up to 5 min after its last packet (CI32). No detection of the NAT type: behind a symmetric NAT a node tries it
// about once a day per peer after the first day.
//
// Same in TS (punch-wait.ts) and Rust (punch_wait.rs).

import "time"

const (
	// PunchWaitMin: the waiting time after the first failure.
	PunchWaitMin = 30 * time.Minute
	// PunchWaitMax: the waiting time grows up to this.
	PunchWaitMax = 24 * time.Hour
	// PunchWaitChanged: the waiting time after a failure within PunchChangedFor after a network change.
	PunchWaitChanged = 3 * time.Minute
	PunchChangedFor  = 6 * time.Minute
)

// PunchWait is a peer's failed hole punchings in a row and until when the next one waits.
type PunchWait struct {
	Failures int
	Until    time.Time
}

// PunchWaitDelay is the waiting time after the failures-th failure in a row: 30 min, 1 h,
// 2 h … 24 h.
func PunchWaitDelay(failures int) time.Duration {
	n := min(max(failures, 1)-1, 10) // 2^10 · 30 min is well beyond 24 h, without overflow
	return min(PunchWaitMin<<n, PunchWaitMax)
}

// PunchAllowed: may the node punch to the peer now? (Not punchAllowed in punch.go, which
// checks a candidate address.)
func PunchAllowed(waits map[PeerID]PunchWait, peer PeerID, now time.Time) bool {
	w, ok := waits[peer]
	return !ok || !now.Before(w.Until)
}

// PunchRetryIn: how long until the node may punch to the peer again; 0 when it may now.
func PunchRetryIn(waits map[PeerID]PunchWait, peer PeerID, now time.Time) time.Duration {
	w, ok := waits[peer]
	if !ok || !now.Before(w.Until) {
		return 0
	}
	return w.Until.Sub(now)
}

// PunchFailed records a failed hole punching and returns the next waiting time. changed is when the
// network changed last (zero = never): a failure within 6 min after it waits 3 min and does not count,
// a later one waits 30 min.
func PunchFailed(waits map[PeerID]PunchWait, peer PeerID, now, changed time.Time) time.Duration {
	if waits[peer].Failures == 0 && !changed.IsZero() && now.Sub(changed) < PunchChangedFor {
		waits[peer] = PunchWait{Until: now.Add(PunchWaitChanged)}
		return PunchWaitChanged
	}
	failures := waits[peer].Failures + 1
	delay := PunchWaitDelay(failures)
	waits[peer] = PunchWait{Failures: failures, Until: now.Add(delay)}
	return delay
}

// PunchSucceeded: hole punching worked with the peer, the next failure waits 30 min again.
func PunchSucceeded(waits map[PeerID]PunchWait, peer PeerID) {
	delete(waits, peer)
}

// PunchNetChanged: a network change (VM14) ends all waiting times, the failures count from the start
// again.
func PunchNetChanged(waits map[PeerID]PunchWait) {
	clear(waits)
}
