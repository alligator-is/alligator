package alligator

// When a node publishes its entries in the DHT (SPEC 2.4, PLANUNG DH13, DB11), without network,
// clock and randomness; times in ms:
//
//   - The entry of today goes out at once, after DHTPublishEvery again, and at once when the
//     addresses have changed.
//   - From 23:00 UTC the entry of tomorrow goes out too, at a random time before midnight, never
//     together with the one of today: nothing shows that the two belong together.
//   - If no server has taken an entry, it goes out again after 1, 2, 4 … 10 min.
//
// Same as js/src/dht-schedule.ts and rust/src/dht_schedule.rs, checked with
// vectors/dht-search.json.

import "time"

const (
	// DHTPublishEvery: an entry goes out again after ¾ of its ttl.
	DHTPublishEvery = 45 * time.Minute
	// DHTRetryMin and DHTRetryMax: first and longest waiting time after a failure of publishing.
	DHTRetryMin = time.Minute
	DHTRetryMax = 10 * time.Minute
	// DHTStartRetryMin: first waiting time when no start contact has answered: in a network that
	// starts all at once, they may only be a little late.
	DHTStartRetryMin = 5 * time.Second
	// DHTDayOverlap: the entry of tomorrow goes out in the last hour of a day; yesterday is
	// searched in the first one.
	DHTDayOverlap = time.Hour

	dhtOverlapMs = uint64(DHTDayOverlap / time.Millisecond)
)

// DHTPlanned is the entry of one day: when it goes out next, failures in a row, whether it is out.
type DHTPlanned struct {
	Due   uint64
	Fails int
	Out   bool
}

// DHTSchedule holds the days with an entry of the node; the map is made by the caller.
type DHTSchedule map[uint32]DHTPlanned

// DHTRetry is the waiting time after fails failures in a row (from 1): 1, 2, 4, 8, 10, 10 … min.
func DHTRetry(fails int) time.Duration {
	return min(DHTRetryMin<<min(max(fails-1, 0), 10), DHTRetryMax)
}

// DHTStartRetry is the waiting time after fails attempts in a row without a start contact (from
// 1): 5, 10, 20, 40 s … 10 min.
func DHTStartRetry(fails int) time.Duration {
	return min(DHTStartRetryMin<<min(max(fails-1, 0), 10), DHTRetryMax)
}

// DHTDay is the day of the DHT: floor(Unix time / 86400).
func DHTDay(nowMs uint64) uint32 { return uint32(nowMs / dhtDayMs) }

// DHTSearchDays returns the days under whose keys a search looks: today, in the first hour also
// yesterday.
func DHTSearchDays(nowMs uint64) []uint32 {
	day := DHTDay(nowMs)
	if nowMs%dhtDayMs < dhtOverlapMs && day > 0 {
		return []uint32{day, day - 1}
	}
	return []uint32{day}
}

// dhtBeforeMidnight is a time until midnight, random in [0, 1).
func dhtBeforeMidnight(nowMs uint64, random float64) uint64 {
	return nowMs + uint64(random*float64(dhtDayMs-nowMs%dhtDayMs))
}

// DHTScheduleDue returns the day whose entry has to go out now, one at a time; false: none.
// random in [0, 1).
func DHTScheduleDue(s DHTSchedule, nowMs uint64, random float64) (uint32, bool) {
	today := DHTDay(nowMs)
	days := []uint32{today}
	late := dhtDayMs-nowMs%dhtDayMs <= dhtOverlapMs
	if late {
		days = append(days, today+1)
	}
	for day := range s {
		if day != today && !(late && day == today+1) {
			delete(s, day)
		}
	}
	if _, ok := s[today]; !ok {
		s[today] = DHTPlanned{Due: nowMs}
	}
	if _, ok := s[today+1]; late && !ok {
		s[today+1] = DHTPlanned{Due: dhtBeforeMidnight(nowMs, random)}
	}
	for _, day := range days {
		// nothing waits longer than an hour: the clock was set back
		if due := s[day].Due; due <= nowMs || due > nowMs+dhtOverlapMs {
			return day, true
		}
	}
	return 0, false
}

// DHTScheduleDone: the entry of a day went out; ok: at least one server has taken it.
func DHTScheduleDone(s DHTSchedule, day uint32, nowMs uint64, ok bool) {
	e, known := s[day]
	if !known {
		return
	}
	wait := DHTPublishEvery
	if ok {
		e.Fails, e.Out = 0, true
	} else {
		e.Fails++
		wait = DHTRetry(e.Fails)
	}
	e.Due = nowMs + uint64(wait/time.Millisecond)
	s[day] = e
}

// DHTScheduleChanged: the addresses have changed: today's entry goes out at once, tomorrow's, if
// it is out, at another random time.
func DHTScheduleChanged(s DHTSchedule, nowMs uint64, random float64) {
	today := DHTDay(nowMs)
	if e, ok := s[today]; ok {
		s[today] = DHTPlanned{Due: nowMs, Out: e.Out}
	}
	if s[today+1].Out {
		s[today+1] = DHTPlanned{Due: dhtBeforeMidnight(nowMs, random), Out: true}
	}
}
