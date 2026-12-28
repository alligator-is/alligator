//! `"verify": true` of the own DHT (SPEC 2.3, PLANUNG DH14): the node takes only contacts that have
//! shown with `node.dht.join`, over a direct connection, that they hold a token with this right.
//! Here: who is verified and until when, and the running checks. In what order they run is in
//! `dht_check`, the call itself in `dht_join`. Same behaviour as `js/src/dht-verify.ts` and
//! `go/dht_verify.go`.
//!
//! - Verified is a peer ID, not an address: whoever names itself at an address has signed there.
//! - A contact is checked after its answer to `ping`, which gives its TCP port: so a connection
//!   goes only to an IP that has answered the node itself.
//! - It ends with the token, after `DHT_VERIFIED_MS` at the latest, and at once with a revocation.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::task::JoinSet;

use crate::dht_check::{
    DhtChecks, create_dht_checks, dht_check_done, dht_check_forget, dht_check_next,
    dht_check_paused, dht_check_sweep, dht_check_want, dht_renew_due,
};
use crate::dht_entry::dht_node_id;
use crate::dht_service::{DhtService, State, clock, dht_ping, lock, node_of, now};
use crate::dht_table::{DhtNode, dht_answered, dht_remove, dht_usable};
use crate::identity::PeerId;
use crate::limits::ip_key;

/// A contact is verified at most this long, then it is checked again.
pub const DHT_VERIFIED_MS: u64 = 86_400_000;
/// Deadline of one check: connection, handshake and `node.dht.join`.
pub const DHT_CHECK_TIME: Duration = Duration::from_secs(10);
/// The other side has answered without calling back: its own call may still be on its way.
pub const DHT_CHECK_GRACE: Duration = Duration::from_secs(1);

/// The right of a peer.
#[derive(Clone)]
pub struct DhtGrant {
    /// Until when (Unix time in ms).
    pub until: u64,
    /// Whether it still holds after a change of the rules.
    pub holds: Arc<dyn Fn() -> bool + Send + Sync>,
}

pub type DhtJoinFuture = Pin<Box<dyn Future<Output = Result<bool, String>> + Send>>;

/// How a service with `"verify"` checks a contact.
#[derive(Clone)]
pub struct DhtVerifyOptions {
    /// Calls `node.dht.join` at a contact, IP and TCP port from its answer. The other side calls
    /// back on the same connection, and `dht_grant` hears of it. True if the connection was replaced
    /// by another one meanwhile (5.2), so that another try makes sense; an error if there was no
    /// answer. Dropping the future ends the check.
    pub join: Arc<dyn Fn(DhtNode) -> DhtJoinFuture + Send + Sync>,
    /// Counts the changes of the rules (`authorizer_version`).
    pub version: Arc<dyn Fn() -> u64 + Send + Sync>,
}

/// A verified peer; `at`: since when (clock); `n` tells two grants apart.
struct Verified {
    grant: DhtGrant,
    at: u64,
    n: u64,
}

type Key = (PeerId, SocketAddr);
/// How a check ended; `None`: not over yet.
type Verdict = Option<bool>;

/// A wanted check and those who wait for it.
struct Check {
    node: DhtNode,
    done: watch::Sender<Verdict>,
}

/// Part of the state of the service.
pub(crate) struct DhtVerify {
    peers: HashMap<PeerId, Verified>,
    /// Changes of the rules when all of them were looked at last.
    version: u64,
    grants: u64,
    checks: DhtChecks<Key, Vec<u8>>,
    open: HashMap<Key, Check>,
    /// Peers that no longer have the right; `dht.cache` drops them too.
    pub(crate) ended: HashSet<PeerId>,
    /// The running checks; they end with it.
    tasks: JoinSet<()>,
}

pub(crate) fn create_dht_verify(o: &DhtVerifyOptions) -> DhtVerify {
    DhtVerify {
        peers: HashMap::new(),
        version: (o.version)(),
        grants: 0,
        checks: create_dht_checks(),
        open: HashMap::new(),
        ended: HashSet::new(),
        tasks: JoinSet::new(),
    }
}

