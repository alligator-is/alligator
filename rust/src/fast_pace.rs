//! How much of a fast stream may be under way (SPEC 5.7). A CREDIT of the other side confirms 8 items. From that
//! the sender learns how much the way takes and how long it needs at best, and sends only so much that at most
//! `ahead` of it waits on the way. The rest waits here, where the oldest can still go and where the application
//! sees it (`stream_line`). Same behaviour as go/fast_pace.go and js/src/fast-pace.ts.

use crate::fast::in_datagrams;
use crate::fast_queue::{MAX_FAST_QUEUE, fast_rule};
use crate::quic_datagram::{datagram_line, is_stuck};
use crate::quic_line::slow_datagrams;
use crate::rpc_service::Output;
use crate::stream::Stream;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// So many items one CREDIT confirms.
pub(crate) const STEP: u64 = 8;
/// So many may always be under way, so that a CREDIT comes back.
const LEAST: usize = 12;
/// And so many as long as nothing is known about the way.
const FIRST: usize = 32;
/// The way has become slower than its rate says once a CREDIT is late by so many times `ahead`, or a quarter of the
/// trip if that is more.
const LATE: u32 = 3;
/// `ahead` is at least that: the clock and the other side are not more exact.
const LEAST_AHEAD: Duration = Duration::from_millis(20);
/// And at most that: what is older is not fast data any more.
const MOST_AHEAD: Duration = Duration::from_secs(60);
/// How long the quickest trip counts, the fastest rate, and the last trip for `StreamLine::slow`.
const TRIP_COUNTS: Duration = Duration::from_secs(20);
const RATE_COUNTS: Duration = Duration::from_millis(500);
const SLOW_COUNTS: Duration = Duration::from_millis(500);
/// Over so much time `StreamLine::rate` goes.
pub(crate) const RATE_OVER: Duration = Duration::from_millis(300);
/// After so much time in which the way was always slow it is clear that it is full, and the sender looks whether it
/// has become longer.
const LOOK_AFTER: Duration = Duration::from_millis(500);
/// The next time it looks only after so much time: before the quickest trip counts no more.
const LOOK_EVERY: Duration = Duration::from_secs(15);
/// But so soon if much less goes through than the last time, or if two looks did not agree.
const LOOK_SOON: Duration = Duration::from_secs(3);
/// On a slow way it waits so long for a moment in which hardly anything is under way anyway: holding back would cost a
/// pause.
const LOOK_WAITS: Duration = Duration::from_secs(4);
/// A rate that has not grown for so long is that of the way.
const RATE_SETTLED: Duration = Duration::from_secs(4);

/// What a sender knows about the way of a fast stream (`stream_line`).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StreamLine {
    /// The way takes less than is sent: items take longer than at best, and here one has waited for half of `ahead`,
    /// too, or one was dropped in the last 300 ms. With datagrams: one has waited here for 30 ms, or packets take
    /// 50 ms longer than at best, and some do not get through. A program that can send less does it now.
    pub slow: bool,
    /// Own items that wait here, their bytes, and for how long the oldest does.
    pub waiting: usize,
    pub waiting_bytes: usize,
    pub waits: Duration,
    /// Bytes per second that went through in the last 300 ms. While `slow`, this is what the way takes.
    pub rate: f64,
    /// Bytes that are under way, without a CREDIT for them yet; 0 with datagrams.
    pub under_way: usize,
    /// How long the last items took to get there and be confirmed, and the shortest of that lately; 0 with
    /// datagrams.
    pub trip: Duration,
    pub quickest: Duration,
    /// Own items of this call that never went out, because newer ones took their place.
    pub dropped: u64,
}

/// What went through, and when.
pub(crate) type Lately = VecDeque<(Instant, usize)>;

pub(crate) fn went_through(l: &mut Lately, now: Instant, bytes: usize) {
    while l
        .front()
        .is_some_and(|x| now.duration_since(x.0) >= RATE_OVER)
    {
        l.pop_front();
    }
    l.push_back((now, bytes));
}

pub(crate) fn rate_of(l: &Lately, now: Instant) -> f64 {
    let counts = l.iter().filter(|x| now.duration_since(x.0) < RATE_OVER);
    counts.map(|x| x.1).sum::<usize>() as f64 / RATE_OVER.as_secs_f64()
}

#[derive(Clone)]
struct Sent {
    at: Instant,
    size: usize,
    /// what was confirmed until then, and when the last of it was
    before: u64,
    before_at: Instant,
    /// more waited then: the rate is that of the way and not that of the application
    full: bool,
}

