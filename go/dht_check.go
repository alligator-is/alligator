package alligator

// Which contacts a node with "verify" checks next with node.dht.join (SPEC 2.3, PLANUNG DH14,
// DH16), as functions without network, clock and randomness. Whoever names itself in a request
// could otherwise make the node open any number of TCP connections:
//
//   - At most DHTChecksAtOnce at once, DHTChecksUnasked of them for contacts that nobody waits
//     for, and never two for one source (IPv4 address or IPv6 /64).
//   - First those a search or the start waits for (urgent), then those whose source had the fewest
//     failed checks in the last hour, then in the order they came.
//   - At most DHTChecksWaiting wait. Beyond, the last one of the source with the most goes.
//   - After a failed check a contact waits for 1, 2, 4 … 60 min.
//
// A contact is key (peer ID and address): nobody can keep another node out with its peer ID. Same
// as js/src/dht-check.ts and rust/src/dht_check.rs, checked with vectors/dht-check.json.

import (
	"maps"
	"slices"
	"time"
)

const (
	// DHTChecksAtOnce: checks at the same time.
	DHTChecksAtOnce = 4
	// DHTChecksUnasked: of these at most so many for contacts that no search waits for.
	DHTChecksUnasked = 3
	// DHTChecksWaiting: contacts that wait for their check.
	DHTChecksWaiting = 64
	// DHTCheckPause of a contact after its first failed check; it doubles with each further one.
	DHTCheckPause = time.Minute
	// DHTCheckPauseMax is the longest pause.
	DHTCheckPauseMax = time.Hour
	// DHTCheckSource: failed checks of a source count for this long after the last one.
	DHTCheckSource = time.Hour
	// DHTCheckMemory: contacts and sources with failed checks that are remembered; beyond, all are
	// forgotten.
	DHTCheckMemory = 10_000
	// DHTRenewLast: a contact is checked again in the last hour (or half, if it was verified for
	// less than two).
	DHTRenewLast = time.Hour
	// DHTRenewMin: at the earliest this long after the last check.
	DHTRenewMin = time.Minute
)

type dhtCheckEntry struct {
	key, source string
	urgent      bool
}

type dhtCheckFails struct {
	times int
	until int64 // the contact pauses until then (clock)
}

type dhtSourceFails struct {
	times int
	at    int64 // when the last one was (clock)
}

// DHTChecks are the checks of a node: running and waiting ones, and what has failed.
type DHTChecks struct {
	running []*dhtCheckEntry
	waiting []*dhtCheckEntry // in the order they came
	failed  map[string]dhtCheckFails
	sources map[string]dhtSourceFails
}

// NewDHTChecks: nothing runs, nothing has failed.
func NewDHTChecks() *DHTChecks {
	return &DHTChecks{failed: map[string]dhtCheckFails{}, sources: map[string]dhtSourceFails{}}
}

// DHTCheckPaused: does this contact still pause after a failed check?
func DHTCheckPaused(c *DHTChecks, key string, clockMs int64) bool {
	f, ok := c.failed[key]
	return ok && clockMs < f.until
}

// dhtCheckSurplus is the entry that goes when too many wait: the last one of the source with the
// most, urgent ones only if there are no others.
func dhtCheckSurplus(c *DHTChecks) *dhtCheckEntry {
	list := slices.DeleteFunc(slices.Clone(c.waiting), func(e *dhtCheckEntry) bool { return e.urgent })
	if len(list) == 0 {
		list = c.waiting
	}
	count, most := map[string]int{}, 0
	for _, e := range list {
		count[e.source]++
		most = max(most, count[e.source])
	}
	for _, e := range slices.Backward(list) {
		if count[e.source] == most {
			return e
		}
	}
	return nil
}