fn check_key(n: &DhtNode) -> Key {
    (n.peer_id.clone(), SocketAddr::new(n.ip, n.port))
}

/// Takes out everyone whose time is over or whose right has ended.
pub(crate) fn dht_prune(s: &Arc<DhtService>) {
    let Some(o) = &s.options.verify else { return };
    let (version, now_ms, clock_ms) = ((o.version)(), now(s), clock(s));
    let mut next = Vec::new();
    {
        let mut guard = lock(s);
        let st = &mut *guard;
        let Some(v) = &mut st.verify else { return };
        let changed = version != v.version;
        v.version = version;
        let ended = |p: &Verified| now_ms >= p.grant.until || (changed && !(p.grant.holds)());
        let old = |p: &Verified| clock_ms.saturating_sub(p.at) >= DHT_VERIFIED_MS;
        let all = v.peers.iter().map(|(peer, p)| (peer, ended(p), old(p)));
        let over = all.filter(|(_, ended, old)| *ended || *old);
        let over: Vec<_> = over.map(|(peer, ended, _)| (peer.clone(), ended)).collect();
        for (peer, ended) in over {
            v.peers.remove(&peer);
            next.push(dht_remove(
                &mut st.table,
                &dht_node_id(&s.options.k_net, &peer),
            ));
            if ended {
                v.ended.insert(peer); // after a day it may still be in dht.cache: it is asked again
            }
        }
    }
    for n in next {
        dht_ping(s, n);
    }
}

/// May this peer be a contact now? Without `"verify"` everyone. `dht_prune` comes before.
pub(crate) fn dht_verified(st: &State, peer: &PeerId) -> bool {
    (st.verify.as_ref()).is_none_or(|v| v.peers.contains_key(peer))
}

/// `dht_verified` for a caller that does not hold the lock.
pub(crate) fn dht_verified_now(s: &Arc<DhtService>, peer: &PeerId) -> bool {
    dht_prune(s);
    dht_verified(&lock(s), peer)
}

/// Verified contacts in the table; `None` without `"verify"`. `dht_prune` comes before.
pub(crate) fn dht_verified_count(st: &State) -> Option<usize> {
    let v = st.verify.as_ref()?;
    let all = st.table.buckets.iter().flat_map(|b| &b.contacts);
    Some(
        all.filter(|c| v.peers.contains_key(&c.node.peer_id))
            .count(),
    )
}

/// The peer has called `node.dht.join` here and may do so. Inside a tokio runtime.
pub fn dht_grant(s: &Arc<DhtService>, peer: &PeerId, grant: DhtGrant) {
    let (now_ms, clock_ms, server) = (now(s), clock(s), (s.options.server)());
    let mut next = Vec::new();
    {
        let mut guard = lock(s);
        let st = &mut *guard;
        let Some(v) = st.verify.as_mut().filter(|_| !st.closed) else {
            return;
        };
        // a revocation since the check of the right may have been looked at already, without this
        // peer
        if !(grant.holds)() {
            return;
        }
        v.grants += 1;
        let verified = Verified {
            grant,
            at: clock_ms,
            n: v.grants,
        };
        v.peers.insert(peer.clone(), verified);
        v.ended.remove(peer);
        // whoever waits for this peer has the answer; a check that has not begun is not needed any
        // more
        let keys: Vec<Key> = (v.open.keys()).filter(|k| k.0 == *peer).cloned().collect();
        for key in keys {
            let c = &v.open[&key];
            c.done.send_replace(Some(true));
            next.push(dht_answered(&mut st.table, &c.node, now_ms));
            if server {
                next.push(Some(c.node.clone())); // so that it hears of this server
            }
            if !v.checks.running.iter().any(|e| e.key == key) {
                v.open.remove(&key);
            }
            dht_check_forget(&mut v.checks, &key);
        }
        // where a check has failed before, it is asked again now
        let failed = v.checks.failed.keys().filter(|k| k.0 == *peer);
        for key in failed.cloned().collect::<Vec<_>>() {
            dht_check_forget(&mut v.checks, &key);
            next.push(Some(node_of(s, peer, key.1, None)));
        }
    }
    for n in next {
        dht_ping(s, n);
    }
}