/// A look at 8 items before which hardly anything waited on the way.
struct Look {
    /// the sender wanted it (`holds`, `wants`), and held items back for it
    asked: bool,
    forced: bool,
    /// when they went out, and when the last CREDIT before that came
    start: Instant,
    last: Instant,
    /// what was under way then, how many of that still are, and when the CREDIT for the last of it came
    ahead: VecDeque<Sent>,
    before: usize,
    gone_at: Option<Instant>,
    /// of the 8, once they have come
    first: Option<First>,
}

/// Their trip and their bytes, when their CREDIT came, and how long after `gone_at`.
#[derive(Clone, Copy)]
struct First {
    trip: Duration,
    bytes: usize,
    at: Instant,
    gap: Option<Duration>,
}

/// What a sender knows.
pub(crate) struct Pace {
    ahead: Duration,
    /// items under way that went out before the first one here
    older: Option<u64>,
    sent: VecDeque<Sent>,
    bytes: usize,
    confirmed: u64,
    confirmed_at: Instant,
    /// The first is the best that still counts; behind it only what may be the best later.
    trips: VecDeque<(Instant, Duration)>,
    rates: VecDeque<(Instant, f64)>,
    last_trip: Duration,
    last_trip_at: Instant,
    lately: Lately,
    /// when an item was last dropped here, because more than `queue` waited
    pub(crate) dropped_at: Option<Instant>,
    /// since when each CREDIT was late, and when the last one came late on a way that is full
    slow_since: Option<Instant>,
    full_at: Option<Instant>,
    /// when the rate last grew, and the highest since the way is slow (0: not known yet)
    grew_at: Instant,
    peak: f64,
    /// more went through while the sender looked: otherwise the way runs dry before the next CREDIT comes
    dry: bool,
    /// nothing more goes out until hardly anything waits on the way; then the sender looks how long it is
    holds: bool,
    /// it looks as soon as hardly anything waits there by itself, and holds nothing back
    wants: bool,
    look: Option<Look>,
    /// when the last `asked` one ended, and the rate then
    asked_at: Option<Instant>,
    asked_rate: f64,
    /// what the last look saw, if that was a longer way; it counts once a second one sees it, too
    longer: Option<Duration>,
    /// the second one did not
    doubt: bool,
}

fn ahead_within(ahead: Duration) -> Duration {
    ahead.clamp(LEAST_AHEAD, MOST_AHEAD)
}

pub(crate) fn new_pace(ahead: Duration, now: Instant) -> Pace {
    Pace {
        ahead: ahead_within(ahead),
        older: None,
        sent: VecDeque::new(),
        bytes: 0,
        confirmed: 0,
        confirmed_at: now,
        trips: VecDeque::new(),
        rates: VecDeque::new(),
        last_trip: Duration::ZERO,
        last_trip_at: now,
        lately: Lately::new(),
        dropped_at: None,
        slow_since: None,
        full_at: None,
        grew_at: now,
        peak: 0.0,
        dry: false,
        holds: false,
        wants: false,
        look: None,
        asked_at: None,
        asked_rate: 0.0,
        longer: None,
        doubt: false,
    }
}

/// So long the way needs for these bytes at the rate that is known.
fn needs(p: &Pace, bytes: f64) -> Duration {
    let secs = p.rates.front().map_or(0.0, |r| bytes / r.1);
    Duration::try_from_secs_f64(secs).unwrap_or(Duration::MAX / 4)
}

/// So many bytes 8 items have.
fn step_bytes(p: &Pace) -> f64 {
    p.bytes as f64 / p.sent.len().max(1) as f64 * STEP as f64
}

/// Does the sender hold items back to look? Then less is under way than there may be, and what waits here says nothing
/// about the way.
fn looks(p: &Pace) -> bool {
    p.holds || p.look.as_ref().is_some_and(|l| l.forced)
}

/// What `stream_line` says of it, if the oldest item here has waited for so long. Nothing during such a look, and
/// nothing as long as all goes out at once: where the trip varies, most take longer than the quickest, and the way is
/// free. An application that then sent less would do so for no reason. With a short `queue` none gets old here, they are
/// dropped before.
fn tells_slow(p: &Pace, now: Instant, waits: Duration) -> bool {
    let dropped = |at| now.duration_since(at) < RATE_OVER;
    (waits >= p.ahead / 2 || p.dropped_at.is_some_and(dropped)) && !looks(p) && is_slow(p, now)
}

/// A CREDIT that takes even longer than this: so much waits on the way that nothing more goes out.
fn latest(p: &Pace, best: Duration) -> Duration {
    best + LATE * p.ahead.max(best / 4)
}

