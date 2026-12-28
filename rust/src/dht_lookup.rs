//! Searches of a node in the DHT (SPEC 2.4, PLANUNG DH7, DH15, DH16): asks one server after the
//! other for nearer ones, in the order of `dht_search`, and opens the entry of a peer. Same
//! behaviour as `js/src/dht-lookup.ts` and `go/dht_lookup.go`.

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::dht_entry::{DhtEntry, dht_blind_key, dht_target, open_dht_entry};
use crate::dht_message::{DhtQuery, DhtReply};
use crate::dht_schedule::dht_search_days;
use crate::dht_search::{
    create_dht_search, dht_search_answered, dht_search_done, dht_search_failed, dht_search_found,
    dht_search_next, dht_search_slow,
};
use crate::dht_service::{
    DhtAskError, DhtService, address_of, clock, dht_ask_valid, dht_reach, is_server, kept, lock,
    node_of, now,
};
use crate::dht_table::{DHT_BUCKET_SIZE, DhtNode, dht_common_bits, dht_nearest, dht_usable};
use crate::dht_verify::{dht_prune, dht_verified_now};
use crate::identity::PeerId;

/// Own searches at the same time; more wait.
pub const DHT_SEARCHES: usize = 8;
/// Deadline of one search, without the time it waited.
pub const DHT_SEARCH_TIME: Duration = Duration::from_secs(10);

/// A server that has not answered after this long gives its place in the search to the next one.
pub const DHT_SLOW: Duration = Duration::from_millis(500);

/// Gets every entry a search finds.
pub type DhtTake = Arc<dyn Fn(&DhtEntry) + Send + Sync>;
/// Gets a record at once that is later than those before.
pub type DhtFound = Arc<dyn Fn(&[u8]) + Send + Sync>;

/// One search: the nearest servers to `target` that have answered, up to 8 per path, nearest
/// first. With `take` it asks for the entry of the target. Whether it can be opened is not the
/// server's affair, which sees only the signature. The search goes on to its end, because a nearer
/// server may have a later entry; dropping the future ends it early.
pub async fn dht_find(
    s: &Arc<DhtService>,
    target: &[u8; 32],
    take: Option<DhtTake>,
) -> Vec<DhtNode> {
    let Ok(_place) = s.searches.acquire().await else {
        return Vec::new(); // closed
    };
    let end = Instant::now() + DHT_SEARCH_TIME;
    dht_prune(s);
    let mut q = {
        let at = clock(s);
        let mut st = lock(s);
        let bucket = dht_common_bits(&st.table.self_id, target);
        st.searched.insert(bucket, at);
        let start = dht_nearest(&st.table, target, DHT_BUCKET_SIZE);
        let (paths, per_subnet) = (s.options.paths, s.options.per_subnet);
        create_dht_search(target, &st.table.self_id, start, paths, per_subnet)
    };
    // the answers come here; a request goes on after the end of the search, for the table
    let (tx, mut results) = mpsc::unbounded_channel();
    let mut slow = VecDeque::new(); // when the servers asked count as slow
    while !dht_search_done(&q) {
        for n in dht_search_next(&mut q) {
            let (s, tx, take) = (s.clone(), tx.clone(), take.clone());
            let query = match take {
                Some(_) => DhtQuery::FindValue(*target),
                None => DhtQuery::FindNode(*target),
            };
            slow.push_back((Instant::now() + DHT_SLOW, n.clone()));
            tokio::spawn(async move {
                // with `verify` only the answers of verified servers count
                let valid = |_: &DhtReply| dht_verified_now(&s, &n.peer_id);
                let to = address_of(&n);
                let known = dht_verified_now(&s, &n.peer_id) || dht_reach(&s, &to).await.is_some();
                let r = match known {
                    true => dht_ask_valid(&s, &to, query, valid).await,
                    false => Err(DhtAskError::Answer),
                };
                let _ = tx.send((n, r));
            });
        }
        let wake = slow.front().map_or(end, |(at, _)| end.min(*at));
        let (n, r) = match tokio::time::timeout_at(wake, results.recv()).await {
            Ok(Some(x)) => x,
            Err(_) if wake < end => {
                if let Some((_, n)) = slow.pop_front() {
                    dht_search_slow(&mut q, &n);
                }
                continue;
            }
            _ => break,
        };
        if let (Ok(a), Some(take)) = (&r, &take)
            && let DhtReply::Found(e) = &a.reply
        {
            take(e);
        }
        match r.map(|a| a.reply) {
            Err(_) if lock(s).closed => break,
            Err(_) => dht_search_failed(&mut q, &n),
            Ok(DhtReply::Nodes(list) | DhtReply::NotFound(list)) => {
                let st = lock(s);
                let named = list.iter().map(|c| {
                    let n = node_of(s, &c.peer_id, SocketAddr::new(c.ip, c.port), None);
                    dht_usable(&st.table, &n)
                });
                let named = named.flatten().collect();
                drop(st);
                dht_search_answered(&mut q, &n, named);
            }
            Ok(_) => dht_search_answered(&mut q, &n, Vec::new()),
        }
    }
    dht_search_found(&q)
}

/// What a lookup has found so far; after its end nothing counts any more.
#[derive(Default)]
struct Best {
    record: Option<(Vec<u8>, u64)>,
    over: bool,
}

/// Ends a lookup, also when its future is dropped.
struct Over(Arc<Mutex<Best>>);

impl Drop for Over {
    fn drop(&mut self) {
        self.0.lock().unwrap().over = true;
    }
}

