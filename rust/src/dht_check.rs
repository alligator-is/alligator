//! Which contacts a node with `"verify"` checks next with `node.dht.join` (SPEC 2.3, PLANUNG DH14,
//! DH16), as functions without network, clock and randomness. Whoever names itself in a request
//! could otherwise make the node open any number of TCP connections:
//!
//! - At most `DHT_CHECKS` at once, `DHT_CHECKS_UNASKED` of them for contacts that nobody waits for,
//!   and never two for one source (IPv4 address or IPv6 /64).
//! - First those a search or the start waits for (`urgent`), then those whose source had the fewest
//!   failed checks in the last hour, then in the order they came.
//! - At most `DHT_CHECKS_WAITING` wait. Beyond, the last one of the source with the most goes.
//! - After a failed check a contact waits for 1, 2, 4 … 60 min.
//!
//! A contact is `key` (peer ID and address): nobody can keep another node out with its peer ID. Same
//! as `js/src/dht-check.ts` and `go/dht_check.go`, checked with vectors/dht-check.json.

use std::collections::HashMap;
use std::hash::Hash;

/// Checks at the same time.
pub const DHT_CHECKS: usize = 4;
/// Of these at most so many for contacts that no search waits for.
pub const DHT_CHECKS_UNASKED: usize = 3;
/// Contacts that wait for their check.
pub const DHT_CHECKS_WAITING: usize = 64;
/// Pause of a contact after its first failed check; it doubles with each further one.
pub const DHT_CHECK_PAUSE_MS: u64 = 60_000;
/// Longest pause.
pub const DHT_CHECK_PAUSE_MAX_MS: u64 = 3_600_000;
/// Failed checks of a source count for this long after the last one.
pub const DHT_CHECK_SOURCE_MS: u64 = 3_600_000;
/// Contacts and sources with failed checks that are remembered; beyond, all are forgotten.
pub const DHT_CHECK_MEMORY: usize = 10_000;
/// A contact is checked again in the last hour (or half, if it was verified for less than two).
pub const DHT_RENEW_MS: u64 = 3_600_000;
/// At the earliest this long after the last check.
pub const DHT_RENEW_MIN_MS: u64 = 60_000;

#[derive(Clone, Debug)]
pub(crate) struct Entry<K, S> {
    pub(crate) key: K,
    source: S,
    urgent: bool,
}

/// The checks of a node: running and waiting ones, and what has failed.
#[derive(Debug)]
pub struct DhtChecks<K, S> {
    pub(crate) running: Vec<Entry<K, S>>,
    /// In the order they came.
    waiting: Vec<Entry<K, S>>,
    /// Per contact: failed checks in a row, and until when (clock) it pauses.
    pub(crate) failed: HashMap<K, (u32, u64)>,
    /// Per source: failed checks, and when the last one was (clock).
    pub(crate) sources: HashMap<S, (u32, u64)>,
}

pub fn create_dht_checks<K, S>() -> DhtChecks<K, S> {
    DhtChecks {
        running: Vec::new(),
        waiting: Vec::new(),
        failed: HashMap::new(),
        sources: HashMap::new(),
    }
}

/// Does this contact still pause after a failed check?
pub fn dht_check_paused<K: Eq + Hash, S>(c: &DhtChecks<K, S>, key: &K, clock_ms: u64) -> bool {
    c.failed
        .get(key)
        .is_some_and(|(_, until)| clock_ms < *until)
}

/// The entry that goes when too many wait: the last one of the source with the most, urgent ones
/// only if there are no others.
fn surplus<K, S: Eq + Hash>(c: &DhtChecks<K, S>) -> usize {
    let all_urgent = c.waiting.iter().all(|e| e.urgent);
    let counts = |e: &Entry<K, S>| all_urgent || !e.urgent;
    let mut count: HashMap<&S, usize> = HashMap::new();
    for e in c.waiting.iter().filter(|e| counts(e)) {
        *count.entry(&e.source).or_default() += 1;
    }
    let most = count.values().max().copied();
    let goes = |e: &Entry<K, S>| counts(e) && count.get(&e.source).copied() == most;
    c.waiting.iter().rposition(goes).expect("somebody waits")
}