/// Does hardly anything wait on the way? With so much under way it never runs dry. But where 8 items take longer than
/// the quickest trip, two looks may never agree that way: once they did not, the second one waits until nothing at
/// all is there.
fn drained(p: &Pace) -> bool {
    if p.sent.is_empty() {
        return true;
    }
    let Some(&(_, best)) = p.trips.front() else {
        return false;
    };
    let step = step_bytes(p);
    if p.doubt && p.longer.is_some() && needs(p, step) > best {
        return false;
    }
    needs(p, (p.bytes as f64 - step).max(0.0)) <= best
}

/// A trip that takes longer than this waited on the way. `None`: none is known.
fn most_trip(p: &Pace) -> Option<Duration> {
    p.trips.front().map(|x| x.1 + p.ahead / 2)
}

/// Do the CREDITs take longer than at best? Then something waits on the way. Otherwise it is only the
/// application that sends more than before.
fn is_slow(p: &Pace, now: Instant) -> bool {
    let Some(most) = most_trip(p) else {
        return false;
    };
    let due = p.sent.get(STEP as usize - 1);
    (p.last_trip > most && now.duration_since(p.last_trip_at) < SLOW_COUNTS)
        || due.is_some_and(|s| now.duration_since(s.at) > most)
}

/// May the next item go out? If not, it may with the next CREDIT, never only because time goes by.
pub(crate) fn may_pace(p: &Pace, now: Instant) -> bool {
    if p.sent.len() >= MAX_FAST_QUEUE {
        return false; // no `queue` allows more, whatever credits the other side gives
    }
    if p.holds {
        return !p.sent.len().is_multiple_of(STEP as usize) || drained(p); // a CREDIT comes only for 8
    }
    let forced = p.look.as_ref().filter(|l| l.forced);
    if p.sent.len() < forced.map_or(LEAST, |l| l.before + 2 * STEP as usize) {
        return true;
    }
    let (Some(&(_, best)), Some(_)) = (p.trips.front(), p.rates.front()) else {
        return p.sent.len() < FIRST;
    };
    if now.duration_since(p.sent[STEP as usize - 1].at) > latest(p, best) {
        return false;
    }
    let half = needs(p, step_bytes(p)) / 2;
    let room = best + if p.dry { p.ahead.max(half) } else { p.ahead };
    let settled = now.duration_since(p.grew_at) > RATE_SETTLED;
    let calm = (best + p.ahead) * if settled { 2 } else { 1 }; // so long after a late CREDIT
    let full = |at| now.duration_since(at) < calm;
    // a free way may take more than it had to until now
    let more = if is_slow(p, now) || p.full_at.is_some_and(full) {
        1
    } else {
        2
    };
    needs(p, p.bytes as f64) < more * room + half
}

/// An item goes out. `under_way`: how many are there without a CREDIT; `full`: more wait.
pub(crate) fn paced(p: &mut Pace, now: Instant, size: usize, under_way: u64, full: bool) {
    let older = *p.older.get_or_insert(under_way);
    let empty = p.sent.is_empty();
    if empty {
        p.confirmed_at = now;
    }
    // Without holding back: where nothing waits here, or where the way is so long that a few items more do not count.
    let far = p.trips.front().is_some_and(|x| x.1 > p.ahead);
    let may = p.holds || (p.wants && p.look.is_none() && (!full || far));
    if (empty && older == 0) || (may && p.sent.len().is_multiple_of(STEP as usize) && drained(p)) {
        p.look = Some(Look {
            asked: p.holds || p.wants,
            forced: p.holds,
            start: now,
            last: p.last_trip_at,
            ahead: p.sent.clone(),
            before: p.sent.len(),
            gone_at: None,
            first: None,
        });
        (p.holds, p.wants) = (false, false);
    }
    p.sent.push_back(Sent {
        at: now,
        size,
        before: p.confirmed,
        before_at: p.confirmed_at,
        full,
    });
    p.bytes += size;
}