// DHTCheckWant: someone wants this contact to be checked; urgent: a search or the start waits for
// it. False if it is not: it pauses, or too many wait. dropped is another one that has lost its
// place, "" = none.
func DHTCheckWant(c *DHTChecks, key, source string, urgent bool, clockMs int64) (wanted bool, dropped string) {
	for _, list := range [][]*dhtCheckEntry{c.running, c.waiting} {
		for _, e := range list {
			if e.key == key {
				e.urgent = e.urgent || urgent
				return true, ""
			}
		}
	}
	if DHTCheckPaused(c, key, clockMs) {
		return false, ""
	}
	c.waiting = append(c.waiting, &dhtCheckEntry{key, source, urgent})
	if len(c.waiting) <= DHTChecksWaiting {
		return true, ""
	}
	out := dhtCheckSurplus(c)
	c.waiting = slices.DeleteFunc(c.waiting, func(e *dhtCheckEntry) bool { return e == out })
	if out.key == key {
		return false, ""
	}
	return true, out.key
}

// DHTCheckNext returns the contacts to check now; they count as running from here on.
func DHTCheckNext(c *DHTChecks, clockMs int64) []string {
	var out []string
	fails := func(e *dhtCheckEntry) int {
		if s, ok := c.sources[e.source]; ok && clockMs-s.at < DHTCheckSource.Milliseconds() {
			return s.times
		}
		return 0
	}
	for len(c.running) < DHTChecksAtOnce {
		unasked := 0
		for _, e := range c.running {
			if !e.urgent {
				unasked++
			}
		}
		var best *dhtCheckEntry
		for _, e := range c.waiting {
			if !e.urgent && unasked >= DHTChecksUnasked || slices.ContainsFunc(c.running, func(r *dhtCheckEntry) bool { return r.source == e.source }) {
				continue
			}
			if best == nil || e.urgent && !best.urgent || e.urgent == best.urgent && fails(e) < fails(best) {
				best = e
			}
		}
		if best == nil {
			break
		}
		c.waiting = slices.DeleteFunc(c.waiting, func(e *dhtCheckEntry) bool { return e == best })
		c.running = append(c.running, best)
		out = append(out, best.key)
	}
	return out
}

// dhtRemember writes into a memory that forgets everything when it is full.
func dhtRemember[T any](m map[string]T, key string, v T) {
	if _, known := m[key]; !known && len(m) >= DHTCheckMemory {
		clear(m)
	}
	m[key] = v
}

// DHTCheckDone: a check is over.
func DHTCheckDone(c *DHTChecks, key string, ok bool, clockMs int64) {
	i := slices.IndexFunc(c.running, func(e *dhtCheckEntry) bool { return e.key == key })
	if i < 0 {
		return
	}
	source := c.running[i].source
	c.running = slices.Delete(c.running, i, i+1)
	if ok {
		delete(c.failed, key)
		delete(c.sources, source)
		return
	}
	times := c.failed[key].times + 1
	pause := min(DHTCheckPause<<min(times-1, 10), DHTCheckPauseMax)
	dhtRemember(c.failed, key, dhtCheckFails{times, clockMs + pause.Milliseconds()})
	s, known := c.sources[source]
	if !known || clockMs-s.at >= DHTCheckSource.Milliseconds() {
		s.times = 0
	}
	dhtRemember(c.sources, source, dhtSourceFails{s.times + 1, clockMs})
}

// DHTCheckForget: the contact is verified without its own check: it waits no longer, and its failed
// ones are forgotten.
func DHTCheckForget(c *DHTChecks, key string) {
	c.waiting = slices.DeleteFunc(c.waiting, func(e *dhtCheckEntry) bool { return e.key == key })
	delete(c.failed, key)
}

// DHTCheckSweep forgets the sources whose failed checks count no more (13.3); nothing else changes
// by it.
func DHTCheckSweep(c *DHTChecks, clockMs int64) {
	maps.DeleteFunc(c.sources, func(_ string, s dhtSourceFails) bool { return clockMs-s.at >= DHTCheckSource.Milliseconds() })
}

// DHTRenewDue: is it time to check a contact again that was verified at from and is so up to until
// (ms of one clock)?
func DHTRenewDue(from, until, now int64) bool {
	return now-from >= DHTRenewMin.Milliseconds() && until-now <= min(DHTRenewLast.Milliseconds(), (until-from)/2)
}
