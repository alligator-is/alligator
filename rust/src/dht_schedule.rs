//! When a node publishes its entries in the DHT (SPEC 2.4, PLANUNG DH13, DB11), without network,
//! clock and randomness; times in ms:
//!
//! - The entry of today goes out at once, after `DHT_PUBLISH_MS` again, and at once when the
//!   addresses have changed.
//! - From 23:00 UTC the entry of tomorrow goes out too, at a random time before midnight, never
//!   together with the one of today: nothing shows that the two belong together.
//! - If no server has taken an entry, it goes out again after 1, 2, 4 … 10 min.
//!
//! Same as `js/src/dht-schedule.ts` and `go/dht_schedule.go`, checked with
//! vectors/dht-search.json.

use std::collections::BTreeMap;

/// An entry goes out again after ¾ of its `ttl`.
pub const DHT_PUBLISH_MS: u64 = 45 * 60_000;
/// First and longest waiting time after a failure of publishing.
pub const DHT_RETRY_MIN_MS: u64 = 60_000;
pub const DHT_RETRY_MAX_MS: u64 = 600_000;
/// First waiting time when no start contact has answered: in a network that starts all at once,
/// they may only be a little late.
pub const DHT_START_RETRY_MS: u64 = 5_000;
/// The entry of tomorrow goes out in the last hour of a day; yesterday is searched in the first
/// one.
pub const DHT_DAY_OVERLAP_MS: u64 = 3_600_000;

const DAY_MS: u64 = 86_400_000;

/// The entry of one day: when it goes out next, failures in a row, whether it is out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DhtPlanned {
    pub due: u64,
    pub fails: u32,
    pub out: bool,
}

/// The days with an entry of the node.
pub type DhtSchedule = BTreeMap<u32, DhtPlanned>;

/// Waiting time after `fails` failures in a row (from 1): 1, 2, 4, 8, 10, 10 … min.
pub fn dht_retry_ms(fails: u32) -> u64 {
    (DHT_RETRY_MIN_MS << fails.saturating_sub(1).min(10)).min(DHT_RETRY_MAX_MS)
}

/// Waiting time after `fails` attempts in a row without a start contact (from 1): 5, 10, 20, 40 s
/// … 10 min.
pub fn dht_start_retry_ms(fails: u32) -> u64 {
    (DHT_START_RETRY_MS << fails.saturating_sub(1).min(10)).min(DHT_RETRY_MAX_MS)
}

/// The day of the DHT: `floor(Unix time / 86400)`.
pub fn dht_day(now_ms: u64) -> u32 {
    (now_ms / DAY_MS) as u32
}

/// The days under whose keys a search looks: today, in the first hour also yesterday.
pub fn dht_search_days(now_ms: u64) -> Vec<u32> {
    let day = dht_day(now_ms);
    if now_ms % DAY_MS < DHT_DAY_OVERLAP_MS && day > 0 {
        return vec![day, day - 1];
    }
    vec![day]
}

/// A time until midnight, `random` in [0, 1).
fn before_midnight(now_ms: u64, random: f64) -> u64 {
    now_ms + (random * (DAY_MS - now_ms % DAY_MS) as f64) as u64
}

/// The day whose entry has to go out now, one at a time; `None`: none. `random` in [0, 1).
pub fn dht_schedule_due(s: &mut DhtSchedule, now_ms: u64, random: f64) -> Option<u32> {
    let today = dht_day(now_ms);
    let late = DAY_MS - now_ms % DAY_MS <= DHT_DAY_OVERLAP_MS;
    let last = if late { today + 1 } else { today };
    s.retain(|day, _| (today..=last).contains(day));
    let plan = |due| DhtPlanned {
        due,
        fails: 0,
        out: false,
    };
    s.entry(today).or_insert(plan(now_ms));
    if late {
        s.entry(last)
            .or_insert_with(|| plan(before_midnight(now_ms, random)));
    }
    // nothing waits longer than an hour: the clock was set back
    let due = |e: &DhtPlanned| e.due <= now_ms || e.due > now_ms + DHT_DAY_OVERLAP_MS;
    s.iter().find(|(_, e)| due(e)).map(|(day, _)| *day)
}

/// The entry of a day went out; `ok`: at least one server has taken it.
pub fn dht_schedule_done(s: &mut DhtSchedule, day: u32, now_ms: u64, ok: bool) {
    let Some(e) = s.get_mut(&day) else { return };
    if ok {
        (e.fails, e.out) = (0, true);
    } else {
        e.fails += 1;
    }
    e.due = now_ms
        + if ok {
            DHT_PUBLISH_MS
        } else {
            dht_retry_ms(e.fails)
        };
}

/// The addresses have changed: today's entry goes out at once, tomorrow's, if it is out, at
/// another random time.
pub fn dht_schedule_changed(s: &mut DhtSchedule, now_ms: u64, random: f64) {
    let today = dht_day(now_ms);
    if let Some(e) = s.get_mut(&today) {
        (e.due, e.fails) = (now_ms, 0);
    }
    if let Some(e) = s.get_mut(&(today + 1)).filter(|e| e.out) {
        (e.due, e.fails) = (before_midnight(now_ms, random), 0);
    }
}