/// Forgets that a peer is verified, with its tokens, and its failed checks (13.4).
/// True if there was any of it.
pub(crate) fn dht_verify_forget(st: &mut State, peer: &PeerId) -> bool {
    let Some(v) = &mut st.verify else {
        return false;
    };
    let before = v.checks.failed.len();
    v.checks.failed.retain(|key, _| key.0 != *peer);
    v.peers.remove(peer).is_some() || v.checks.failed.len() < before
}

/// What is kept of the checks of a peer (13.4).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DhtVerifyKnown {
    /// Until when it is verified (Unix time in ms); `None`: it is not.
    pub until: Option<u64>,
    /// Where a check has failed.
    pub failed: Vec<SocketAddr>,
}

/// `None` if there is nothing about this peer.
pub fn dht_verify_known(s: &Arc<DhtService>, peer: &PeerId) -> Option<DhtVerifyKnown> {
    dht_prune(s);
    let (now_ms, clock_ms) = (now(s), clock(s));
    let st = lock(s);
    let v = st.verify.as_ref()?;
    let until = v.peers.get(peer).map(|p| {
        let day = now_ms + DHT_VERIFIED_MS.saturating_sub(clock_ms.saturating_sub(p.at));
        p.grant.until.min(day)
    });
    let failed = v.checks.failed.keys().filter(|key| key.0 == *peer);
    let failed: Vec<_> = failed.map(|key| key.1).collect();
    (until.is_some() || !failed.is_empty()).then_some(DhtVerifyKnown { until, failed })
}

/// Does this contact pause after a failed check? Then it gets no `ping` either.
pub(crate) fn dht_paused(st: &State, node: &DhtNode, clock_ms: u64) -> bool {
    st.verify.as_ref().is_some_and(|v| {
        !v.peers.contains_key(&node.peer_id)
            && dht_check_paused(&v.checks, &check_key(node), clock_ms)
    })
}

/// What `want_check` says: known at once, or to be waited for.
enum Wanted {
    Known(bool),
    Open(watch::Receiver<Verdict>),
}

/// Asks for the check of a contact that has answered `ping`; not needed if it is verified already
/// (but `renew` checks it again). `urgent`: a search or the start waits for the result.
fn want_check(s: &Arc<DhtService>, contact: &DhtNode, urgent: bool, renew: bool) -> Wanted {
    dht_prune(s);
    let clock_ms = clock(s);
    let done = {
        let mut guard = lock(s);
        let st = &mut *guard;
        if dht_verified(st, &contact.peer_id) && !renew {
            return Wanted::Known(true);
        }
        let node = dht_usable(&st.table, contact).filter(|n| n.tcp_port.is_some());
        let (Some(node), Some(v), false) = (node, &mut st.verify, st.closed) else {
            return Wanted::Known(false);
        };
        let key = check_key(&node);
        let source = ip_key(node.ip);
        let (wanted, dropped) =
            dht_check_want(&mut v.checks, key.clone(), source, urgent, clock_ms);
        if let Some(key) = dropped {
            v.open.remove(&key); // those who wait hear of it
        }
        if !wanted {
            return Wanted::Known(false);
        }
        let new = || Check {
            node,
            done: watch::Sender::new(None),
        };
        v.open.entry(key).or_insert_with(new).done.subscribe()
    };
    run_checks(s);
    Wanted::Open(done)
}

/// Checks a contact without waiting for the result.
pub(crate) fn dht_start_check(s: &Arc<DhtService>, contact: &DhtNode) {
    want_check(s, contact, false, false);
}

/// Checks a contact that has answered `ping`. True: it is verified, at once if it was before.
pub(crate) async fn dht_check(s: &Arc<DhtService>, contact: &DhtNode) -> bool {
    match want_check(s, contact, true, false) {
        Wanted::Known(ok) => ok,
        Wanted::Open(mut done) => {
            let ok = done.wait_for(Option::is_some).await;
            ok.is_ok_and(|ok| *ok == Some(true))
        }
    }
}

