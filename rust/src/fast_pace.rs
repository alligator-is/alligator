//! How much of a fast stream may be under way (SPEC 5.7). Each CREDIT of the other side confirms 8 items. From
//! that the sender learns how much the way takes and how long it needs at best, and sends only so much that at
//! most `ahead` of it waits on the way. The rest waits here, where the oldest can still go and where the
//! application sees it (`stream_line`). Same behaviour as go/fast_pace.go and js/src/fast-pace.ts.

use crate::callstate::STREAM_WINDOW;
use crate::fast::{datagrams, in_datagrams};
use crate::fast_queue::fast_rule;
use crate::quic_datagram::datagram_line;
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
/// The way has become slower than its rate says once a CREDIT is late by so many times `ahead`.
const LATE: u32 = 3;
/// `ahead` is at least that: the clock and the other side are not more exact.
const LEAST_AHEAD: Duration = Duration::from_millis(20);
/// How long the quickest trip counts, and the fastest rate.
const TRIP_COUNTS: Duration = Duration::from_secs(20);
const RATE_COUNTS: Duration = Duration::from_millis(500);
/// Over so much time `StreamLine::rate` goes.
pub(crate) const RATE_OVER: Duration = Duration::from_millis(300);
/// QUIC measures the way of datagrams itself; if one waits longer than that, the way takes no more.
const DATAGRAM_WAITS: Duration = Duration::from_millis(30);

/// What a sender knows about the way of a fast stream (`stream_line`).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StreamLine {
    /// The way is slower than it can be: something waits on it. A program that can send less does it now, before
    /// items are dropped.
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
    l.push_back((now, bytes));
    l.retain(|x| now.duration_since(x.0) < RATE_OVER);
}

pub(crate) fn rate_of(l: &Lately, now: Instant) -> f64 {
    let counts = l.iter().filter(|x| now.duration_since(x.0) < RATE_OVER);
    counts.map(|x| x.1).sum::<usize>() as f64 / RATE_OVER.as_secs_f64()
}

struct Sent {
    at: Instant,
    size: usize,
    /// what was confirmed until then, and when the last of it was
    before: u64,
    before_at: Instant,
    /// more waited then: the rate is that of the way and not that of the application
    full: bool,
}

pub(crate) struct Pace {
    ahead: Duration,
    /// items under way that went out before the first one here
    older: Option<u64>,
    sent: VecDeque<Sent>,
    bytes: usize,
    confirmed: u64,
    confirmed_at: Instant,
    trips: VecDeque<(Instant, Duration)>,
    rates: VecDeque<(Instant, f64)>,
    last_trip: Duration,
    lately: Lately,
}

pub(crate) fn new_pace(ahead: Duration, now: Instant) -> Pace {
    Pace {
        ahead: ahead.max(LEAST_AHEAD),
        older: None,
        sent: VecDeque::new(),
        bytes: 0,
        confirmed: 0,
        confirmed_at: now,
        trips: VecDeque::new(),
        rates: VecDeque::new(),
        last_trip: Duration::ZERO,
        lately: Lately::new(),
    }
}

fn quickest(p: &Pace) -> Option<Duration> {
    p.trips.iter().map(|x| x.1).min()
}

/// Do the CREDITs take longer than at best? Then something waits on the way. Otherwise it is only the
/// application that sends more than before.
fn is_slow(p: &Pace, now: Instant) -> bool {
    let Some(quickest) = quickest(p) else {
        return false;
    };
    let most = quickest + p.ahead / 2;
    let due = p.sent.get(STEP as usize - 1);
    p.last_trip > most || due.is_some_and(|s| now.duration_since(s.at) > most)
}