/// A CREDIT confirms the `n` oldest items.
pub(crate) fn pace_credit(p: &mut Pace, now: Instant, n: u64) {
    let older = p.older.unwrap_or(0).min(n);
    p.older = p.older.map(|x| x - older);
    let full = p.sent.back().is_some_and(|s| s.full);
    let held = full && p.sent.len() >= LEAST; // items waited here because of the pace
    let many = held || p.sent.len() >= 2 * LEAST;
    let looked = p.holds || p.look.as_ref().is_some_and(|l| l.asked);
    let (mut last, before, count) = (None, p.confirmed, p.sent.len());
    for _ in older..n {
        let Some(s) = p.sent.pop_front() else { break };
        p.bytes -= s.size;
        p.confirmed += s.size as u64;
        last = Some(s);
    }
    let Some(s) = last else { return };
    let bytes = (p.confirmed - before) as usize;
    went_through(&mut p.lately, now, bytes);
    let trip = now.duration_since(s.at);
    (p.confirmed_at, p.last_trip_at, p.last_trip) = (now, now, trip);
    while p.trips.back().is_some_and(|x| x.1 >= trip) {
        p.trips.pop_back();
    }
    p.trips.push_back((now, trip));
    while now.duration_since(p.trips[0].0) >= TRIP_COUNTS {
        p.trips.pop_front();
    }
    let took = now.duration_since(s.before_at).max(trip);
    let rate = (p.confirmed - s.before) as f64 / took.as_secs_f64().max(0.001);
    let known = p.rates.front().map_or(0.0, |r| r.1);
    if rate > 1.1 * known {
        (p.grew_at, p.full_at) = (now, None);
    }
    p.dry |= looked && p.rates.back().is_some_and(|r| rate > 1.05 * r.1);
    if (s.full && !looked) || rate >= known {
        while p.rates.back().is_some_and(|r| r.1 <= rate) {
            p.rates.pop_back();
        }
        p.rates.push_back((now, rate));
    }
    if looked {
        p.rates[0].0 = now;
    }
    // An old one goes only if there is a newer one, and not while less goes through only because the pace lets less
    // out.
    while p.rates.len() > 1
        && now.duration_since(p.rates[0].0) > RATE_COUNTS
        && (!held || trip > p.trips[0].1 + needs(p, bytes as f64))
    {
        p.rates.pop_front();
    }
    match p.slow_since {
        None => p.peak = 0.0,
        Some(at) if now.duration_since(at) >= LOOK_AFTER => p.peak = p.peak.max(rate),
        Some(_) => {}
    }
    look_at_way(p, now, count - p.sent.len(), bytes, many);
}

/// Has the way become longer, or does something wait on it? In both cases the CREDITs are late, and less under way
/// helps only against the second. The first items after hardly anything waited there tell: from the time between
/// their CREDIT and that for the next 8 follows how long 8 items take one after the other, and so how long these
/// waited for one another and for what was there before. If the rest is still clearly longer than the quickest trip,
/// twice in a row, then the way is, and what was known about it counts no more. Otherwise that is confirmed.
/// `many`: so much is under way that this never comes by itself, and while the way is slow the sender has to hold items
/// back for it now and then. Where 8 items take long that costs a pause. There it first waits for a moment that comes
/// by itself.
fn look_at_way(p: &mut Pace, now: Instant, n: usize, bytes: usize, many: bool) {
    if p.last_trip <= most_trip(p).unwrap_or_default() {
        p.slow_since = None;
    } else {
        let since = *p.slow_since.get_or_insert(now);
        if now.duration_since(since) >= LOOK_AFTER || now.duration_since(p.grew_at) > LOOK_AFTER {
            p.full_at = Some(now);
        }
    }
    if let Some(l) = &mut p.look {
        if l.before > 0 {
            l.before = l.before.saturating_sub(n);
            l.gone_at = (l.before == 0).then_some(now);
            return;
        }
        let new = l.first.is_none();
        let f = *l.first.get_or_insert_with(|| First {
            trip: p.last_trip,
            bytes,
            at: now,
            gap: l.gone_at.map(|x| now.duration_since(x)),
        });
        if new && p.sent.len() >= STEP as usize {
            return;
        }
        let best = p.trips[0].1;
        // For each byte: as long as between two CREDITs, but no longer than at the rate that is known. Without holding
        // back it is not certain that the 8 followed one another; then also no longer than at the highest since then.
        let per = |t: Duration, of: usize| t.as_secs_f64() / of.max(1) as f64;
        let highest = !l.forced && p.peak > 0.0;
        let own = 1.0 / if highest { p.peak } else { p.rates[0].1 };
        let gap = f.gap.map_or(own, |x| per(x, f.bytes));
        let mut gap = if l.forced { gap } else { gap.min(own) };
        if !new || !l.asked {
            gap = gap.min(per(now.duration_since(f.at), bytes)); // otherwise no 8 came after them
        }
        let each = gap.max(per(p.last_trip.saturating_sub(f.trip), bytes));
        let each = |size: usize| Duration::from_secs_f64(each * size as f64);
        // For what was ahead: when it was through, and from when these could be.
        let mut through = l.last;
        for x in &l.ahead {
            through = through.max(x.at + best) + each(x.size);
        }
        let wait = through.saturating_duration_since(l.start + best);
        let alone = f.trip.saturating_sub(each(f.bytes) + wait);
        if l.asked {
            (p.asked_at, p.asked_rate) = (Some(now), p.rates[0].1);
        }
        p.look = None;
        if alone <= best * 9 / 8 + p.ahead / 2 {
            p.doubt = p.longer.take().is_some();
            if p.doubt {
                p.asked_at = now.checked_sub(LOOK_EVERY - LOOK_SOON);
            }
            if alone > best {
                p.trips = VecDeque::from([(now, alone)]);
            } else {
                p.trips[0].0 = now;
            }
        } else if let Some(other) = p.longer.take() {
            p.trips = VecDeque::from([(now, f.trip.min(other))]);
            (p.slow_since, p.asked_at) = (None, None);
            (p.dry, p.doubt) = (false, false);
        } else {
            p.longer = Some(f.trip);
        }
    }
    p.wants = false;
    let Some(since) = p.slow_since else { return };
    let (slow, best) = (now.duration_since(since), p.trips[0].1);
    if slow < LOOK_AFTER + 2 * best || p.rates.back().is_some_and(|r| r.0 < since) {
        return; // the pace gets that long to let less out; and until then the rate is still that of before
    }
    let less = p.rates[0].1 < 0.8 * p.asked_rate;
    let every = if less { LOOK_SOON } else { LOOK_EVERY };
    if p.longer.is_none() && p.asked_at.is_some_and(|at| now.duration_since(at) < every) {
        return;
    }
    if many && (needs(p, step_bytes(p)) <= best / 2 || slow > LOOK_WAITS) {
        p.holds = true; // until the look begins, also if fewer are under way until then
    } else {
        p.wants = true;
    }
}