/// Looks for the address record of a peer in the DHT, only with its peer ID: under the key of
/// today, in the first hour of a day (UTC) at the same time under that of yesterday. Returns the
/// checked record with the highest `seq`, or `None`. `found` gets each record at once that is
/// later than those before; whoever needs just one drops the future. The caller filters the
/// addresses like foreign ones (SPEC 2).
pub async fn dht_lookup(
    s: &Arc<DhtService>,
    peer: &PeerId,
    found: Option<DhtFound>,
) -> Option<Vec<u8>> {
    let best: Arc<Mutex<Best>> = Arc::default();
    let _over = Over(best.clone());
    let mut searches = JoinSet::new();
    for day in dht_search_days(now(s)) {
        let target = dht_target(&dht_blind_key(&s.options.k_net, peer, day).ok()?);
        let (of, peer, best, found) = (s.clone(), peer.clone(), best.clone(), found.clone());
        let take: DhtTake = Arc::new(move |e| {
            let Ok(record) = open_dht_entry(e, &of.options.k_net, &peer, day, now(&of)) else {
                return;
            };
            let mut b = best.lock().unwrap();
            if !b.over && b.record.as_ref().is_none_or(|(_, seq)| e.seq > *seq) {
                if let Some(found) = &found {
                    found(&record);
                }
                b.record = Some((record, e.seq));
            }
        });
        let s = s.clone();
        searches.spawn(async move {
            // a server does not ask itself
            if let Some(e) = is_server(&s).then(|| kept(&s, &target)).flatten() {
                take(&e);
            }
            dht_find(&s, &target, Some(take)).await;
        });
    }
    while searches.join_next().await.is_some() {}
    let mut b = best.lock().unwrap();
    b.over = true;
    b.record.take().map(|(record, _)| record)
}

// The rest is in rust/tests/dht_run.rs.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::dht_message::DhtContact;
    use crate::dht_service::{
        DhtServiceOptions, close_dht, dht_hint, dht_service_options, dht_status, random, start_dht,
    };
    use crate::dht_table::dht_answered;
    use crate::identity::{Profile, create_identity};
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::atomic::{AtomicBool, Ordering};

    fn options(n: u8) -> DhtServiceOptions {
        DhtServiceOptions {
            ips: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
            timeout: Some(Duration::from_millis(300)),
            ..dht_service_options(
                create_identity(&[n; 32], Profile::Classic).unwrap(),
                b"k".to_vec(),
            )
        }
    }

    // Servers that do not exist do not use up the time of a search.
    #[tokio::test]
    async fn slow_servers() {
        let s = start_dht(DhtServiceOptions {
            timeout: Some(Duration::from_secs(2)),
            ..options(1)
        })
        .unwrap();
        let mut others = Vec::new();
        let mut contact = |n: u8, server: bool, id: Option<Vec<u8>>| {
            let o = DhtServiceOptions {
                server: Arc::new(move || server),
                ..options(n)
            };
            let b = start_dht(o).unwrap();
            let addr = SocketAddr::new(Ipv4Addr::LOCALHOST.into(), b.port);
            let mut node = node_of(&s, &b.options.identity.peer_id, addr, None);
            node.id = id.unwrap_or(node.id);
            dht_answered(&mut lock(&s).table, &node, now(&s));
            others.push(b);
        };
        let target: [u8; 32] = random();
        for i in 0..6 {
            contact(10 + i, true, None);
        }
        // 8 contacts that do not answer, nearer than all others
        for i in 0..8 {
            let mut id = target;
            id[31] ^= i + 1;
            contact(30 + i, false, Some(id.to_vec()));
        }
        let began = Instant::now();
        let found = dht_find(&s, &target, None).await;
        assert_eq!(found.len(), 6, "all servers that exist");
        // 3 s without load; before, each three of the eight took 2 s, so 6 s (PLANUNG CI30)
        assert!(began.elapsed() < Duration::from_millis(5500));
        others.iter().chain([&s]).for_each(|s| close_dht(s));
    }

    #[tokio::test]
    async fn eight_searches_at_once() {
        let on = Arc::new(AtomicBool::new(true));
        let server = on.clone();
        // long enough that a slow computer sees the ninth wait
        let timeout = Duration::from_millis(1500);
        let s = start_dht(DhtServiceOptions {
            timeout: Some(timeout),
            ..options(1)
        })
        .unwrap();
        let b = start_dht(DhtServiceOptions {
            server: Arc::new(move || server.load(Ordering::SeqCst)),
            ..options(2)
        })
        .unwrap();
        let contact = DhtContact {
            peer_id: b.options.identity.peer_id.clone(),
            ip: Ipv4Addr::LOCALHOST.into(),
            port: b.port,
        };
        dht_hint(&s, &contact);
        while dht_status(&s).contacts == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        on.store(false, Ordering::SeqCst); // it does not answer any more
        let t0 = Instant::now();
        let mut all = JoinSet::new();
        for _ in 0..DHT_SEARCHES + 2 {
            let s = s.clone();
            all.spawn(async move { dht_find(&s, &random(), None).await.len() });
        }
        while s.searches.available_permits() > 0 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let target = random();
        let waiting = tokio::time::timeout(Duration::from_millis(20), dht_find(&s, &target, None));
        assert!(waiting.await.is_err(), "the ninth waits");
        assert!(t0.elapsed() < timeout);
        assert_eq!(all.join_all().await, [0; DHT_SEARCHES + 2]);
        assert!(t0.elapsed() >= timeout - Duration::from_millis(20));
        assert_eq!(s.searches.available_permits(), DHT_SEARCHES);
        close_dht(&s);
        assert!(dht_find(&s, &random(), None).await.is_empty());
        close_dht(&b);
    }
}
