//! Whether the own entry is still in the DHT (SPEC 2.4, PLANUNG KU1). Servers keep entries only in
//! memory and give them on to nobody: when those that took it are replaced or start again, nobody
//! finds the node until it publishes the next time. So the node asks one of them now and then, and
//! soon after a sign that something has happened to one.
//!
//! Used by the loop in `dht_run.rs`. Same behaviour as `js/src/dht-kept.ts` and `go/dht_kept.go`.

use std::sync::Arc;

use tokio::task::JoinSet;

use crate::dht_entry::open_dht_entry;
use crate::dht_message::{DhtQuery, DhtReply};
use crate::dht_schedule::DHT_PUBLISH_MS;
use crate::dht_service::{DhtService, address_of, clock, dht_ask_valid, lock, now};
use crate::dht_table::{DhtNode, DhtTable, dht_contact_of};
use crate::identity::PeerId;

/// One of the servers with the entry is asked about this often.
pub const DHT_LOOK_MS: u64 = 300_000;
/// After a sign within this time: many nodes see the same one.
pub const DHT_SIGN_MS: u64 = 10_000;
/// After a sign at the earliest so long after the entry went out.
pub const DHT_SIGN_MIN_MS: u64 = 60_000;

/// The entry of one day as it went out.
#[derive(Clone)]
pub(crate) struct DhtPlaced {
    pub day: u32,
    pub target: [u8; 32],
    pub seq: u64,
    /// When that was (clock).
    pub at: u64,
    /// The servers that took it.
    pub takers: Vec<DhtNode>,
    /// Those of them that are contacts and have given no sign yet.
    watched: Vec<DhtNode>,
}

/// The waiting time when the entry was gone `losses` times in a row: twice as long from the second
/// time on. Once is normal, all servers may be replaced one after the other; but servers that throw
/// the entry away must not make the node publish all the time.
fn longer(wait_ms: u64, losses: u32) -> u64 {
    wait_ms << losses.saturating_sub(1).min(10)
}

/// Waiting time until the next look, `random` in [0, 1): 4 to 6 min.
pub fn dht_look_ms(losses: u32, random: f64) -> u64 {
    let wait = longer(DHT_LOOK_MS, losses).min(DHT_PUBLISH_MS);
    wait * 4 / 5 + (random * (wait * 2 / 5) as f64) as u64
}

/// The same after a sign: when at the earliest (clock).
pub(crate) fn dht_sign_at(p: &DhtPlaced, losses: u32, clock_ms: u64, random: f64) -> u64 {
    let soon = clock_ms + (random * DHT_SIGN_MS as f64) as u64;
    soon.max(p.at + longer(DHT_SIGN_MIN_MS, losses))
}

/// Is the server a contact under this address that has answered the last request?
fn well(t: &DhtTable, n: &DhtNode) -> bool {
    dht_contact_of(t, n).is_some_and(|c| c.fails == 0 && c.moved.is_none())
}

/// Notes who took the entry.
pub(crate) fn dht_placed(
    s: &DhtService,
    day: u32,
    target: [u8; 32],
    seq: u64,
    takers: Vec<DhtNode>,
) -> DhtPlaced {
    let at = clock(s);
    let st = lock(s);
    let watched = takers.iter().filter(|n| well(&st.table, n));
    DhtPlaced {
        watched: watched.cloned().collect(),
        day,
        target,
        seq,
        at,
        takers,
    }
}

/// The same without a server that is to be forgotten (13.4); `None` if no other has the entry.
pub(crate) fn dht_placed_without(p: &DhtPlaced, peer: &PeerId) -> Option<DhtPlaced> {
    let mut p = p.clone();
    p.takers.retain(|n| n.peer_id != *peer);
    p.watched.retain(|n| n.peer_id != *peer);
    (!p.takers.is_empty()).then_some(p)
}

/// A sign: one of the servers has not answered, has another address or is no contact any more. Each
/// counts once.
pub(crate) fn dht_sign(s: &DhtService, p: &mut DhtPlaced) -> bool {
    let before = p.watched.len();
    let st = lock(s);
    p.watched.retain(|n| well(&st.table, n));
    p.watched.len() < before
}

/// Asks one server for the entry.
async fn has(s: Arc<DhtService>, p: Arc<DhtPlaced>, n: DhtNode) -> bool {
    let valid = |r: &DhtReply| match r {
        DhtReply::Found(e) => {
            let (k_net, own) = (&s.options.k_net, &s.options.identity.peer_id);
            open_dht_entry(e, k_net, own, p.day, now(&s)).is_ok()
        }
        _ => true,
    };
    let query = DhtQuery::FindValue(p.target);
    let a = dht_ask_valid(&s, &address_of(&n), query, valid).await;
    a.is_ok_and(|a| matches!(a.reply, DhtReply::Found(e) if e.seq >= p.seq))
}

/// Asks one of the servers for the entry; if it has it no longer or does not answer, all others.
/// False: fewer than half still have it. No answer proves nothing, but publishing once too often
/// does no harm.
pub(crate) async fn dht_still_kept(s: &Arc<DhtService>, p: DhtPlaced, random: f64) -> bool {
    let p = Arc::new(p);
    let count = p.takers.len();
    let first = ((random * count as f64) as usize).min(count - 1);
    if has(s.clone(), p.clone(), p.takers[first].clone()).await {
        return true;
    }
    let mut asks = JoinSet::new();
    for (_, n) in p.takers.iter().enumerate().filter(|(i, _)| *i != first) {
        asks.spawn(has(s.clone(), p.clone(), n.clone()));
    }
    let mut kept = 0;
    while let Some(ok) = asks.join_next().await {
        kept += usize::from(ok.unwrap_or(false));
    }
    kept * 2 >= count
}