/// Does a CREDIT come from `widen`, so that it confirms nothing? That is one for other than 8 items, or for more
/// than are under way, as long as the window is no larger than `queue` with it. `queue` `None`: not known yet.
pub(crate) fn widens(n: u64, under_way: u64, window: u64, queue: Option<usize>) -> bool {
    let fits = |queue| window.saturating_add(n) <= queue as u64;
    (n != STEP || under_way < n) && queue.is_none_or(fits)
}

/// From now on at most so much of what this side sends in this fast stream waits on the way, for example 50 ms.
/// Without it a slow way fills up with items that are old when they arrive. What does not go out waits here, up to
/// `queue` items, and `stream_line` says so. Less than 20 ms counts as 20 ms, more than a minute as a minute.
///
/// Over QUIC the items of a method with a `queue` above 16 then go over the stream of the call and not in
/// datagrams, if the other side lets enough of them come at once: QUIC sends again there what is lost.
/// It has to be called before the first item. With a smaller `queue` and to older nodes nothing changes.
pub fn stream_pace(s: &Stream, ahead: Duration) {
    let mut d = s.e.data.lock().unwrap();
    match &mut d.own.pace {
        Some(p) => p.ahead = ahead_within(ahead),
        none => *none = Some(new_pace(ahead, Instant::now())),
    }
}

/// How the way of a fast stream is right now. Its rate and `slow` need `stream_pace`, except with datagrams.
pub fn stream_line(s: &Stream) -> StreamLine {
    let (queue, now) = (fast_rule(&s.c, &s.e).queue, Instant::now());
    let d = s.e.data.lock().unwrap();
    let mut l = d.own.line(now);
    if in_datagrams(&s.c, &d, queue).is_some()
        && let Some(q) = &s.c.streams
    {
        let (dropped, stuck) = (l.dropped, is_stuck(&q.datagrams, s.e.lane.number, now));
        l = datagram_line(&q.datagrams, s.e.lane.number, now);
        l.slow = slow_datagrams(q, now, l.waits, stuck);
        l.dropped = dropped;
    } else if let Some(p) = &d.own.pace {
        l.slow = tells_slow(p, now, l.waits);
        l.rate = rate_of(&p.lately, now);
        l.under_way = p.bytes;
        l.trip = p.last_trip;
        l.quickest = p.trips.front().map(|x| x.1).unwrap_or_default();
    }
    l
}

/// `stream_pace` for what a handler sends.
pub fn output_pace(o: &Output, ahead: Duration) {
    stream_pace(&o.s, ahead);
}

/// `stream_line` for what a handler sends.
pub fn output_line(o: &Output) -> StreamLine {
    stream_line(&o.s)
}

#[cfg(test)]
#[path = "fast_pace_tests.rs"]
mod tests;
