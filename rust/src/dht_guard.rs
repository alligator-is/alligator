//! What a node of the DHT accepts from the network (SPEC 2.3, PLANUNG DH5, DH16), as functions
//! without network and clock: the time window of requests, the memory of nonces against
//! repetition, and the limits per IP and for own `ping`.
//!
//! Same in `js/src/dht-guard.ts` and `go/dht_guard.go`, checked with vectors/dht-guard.json.

use std::collections::HashMap;
use std::fmt;

/// The time `t` of a request may differ from the own clock by this many seconds.
pub const DHT_TIME_WINDOW_S: u64 = 60;
/// At most this many nonces are remembered; beyond, new requests are dropped.
pub const DHT_MAX_NONCES: usize = 100_000;
/// Once half of the nonces are taken, a network (IPv4 address or IPv6 /48) keeps at most this many.
pub const DHT_NONCES_PER_NET: usize = 100;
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
    pub nonces_per_net: usize,
    pub pings: usize,
}

impl Default for DhtGuardLimits {
    fn default() -> Self {
        DhtGuardLimits {
            requests_per_ip: DHT_REQUESTS_PER_IP,
            stores_per_ip: DHT_STORES_PER_IP,
            nonces: DHT_MAX_NONCES,
            nonces_per_net: DHT_NONCES_PER_NET,
            pings: DHT_PINGS_PER_S,
        }
    }
}

/// Counts per key in a fixed window, one for all keys.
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
    /// Nonces by the time `t` of their request, each with the network it came from: a repeated packet
    /// has the same `t`.
    seen: HashMap<u64, HashMap<[u8; 12], Vec<u8>>>,
    /// The same per network of the source.
    nets: HashMap<Vec<u8>, usize>,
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
        nets: HashMap::new(),
        cleaned: 0,
        requests: Window::default(),
        stores: Window::default(),
        pinged: Window::default(),
    }
}

/// Windows of the requests and `store` per IP.
const REQUESTS_MS: u64 = 1000;
const STORES_MS: u64 = 60_000;

fn over(w: &Window, length_ms: u64, clock_ms: u64) -> bool {
    clock_ms.saturating_sub(w.start) >= length_ms
}

/// Counts `key` in the window; false when it had its `max` already.
fn take(w: &mut Window, key: &[u8], max: usize, length_ms: u64, clock_ms: u64) -> bool {
    if over(w, length_ms, clock_ms) {
        w.start = clock_ms;
        w.counts.clear();
    }
    let n = w.counts.entry(key.to_vec()).or_default();
    let ok = *n < max;
    *n += usize::from(ok);
    ok
}

/// Removes the counters per IP that limit nothing any more, because their window is over (13.3).
/// Whoever is limited now stays limited.
pub fn dht_guard_sweep(g: &mut DhtGuard, clock_ms: u64) {
    if over(&g.requests, REQUESTS_MS, clock_ms) {
        g.requests.counts.clear();
    }
    if over(&g.stores, STORES_MS, clock_ms) {
        g.stores.counts.clear();
    }
}

/// How many counters per IP there are.
#[cfg(test)]
pub(crate) fn counted_ips(g: &DhtGuard) -> usize {
    g.requests.counts.len() + g.stores.counts.len()
}

/// Nonces of requests that are outside the window by now cannot come back.
fn clean(g: &mut DhtGuard, now_s: u64) {
    if now_s == g.cleaned {
        return;
    }
    g.cleaned = now_s;
    let nets = &mut g.nets;
    g.seen.retain(|t, nonces| {
        let keep = now_s.saturating_sub(*t) <= DHT_TIME_WINDOW_S;
        for net in nonces.values().filter(|_| !keep) {
            if let Some(n) = nets.get_mut(net) {
                *n -= 1;
                if *n == 0 {
                    nets.remove(net);
                }
            }
        }
        keep
    });
    g.remembered = g.seen.values().map(HashMap::len).sum();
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
/// of the source (IPv4 address or IPv6 /64), `net`: that of its network (`dht_net_of`), `nonce`:
/// that of its packet, `t`: its time. `now_s` is the Unix time, `clock_ms` a clock that is never set
/// back. Only an accepted request takes room for its nonce. The second half of the room is for
/// networks that ask little: so a few that ask much do not silence the server for everybody.
pub fn dht_admit(
    g: &mut DhtGuard,
    ip: &[u8],
    net: &[u8],
    nonce: &[u8; 12],
    t: u64,
    now_s: u64,
    clock_ms: u64,
) -> DhtVerdict {
    if now_s.abs_diff(t) > DHT_TIME_WINDOW_S {
        return DhtVerdict::Time;
    }
    clean(g, now_s);
    if g.seen.get(&t).is_some_and(|n| n.contains_key(nonce)) {
        return DhtVerdict::Replay;
    }
    if !take(
        &mut g.requests,
        ip,
        g.limits.requests_per_ip,
        REQUESTS_MS,
        clock_ms,
    ) {
        return DhtVerdict::Rate;
    }
    let mine = g.nets.get(net).copied().unwrap_or(0);
    let half = g.remembered * 2 >= g.limits.nonces;
    if g.remembered >= g.limits.nonces || (half && mine >= g.limits.nonces_per_net) {
        return DhtVerdict::Full;
    }
    g.seen.entry(t).or_default().insert(*nonce, net.to_vec());
    g.nets.insert(net.to_vec(), mine + 1);
    g.remembered += 1;
    DhtVerdict::Ok
}

/// May this IP store one more entry in this minute? Otherwise the answer is `full`.
pub fn dht_admit_store(g: &mut DhtGuard, ip: &[u8], clock_ms: u64) -> bool {
    take(
        &mut g.stores,
        ip,
        g.limits.stores_per_ip,
        STORES_MS,
        clock_ms,
    )
}

/// May the node send one more `ping` in this second?
pub fn dht_admit_ping(g: &mut DhtGuard, clock_ms: u64) -> bool {
    take(&mut g.pinged, &[], g.limits.pings, 1000, clock_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    // PV24: counters go with their window, whoever is limited stays limited.
    #[test]
    fn sweep_of_the_guard() {
        let mut g = create_dht_guard(DhtGuardLimits {
            requests_per_ip: 1,
            stores_per_ip: 1,
            ..Default::default()
        });
        let ask = |g: &mut DhtGuard, nonce: u8, clock: u64| {
            dht_admit(g, b"old", b"old", &[nonce; 12], 1000, 1000, clock)
        };
        assert_eq!(ask(&mut g, 1, 100_000), DhtVerdict::Ok);
        assert!(dht_admit_store(&mut g, b"old", 100_000));
        dht_guard_sweep(&mut g, 100_999);
        assert_eq!(g.requests.counts.len(), 1, "the second still runs");
        assert_eq!(ask(&mut g, 2, 100_999), DhtVerdict::Rate);
        dht_guard_sweep(&mut g, 101_000);
        assert_eq!((g.requests.counts.len(), g.stores.counts.len()), (0, 1));
        assert!(!dht_admit_store(&mut g, b"old", 159_999), "still limited");
        dht_guard_sweep(&mut g, 160_000);
        assert!(g.stores.counts.is_empty());
        assert!(dht_admit_store(&mut g, b"old", 160_000));
    }
}
