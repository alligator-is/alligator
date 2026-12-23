//! What a node of the DHT accepts from the network (SPEC 2.3, PLANUNG DH5, DH16), as functions
//! without network and clock: the time window of requests, the memory of nonces against
//! repetition, and the limits per IP and for own `ping`.
//!
//! Same in `js/src/dht-guard.ts` and `go/dht_guard.go`, checked with vectors/dht-guard.json.

use std::collections::{HashMap, HashSet};
use std::fmt;

/// The time `t` of a request may differ from the own clock by this many seconds.
pub const DHT_TIME_WINDOW_S: u64 = 60;
/// At most this many nonces are remembered; beyond, new requests are dropped.
pub const DHT_MAX_NONCES: usize = 100_000;
/// Requests per IP (IPv6 /64) and second.
pub const DHT_REQUESTS_PER_IP: usize = 50;
/// `store` per IP (IPv6 /64) and minute.
pub const DHT_STORES_PER_IP: usize = 30;
/// Own `ping` to candidates and contacts per second, for the whole node.
pub const DHT_PINGS_PER_S: usize = 20;

/// Limits of `create_dht_guard`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DhtGuardLimits {
    pub requests_per_ip: usize,
    pub stores_per_ip: usize,
    pub nonces: usize,
    pub pings: usize,
}

impl Default for DhtGuardLimits {
    fn default() -> Self {
        DhtGuardLimits {
            requests_per_ip: DHT_REQUESTS_PER_IP,
            stores_per_ip: DHT_STORES_PER_IP,
            nonces: DHT_MAX_NONCES,
            pings: DHT_PINGS_PER_S,
        }
    }
}

/// Counts per key in a fixed window, one for all keys, so that it needs no cleaning up.
#[derive(Clone, Debug, Default)]
struct Window {
    start: u64,
    counts: HashMap<Vec<u8>, usize>,
}

/// What has come in lately, for `dht_admit`, `dht_admit_store` and `dht_admit_ping`.
#[derive(Clone, Debug)]
pub struct DhtGuard {
    pub limits: DhtGuardLimits,
    /// Number of nonces in `seen`.
    pub remembered: usize,
    /// Nonces by the time `t` of their request: a repeated packet has the same `t`.
    seen: HashMap<u64, HashSet<[u8; 12]>>,
    /// Second of the last cleaning of `seen`.
    cleaned: u64,
    requests: Window,
    stores: Window,
    pinged: Window,
}

/// Creates the empty memory of a node.
pub fn create_dht_guard(limits: DhtGuardLimits) -> DhtGuard {
    DhtGuard {
        limits,
        remembered: 0,
        seen: HashMap::new(),
        cleaned: 0,
        requests: Window::default(),
        stores: Window::default(),
        pinged: Window::default(),
    }
}

/// Counts `key` in the window; false when it had its `max` already.
fn take(w: &mut Window, key: &[u8], max: usize, length_ms: u64, clock_ms: u64) -> bool {
    if clock_ms.saturating_sub(w.start) >= length_ms {
        w.start = clock_ms;
        w.counts.clear();
    }
    let n = w.counts.entry(key.to_vec()).or_default();
    let ok = *n < max;
    *n += usize::from(ok);
    ok
}

/// Nonces of requests that are outside the window by now cannot come back.
fn clean(g: &mut DhtGuard, now_s: u64) {
    if now_s == g.cleaned {
        return;
    }
    g.cleaned = now_s;
    g.seen
        .retain(|t, _| now_s.saturating_sub(*t) <= DHT_TIME_WINDOW_S);
    g.remembered = g.seen.values().map(HashSet::len).sum();
}

/// Whether a request is answered (`Ok`) or why it is dropped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DhtVerdict {
    Ok,
    /// Outside the time window.
    Time,
    /// This packet was here before.
    Replay,
    /// Too many from this IP.
    Rate,
    /// No room for its nonce.
    Full,
}

impl fmt::Display for DhtVerdict {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            DhtVerdict::Ok => "ok",
            DhtVerdict::Time => "time",
            DhtVerdict::Replay => "replay",
            DhtVerdict::Rate => "rate",
            DhtVerdict::Full => "full",
        })
    }
}

/// Decides on a request that has been decrypted and read, before anything expensive. `ip`: key
/// of the source (IPv4 address or IPv6 /64), `nonce`: that of its packet, `t`: its time.
/// `now_s` is the Unix time, `clock_ms` a clock that is never set back. Only an accepted
/// request takes room for its nonce, so one IP cannot fill the memory beyond its limit.
pub fn dht_admit(
    g: &mut DhtGuard,
    ip: &[u8],
    nonce: &[u8; 12],
    t: u64,
    now_s: u64,
    clock_ms: u64,
) -> DhtVerdict {
    if now_s.abs_diff(t) > DHT_TIME_WINDOW_S {
        return DhtVerdict::Time;
    }
    clean(g, now_s);
    if g.seen.get(&t).is_some_and(|n| n.contains(nonce)) {
        return DhtVerdict::Replay;
    }
    if !take(
        &mut g.requests,
        ip,
        g.limits.requests_per_ip,
        1000,
        clock_ms,
    ) {
        return DhtVerdict::Rate;
    }
    if g.remembered >= g.limits.nonces {
        return DhtVerdict::Full;
    }
    g.seen.entry(t).or_default().insert(*nonce);
    g.remembered += 1;
    DhtVerdict::Ok
}

/// May this IP store one more entry in this minute? Otherwise the answer is `full`.
pub fn dht_admit_store(g: &mut DhtGuard, ip: &[u8], clock_ms: u64) -> bool {
    take(&mut g.stores, ip, g.limits.stores_per_ip, 60_000, clock_ms)
}

/// May the node send one more `ping` in this second?
pub fn dht_admit_ping(g: &mut DhtGuard, clock_ms: u64) -> bool {
    take(&mut g.pinged, &[], g.limits.pings, 1000, clock_ms)
}