/// Someone wants this contact to be checked; `urgent`: a search or the start waits for it. False if
/// it is not: it pauses, or too many wait. The second is another one that has lost its place.
pub fn dht_check_want<K: Eq + Hash, S: Eq + Hash>(
    c: &mut DhtChecks<K, S>,
    key: K,
    source: S,
    urgent: bool,
    clock_ms: u64,
) -> (bool, Option<K>) {
    let mut all = c.running.iter_mut().chain(&mut c.waiting);
    if let Some(known) = all.find(|e| e.key == key) {
        known.urgent |= urgent;
        return (true, None);
    }
    if dht_check_paused(c, &key, clock_ms) {
        return (false, None);
    }
    c.waiting.push(Entry {
        key,
        source,
        urgent,
    });
    if c.waiting.len() <= DHT_CHECKS_WAITING {
        return (true, None);
    }
    let (out, own) = (surplus(c), c.waiting.len() - 1);
    let gone = c.waiting.remove(out).key;
    if out == own {
        (false, None)
    } else {
        (true, Some(gone))
    }
}

/// The contacts to check now; they count as running from here on.
pub fn dht_check_next<K: Eq + Hash + Clone, S: Eq + Hash>(
    c: &mut DhtChecks<K, S>,
    clock_ms: u64,
) -> Vec<K> {
    let mut out = Vec::new();
    while c.running.len() < DHT_CHECKS {
        let room = c.running.iter().filter(|e| !e.urgent).count() < DHT_CHECKS_UNASKED;
        let may =
            |e: &Entry<K, S>| (e.urgent || room) && !c.running.iter().any(|r| r.source == e.source);
        let fails = |e: &Entry<K, S>| match c.sources.get(&e.source) {
            Some((times, at)) if clock_ms.saturating_sub(*at) < DHT_CHECK_SOURCE_MS => *times,
            _ => 0,
        };
        let all = c.waiting.iter().enumerate().filter(|(_, e)| may(e));
        // the first one of the best
        let Some((best, _)) = all.min_by_key(|(_, e)| (!e.urgent, fails(e))) else {
            break;
        };
        let e = c.waiting.remove(best);
        out.push(e.key.clone());
        c.running.push(e);
    }
    out
}

/// Writes into a memory that forgets everything when it is full.
fn remember<K: Eq + Hash>(m: &mut HashMap<K, (u32, u64)>, key: K, v: (u32, u64)) {
    if !m.contains_key(&key) && m.len() >= DHT_CHECK_MEMORY {
        m.clear();
    }
    m.insert(key, v);
}

/// A check is over.
pub fn dht_check_done<K: Eq + Hash, S: Eq + Hash>(
    c: &mut DhtChecks<K, S>,
    key: &K,
    ok: bool,
    clock_ms: u64,
) {
    let Some(i) = c.running.iter().position(|e| e.key == *key) else {
        return;
    };
    let e = c.running.remove(i);
    if ok {
        c.failed.remove(key);
        c.sources.remove(&e.source);
        return;
    }
    let times = c.failed.get(key).map_or(0, |f| f.0) + 1;
    let pause = (DHT_CHECK_PAUSE_MS << (times - 1).min(10)).min(DHT_CHECK_PAUSE_MAX_MS);
    remember(&mut c.failed, e.key, (times, clock_ms + pause));
    let before = match c.sources.get(&e.source) {
        Some((n, at)) if clock_ms.saturating_sub(*at) < DHT_CHECK_SOURCE_MS => *n,
        _ => 0,
    };
    remember(&mut c.sources, e.source, (before + 1, clock_ms));
}

/// The contact is verified without its own check: it waits no longer, and its failed ones are
/// forgotten.
pub fn dht_check_forget<K: Eq + Hash, S>(c: &mut DhtChecks<K, S>, key: &K) {
    c.waiting.retain(|e| e.key != *key);
    c.failed.remove(key);
}

/// Forgets the sources whose failed checks count no more (13.3); nothing else changes by it.
pub fn dht_check_sweep<K, S: Eq + Hash>(c: &mut DhtChecks<K, S>, clock_ms: u64) {
    c.sources
        .retain(|_, (_, at)| clock_ms.saturating_sub(*at) < DHT_CHECK_SOURCE_MS);
}

/// Is it time to check a contact again that was verified at `from` and is so up to `until` (ms of
/// one clock)?
pub fn dht_renew_due(from: u64, until: u64, now: u64) -> bool {
    now.saturating_sub(from) >= DHT_RENEW_MIN_MS
        && until.saturating_sub(now) <= DHT_RENEW_MS.min(until.saturating_sub(from) / 2)
}

// The order is in rust/tests/dht_check.rs.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_memory_of_failed_checks_is_bounded() {
        let mut c = create_dht_checks();
        for i in 0..=DHT_CHECK_MEMORY {
            dht_check_want(&mut c, i, i, false, 0);
            dht_check_next(&mut c, 0);
            dht_check_done(&mut c, &i, false, 0);
        }
        assert_eq!((c.failed.len(), c.sources.len()), (1, 1));
    }
}
