//! Entries that a server of the DHT keeps for others (SPEC 2.2, PLANUNG DH9, DH16): per target
//! the one with the highest `seq`. No network, no clock, no cryptography: the caller passes
//! the time and a function that checks the signature.
//!
//! Same as js/src/dht-store.ts and go/dht_store.go, checked with vectors/dht-table.json.

use std::collections::HashMap;
use std::fmt;
use std::net::IpAddr;

use crate::limits::ip_key;

/// Entries in total.
pub const DHT_MAX_STORED: usize = 10_000;
/// Entries per source: IPv4 address or IPv6 /64.
pub const DHT_MAX_STORED_PER_IP: usize = 256;
/// A server keeps an entry only if at most this many of its contacts are closer to the
/// target.
pub const DHT_MAX_CLOSER: usize = 7;
/// `seq` may be this far ahead of the clock.
pub const DHT_MAX_SEQ_AHEAD_MS: u64 = 5 * 60_000;
/// `exp` may be this far ahead of the clock.
pub const DHT_MAX_EXP_AHEAD_MS: u64 = 26 * 3_600_000;

/// Result of [`dht_store_put`]; as text (`Display`) `ok`, `known` and so on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DhtStoreResult {
    /// Stored.
    Ok,
    /// Exactly this entry is there already.
    Known,
    /// `seq` not greater than the stored one's.
    Old,
    /// No longer valid.
    Expired,
    /// `seq` or `exp` too far ahead.
    Future,
    /// Wrong signature.
    Invalid,
    /// Too many contacts are closer to the target.
    Far,
    /// A limit is reached.
    Full,
}

impl fmt::Display for DhtStoreResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            DhtStoreResult::Ok => "ok",
            DhtStoreResult::Known => "known",
            DhtStoreResult::Old => "old",
            DhtStoreResult::Expired => "expired",
            DhtStoreResult::Future => "future",
            DhtStoreResult::Invalid => "invalid",
            DhtStoreResult::Far => "far",
            DhtStoreResult::Full => "full",
        })
    }
}

/// What a `store` brings: the entry, its fields, where it came from and how near the node is.
#[derive(Clone, Copy, Debug)]
pub struct DhtPut<'a> {
    pub target: &'a [u8],
    /// Unix time in ms.
    pub seq: u64,
    /// Unix time in ms, the last moment at which the entry is valid.
    pub exp: u64,
    /// The whole `dht-entry`.
    pub entry: &'a [u8],
    /// Source IP.
    pub ip: IpAddr,
    /// Contacts closer to the target than the node (`dht_closer_count`).
    pub closer: usize,
}

/// A stored entry; `source` is the key of the IP that stored it first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DhtStored {
    pub seq: u64,
    pub exp: u64,
    pub entry: Vec<u8>,
    pub source: Vec<u8>,
}

/// Entries per target and their number per source.
#[derive(Clone, Debug)]
pub struct DhtStore {
    pub max: usize,
    pub per_ip: usize,
    pub entries: HashMap<Vec<u8>, DhtStored>,
    pub sources: HashMap<Vec<u8>, usize>,
}

/// Creates an empty store, usually with `DHT_MAX_STORED` and `DHT_MAX_STORED_PER_IP`.
pub fn create_dht_store(max: usize, per_ip: usize) -> DhtStore {
    DhtStore {
        max,
        per_ip,
        entries: HashMap::new(),
        sources: HashMap::new(),
    }
}

/// Still valid? An `exp` too far ahead means that the clock has jumped back since.
fn alive(e: &DhtStored, now_ms: u64) -> bool {
    now_ms <= e.exp && e.exp <= now_ms.saturating_add(DHT_MAX_EXP_AHEAD_MS)
}

/// The network of a source key, for limits that a whole IPv6 prefix shares: the IPv4 address or the
/// first 6 bytes of a /64.
pub(crate) fn dht_net_of(source: &[u8]) -> &[u8] {
    &source[..source.len().min(6)]
}