/// Starts the checks whose turn it is.
fn run_checks(s: &Arc<DhtService>) {
    let clock_ms = clock(s);
    let mut guard = lock(s);
    let st = &mut *guard;
    let Some(v) = st.verify.as_mut().filter(|_| !st.closed) else {
        return;
    };
    while v.tasks.try_join_next().is_some() {}
    for key in dht_check_next(&mut v.checks, clock_ms) {
        let c = &v.open[&key];
        let (node, done) = (c.node.clone(), c.done.subscribe());
        let before = v.peers.get(&key.0).map(|p| p.n);
        v.tasks.spawn(run_check(s.clone(), key, node, before, done));
    }
}

async fn run_check(
    s: Arc<DhtService>,
    key: Key,
    node: DhtNode,
    before: Option<u64>,
    mut done: watch::Receiver<Verdict>,
) {
    let Some(o) = &s.options.verify else { return };
    let granted = || {
        let st = lock(&s);
        let n = (st.verify.as_ref()).and_then(|v| v.peers.get(&key.0).map(|p| p.n));
        n.is_some() && n != before
    };
    let calls = async {
        let again = (o.join)(node.clone()).await?;
        if again && !granted() {
            return (o.join)(node.clone()).await;
        }
        Ok::<bool, String>(again)
    };
    let answered = match tokio::time::timeout(DHT_CHECK_TIME, calls).await {
        Ok(Ok(again)) => {
            if !granted() {
                // `dht_grant` says so
                let _ = tokio::time::timeout(DHT_CHECK_GRACE, done.wait_for(Option::is_some)).await;
            }
            !again
        }
        // not reached, or this node has no right there: perhaps later
        _ => false,
    };
    let (ok, clock_ms) = (granted(), clock(&s));
    {
        let mut guard = lock(&s);
        let Some(v) = &mut guard.verify else { return };
        // it has answered but not shown the right: not even a start contact any more
        if answered && !ok && !v.peers.contains_key(&key.0) {
            v.ended.insert(key.0.clone());
        }
        dht_check_done(&mut v.checks, &key, ok, clock_ms);
        if let Some(c) = v.open.remove(&key) {
            c.done.send_replace(Some(ok));
        }
    }
    run_checks(&s);
}

/// From the loop: checks one contact again whose time is running out (one at a time), and forgets
/// sources whose failed checks count no more.
pub(crate) fn dht_renew(s: &Arc<DhtService>) {
    dht_prune(s);
    let (now_ms, clock_ms) = (now(s), clock(s));
    let due = {
        let mut guard = lock(s);
        let st = &mut *guard;
        let Some(v) = &mut st.verify else { return };
        dht_check_sweep(&mut v.checks, clock_ms);
        let due = |n: &&DhtNode| {
            let Some(p) = v.peers.get(&n.peer_id) else {
                return false;
            };
            // until its token ends or the day is over, whichever comes first
            let passed = clock_ms.saturating_sub(p.at);
            let length = (p.grant.until.saturating_sub(now_ms) + passed).min(DHT_VERIFIED_MS);
            n.tcp_port.is_some()
                && !dht_check_paused(&v.checks, &check_key(n), clock_ms)
                && dht_renew_due(0, length, passed)
        };
        let mut all = st.table.buckets.iter().flat_map(|b| &b.contacts);
        all.find_map(|c| Some(&c.node).filter(due)).cloned()
    };
    if let Some(node) = due {
        want_check(s, &node, true, true);
    }
}