/// May the next item go out? If not, it may with the next CREDIT, never only because time goes by.
pub(crate) fn may_pace(p: &Pace, now: Instant) -> bool {
    if p.sent.len() < LEAST {
        return true;
    }
    let rate = p.rates.iter().map(|x| x.1).reduce(f64::max);
    let (Some(quickest), Some(rate)) = (quickest(p), rate) else {
        return p.sent.len() < FIRST;
    };
    if now.duration_since(p.sent[STEP as usize - 1].at) > quickest + LATE * p.ahead {
        return false;
    }
    // a free way may take more than it had to until now
    let more = if is_slow(p, now) { 1.0 } else { 2.0 };
    let half_a_step = (p.bytes / p.sent.len() * STEP as usize / 2) as f64;
    (p.bytes as f64) < more * rate * (quickest + p.ahead).as_secs_f64() + half_a_step
}

/// An item goes out. `credits`: how many there were at the start and are left now; `full`: more wait.
pub(crate) fn paced(p: &mut Pace, now: Instant, size: usize, credits: (u64, u64), full: bool) {
    p.older.get_or_insert(credits.0.saturating_sub(credits.1));
    if p.sent.is_empty() {
        p.confirmed_at = now;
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
    let (mut last, before) = (None, p.confirmed);
    for _ in older..n {
        let Some(s) = p.sent.pop_front() else { break };
        p.bytes -= s.size;
        p.confirmed += s.size as u64;
        last = Some(s);
    }
    let Some(s) = last else { return };
    went_through(&mut p.lately, now, (p.confirmed - before) as usize);
    p.confirmed_at = now;
    p.last_trip = now.duration_since(s.at);
    p.trips.push_back((now, p.last_trip));
    p.trips.retain(|x| now.duration_since(x.0) < TRIP_COUNTS);
    let took = now.duration_since(s.before_at).max(p.last_trip);
    let rate = (p.confirmed - s.before) as f64 / took.as_secs_f64().max(0.001);
    if s.full || p.rates.iter().all(|r| rate >= r.1) {
        p.rates.push_back((now, rate));
    }
    // an old one goes only if there is a newer one
    while p.rates.len() > 1 && now.duration_since(p.rates[0].0) > RATE_COUNTS {
        p.rates.pop_front();
    }
}

/// From now on at most so much of what this side sends in this fast stream waits on the way, for example 50 ms.
/// Without it a slow way fills up with items that are old when they arrive. What does not go out waits here, up to
/// `queue` items, and `stream_line` says so.
///
/// Over QUIC the items of a method with a `queue` above 16 then go over the stream of the call and not in
/// datagrams, if the other side lets enough of them come at once: QUIC sends again there what is lost.
/// It has to be called before the first item. With a smaller `queue` and to older nodes nothing changes.
pub fn stream_pace(s: &Stream, ahead: Duration) {
    let mut d = s.e.data.lock().unwrap();
    match &mut d.own.pace {
        Some(p) => p.ahead = ahead.max(LEAST_AHEAD),
        none => *none = Some(new_pace(ahead, Instant::now())),
    }
}

/// How the way of a fast stream is right now. Its rate and `slow` need `stream_pace`, except with datagrams.
pub fn stream_line(s: &Stream) -> StreamLine {
    let (queue, now) = (fast_rule(&s.c, &s.e).queue, Instant::now());
    let d = s.e.data.lock().unwrap();
    let mut l = d.own.line(now);
    if in_datagrams(&s.c, &d, queue).is_some()
        && let Some(q) = datagrams(&s.c)
    {
        let dropped = l.dropped;
        l = datagram_line(q, s.e.lane.number, now);
        l.slow = l.waits > DATAGRAM_WAITS;
        l.dropped = dropped;
    } else if let Some(p) = &d.own.pace {
        l.slow = is_slow(p, now);
        l.rate = rate_of(&p.lately, now);
        l.under_way = p.bytes;
        l.trip = p.last_trip;
        l.quickest = quickest(p).unwrap_or_default();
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

/// With so many credits a call starts, once the other side has widened its window.
pub(crate) fn all_credits(widened: bool, queue: usize) -> u64 {
    if widened {
        STREAM_WINDOW.max(queue as u64)
    } else {
        STREAM_WINDOW
    }
}

#[cfg(test)]
#[path = "fast_pace_tests.rs"]
mod tests;