/// Whose entry gives way to a new one from `source` when the store is full: the network with the most
/// entries, if it has at least two more than that of `source`, and of these the one that ends first.
/// So nobody can keep the others out by filling the store. With equal numbers the smaller key counts.
fn gives_way(s: &DhtStore, source: &[u8]) -> Option<Vec<u8>> {
    let mut nets: HashMap<&[u8], usize> = HashMap::new();
    for (k, n) in &s.sources {
        *nets.entry(dht_net_of(k)).or_default() += n;
    }
    let own = nets.get(dht_net_of(source)).copied().unwrap_or(0);
    let most = nets.iter().filter(|(_, n)| **n >= own + 2);
    let (net, _) = most.max_by(|a, b| a.1.cmp(b.1).then_with(|| b.0.cmp(a.0)))?;
    let mine = s
        .entries
        .iter()
        .filter(|(_, e)| dht_net_of(&e.source) == *net);
    let first = mine.min_by(|a, b| a.1.exp.cmp(&b.1.exp).then_with(|| a.0.cmp(b.0)));
    first.map(|(target, _)| target.clone())
}

fn remove(s: &mut DhtStore, target: &[u8]) {
    let Some(e) = s.entries.remove(target) else {
        return;
    };
    if let Some(n) = s.sources.get_mut(&e.source) {
        *n -= 1;
        if *n == 0 {
            s.sources.remove(&e.source);
        }
    }
}

/// The stored entry; one that is no longer valid drops out here.
fn look_up<'a>(s: &'a mut DhtStore, target: &[u8], now_ms: u64) -> Option<&'a DhtStored> {
    if s.entries.get(target).is_some_and(|e| !alive(e, now_ms)) {
        remove(s, target);
    }
    s.entries.get(target)
}

/// Stores an entry if every rule allows it. `valid` checks signature and form; it is called
/// last and at most once, so that everything cheap is refused before. A higher `seq`
/// replaces the entry also when the store is full; it still counts for its first source. A new one
/// takes the place of another when the store is full (`gives_way`).
pub fn dht_store_put(
    s: &mut DhtStore,
    p: &DhtPut<'_>,
    valid: impl FnOnce() -> bool,
    now_ms: u64,
) -> DhtStoreResult {
    if now_ms > p.exp {
        return DhtStoreResult::Expired;
    }
    if p.seq > now_ms.saturating_add(DHT_MAX_SEQ_AHEAD_MS)
        || p.exp > now_ms.saturating_add(DHT_MAX_EXP_AHEAD_MS)
    {
        return DhtStoreResult::Future;
    }
    if p.closer > DHT_MAX_CLOSER {
        return DhtStoreResult::Far;
    }
    let old = match look_up(s, p.target, now_ms) {
        Some(old) if old.entry == p.entry => return DhtStoreResult::Known,
        Some(old) if p.seq <= old.seq => return DhtStoreResult::Old,
        old => old.map(|e| e.source.clone()),
    };
    let new = old.is_none();
    let source = old.unwrap_or_else(|| ip_key(p.ip));
    let from_source = s.sources.get(&source).copied().unwrap_or(0);
    if new && from_source >= s.per_ip {
        return DhtStoreResult::Full;
    }
    let mut loser = None;
    if new && s.entries.len() >= s.max {
        loser = gives_way(s, &source);
        if loser.is_none() {
            return DhtStoreResult::Full;
        }
    }
    if !valid() {
        return DhtStoreResult::Invalid;
    }
    if let Some(target) = loser {
        remove(s, &target);
    }
    if new {
        s.sources.insert(source.clone(), from_source + 1);
    }
    let stored = DhtStored {
        seq: p.seq,
        exp: p.exp,
        entry: p.entry.to_vec(),
        source,
    };
    s.entries.insert(p.target.to_vec(), stored);
    DhtStoreResult::Ok
}

/// The entry for a target as long as it is valid.
pub fn dht_store_get<'a>(s: &'a mut DhtStore, target: &[u8], now_ms: u64) -> Option<&'a [u8]> {
    look_up(s, target, now_ms).map(|e| e.entry.as_slice())
}

/// Drops everything that is no longer valid (once a minute); returns how many entries that
/// were.
pub fn dht_store_sweep(s: &mut DhtStore, now_ms: u64) -> usize {
    let entries = s.entries.iter();
    let dead = entries.filter(|(_, e)| !alive(e, now_ms));
    let dead: Vec<Vec<u8>> = dead.map(|(target, _)| target.clone()).collect();
    for target in &dead {
        remove(s, target);
    }
    dead.len()
}