// The rest is in rust/tests/dht_verify.rs.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::dht_service::{
        DhtServiceOptions, close_dht, dht_service_options, dht_status, start_dht,
    };
    use crate::identity::{Profile, create_identity};
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    fn options(n: u8) -> DhtServiceOptions {
        DhtServiceOptions {
            ips: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
            tcp_port: Some(4100),
            ..dht_service_options(
                create_identity(&[n; 32], Profile::Classic).unwrap(),
                b"k".to_vec(),
            )
        }
    }

    /// The source of a failed check is forgotten an hour later, the contact is not (13.3).
    #[tokio::test]
    async fn the_source_of_a_failed_check_is_forgotten() {
        let ms = Arc::new(AtomicU64::new(0));
        let at = ms.clone();
        let a = start_dht(DhtServiceOptions {
            clock: Some(Arc::new(move || at.load(Ordering::SeqCst))),
            verify: Some(DhtVerifyOptions {
                join: Arc::new(|_| Box::pin(async { Ok(false) })),
                version: Arc::new(|| 0),
            }),
            ..options(3)
        })
        .unwrap();
        let peer = options(4).identity.peer_id.clone();
        let at = SocketAddr::new(Ipv4Addr::LOCALHOST.into(), 9);
        let node = node_of(&a, &peer, at, Some(4100));
        assert!(!dht_check(&a, &node).await, "no token");
        let kept = || {
            let st = lock(&a);
            let c = &st.verify.as_ref().unwrap().checks;
            (c.sources.len(), c.failed.len())
        };
        ms.store(crate::dht_check::DHT_CHECK_SOURCE_MS - 1, Ordering::SeqCst);
        dht_renew(&a);
        assert_eq!(kept(), (1, 1), "it still counts");
        ms.fetch_add(1, Ordering::SeqCst);
        dht_renew(&a);
        assert_eq!(kept(), (0, 1), "the next pause of the contact doubles");
        close_dht(&a);
    }

    /// The right of a peer ends after it was checked and before the peer is taken in (PLANUNG CI31).
    #[tokio::test]
    async fn a_grant_that_ended() {
        let a = start_dht(DhtServiceOptions {
            verify: Some(DhtVerifyOptions {
                join: Arc::new(|_| Box::pin(async { Ok(false) })),
                version: Arc::new(|| 0),
            }),
            ..options(1)
        })
        .unwrap();
        let peer = create_identity(&[2; 32], Profile::Classic).unwrap().peer_id;
        let grant = |holds: bool| DhtGrant {
            until: u64::MAX,
            holds: Arc::new(move || holds),
        };
        dht_grant(&a, &peer, grant(false));
        assert!(!dht_verified_now(&a, &peer), "not taken in");
        dht_grant(&a, &peer, grant(true));
        assert!(dht_verified_now(&a, &peer), "taken in");
        close_dht(&a);
    }

    /// A contact is checked again before its day is over, and only once.
    #[tokio::test]
    async fn renewed_before_the_time_is_over() {
        let (ms, calls) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicUsize::new(0)));
        let (at, count) = (ms.clone(), calls.clone());
        let a = start_dht(DhtServiceOptions {
            clock: Some(Arc::new(move || at.load(Ordering::SeqCst))),
            verify: Some(DhtVerifyOptions {
                join: Arc::new(move |_| {
                    count.fetch_add(1, Ordering::SeqCst);
                    Box::pin(async { Ok(false) })
                }),
                version: Arc::new(|| 0),
            }),
            ..options(1)
        })
        .unwrap();
        let b = start_dht(options(2)).unwrap();
        let peer = b.options.identity.peer_id.clone();
        let at = SocketAddr::new(Ipv4Addr::LOCALHOST.into(), b.port);
        let node = node_of(&a, &peer, at, Some(4100));
        let grant = DhtGrant {
            until: u64::MAX,
            holds: Arc::new(|| true),
        };
        dht_grant(&a, &peer, grant.clone());
        dht_ping(&a, Some(node.clone()));
        while dht_status(&a).verified != Some(1) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        ms.store(
            DHT_VERIFIED_MS - crate::dht_check::DHT_RENEW_MS - 1,
            Ordering::SeqCst,
        );
        dht_renew(&a);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 0, "not yet");
        ms.fetch_add(1, Ordering::SeqCst);
        dht_renew(&a);
        while calls.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(dht_status(&a).verified, Some(1), "it stays meanwhile");
        dht_grant(&a, &peer, grant);
        tokio::time::sleep(Duration::from_millis(50)).await;
        dht_renew(&a);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1, "only once");
        close_dht(&a);
        close_dht(&b);
    }
}
