//! Searches in the Mainline DHT (SPEC 2.5, PLANUNG DH22–DH24): the order is that of the own DHT
//! (`dht_search`) with one path, other limits and IDs of 20 bytes. Same behaviour as
//! `js/src/mainline-lookup.ts` and `go/mainline_lookup.go`.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::dht_lookup::DHT_SLOW;
use crate::dht_schedule::dht_search_days;
use crate::dht_search::{
    create_dht_search, dht_search_answered, dht_search_done, dht_search_failed, dht_search_found,
    dht_search_next, dht_search_slow,
};
use crate::dht_table::{DHT_BUCKET_SIZE, DHT_PER_SUBNET, DhtNode, dht_nearest, dht_usable};
use crate::identity::PeerId;
use crate::mainline_entry::{mainline_key, mainline_target, open_mainline_entry};
use crate::mainline_message::{MainlineEntry, MainlineId, MainlineQuery};
use crate::mainline_service::{
    MainlineService, address_of, clock, lock, mainline_ask_for, mainline_node, mainline_random_id,
    now,
};

/// Own searches at the same time; more wait.
pub const MAINLINE_SEARCHES: usize = 4;
/// Deadline of one search, without the time it waited.
pub const MAINLINE_SEARCH_TIME: Duration = Duration::from_secs(15);
/// Requests of one search at most.
pub const MAINLINE_SEARCH_REQUESTS: usize = 200;

/// Gets every entry a search finds and says whether it is valid.
pub type MainlineTake = Arc<dyn Fn(&MainlineEntry) -> bool + Send + Sync>;
/// Gets the addresses of an entry at once that is later than those before.
pub type MainlineFound = Arc<dyn Fn(&[Vec<u8>]) + Send + Sync>;

/// A node at the end of a search, with its token for `put`.
pub(crate) type MainlineFoundNode = (DhtNode, Option<Vec<u8>>);

/// One search for the up to 8 nearest nodes to `target`, nearest first; it also returns the ID they
/// have seen. With `take` it asks for the entry of the target; an invalid one counts as no answer.
/// The search goes on to its end, because another node may have a later entry; dropping the future
/// ends it early.
pub(crate) async fn mainline_find(
    s: &Arc<MainlineService>,
    target: &MainlineId,
    take: Option<MainlineTake>,
) -> (Vec<MainlineFoundNode>, MainlineId) {
    let id = mainline_random_id();
    let Ok(_place) = s.searches.acquire().await else {
        return (Vec::new(), id); // closed
    };
    let end = Instant::now() + MAINLINE_SEARCH_TIME;
    let mut q = {
        let at = clock(s);
        let mut st = lock(s);
        st.searched = Some(at);
        let start = dht_nearest(&st.table, target, DHT_BUCKET_SIZE);
        create_dht_search(target, &st.table.self_id, start, 1, DHT_PER_SUBNET)
    };
    q.max_requests = MAINLINE_SEARCH_REQUESTS;
    let query = match take {
        Some(_) => MainlineQuery::Get(*target),
        None => MainlineQuery::FindNode(*target),
    };
    // requests that wait for their turn end with the search; those on their way go on, for the table
    let wanted = Arc::new(());
    let (tx, mut results) = mpsc::unbounded_channel();
    let mut tokens: HashMap<Vec<u8>, Vec<u8>> = HashMap::new();
    let (mut answers, mut failures) = (0, 0);
    let mut slow = VecDeque::new(); // when the nodes asked count as slow
    while !dht_search_done(&q) {
        for n in dht_search_next(&mut q) {
            let (s, tx, query) = (s.clone(), tx.clone(), query.clone());
            let wanted = Arc::downgrade(&wanted);
            slow.push_back((Instant::now() + DHT_SLOW, n.clone()));
            tokio::spawn(async move {
                let a = match address_of(&n) {
                    Some(to) => mainline_ask_for(&s, &to, &id, &query, &wanted).await,
                    None => None,
                };
                let _ = tx.send((n, a));
            });
        }
        let wake = slow.front().map_or(end, |(at, _)| end.min(*at));
        let (n, a) = match tokio::time::timeout_at(wake, results.recv()).await {
            Ok(Some(x)) => x,
            Err(_) if wake < end => {
                if let Some((_, n)) = slow.pop_front() {
                    dht_search_slow(&mut q, &n);
                }
                continue;
            }
            _ => break,
        };
        if lock(s).closed {
            break;
        }
        match &a {
            Some(_) => answers += 1,
            None => failures += 1,
        }
        let valid = |e: &Option<MainlineEntry>| match (e, &take) {
            (Some(e), Some(take)) => take(e),
            _ => true,
        };
        let Some(a) = a.filter(|a| valid(&a.entry)) else {
            dht_search_failed(&mut q, &n);
            continue;
        };
        if let Some(token) = a.token {
            tokens.insert(n.id.clone(), token);
        }
        let named = {
            let st = lock(s);
            let named = (a.nodes.iter())
                .map(|c| dht_usable(&st.table, &mainline_node(&c.id, c.ip, c.port)));
            named.flatten().collect()
        };
        dht_search_answered(&mut q, &n, named);
    }
    {
        let mut st = lock(s);
        if answers > 0 {
            st.silent = false;
        } else if failures > 0 {
            st.silent = true;
        }
    }
    let found = dht_search_found(&q).into_iter();
    let found = found.map(|n| (tokens.remove(&n.id), n));
    (found.map(|(token, n)| (n, token)).collect(), id)
}

/// What a lookup has found so far; after its end nothing counts any more.
#[derive(Default)]
struct Best {
    addrs: Option<(Vec<Vec<u8>>, u64)>,
    over: bool,
}

/// Ends a lookup, also when its future is dropped.
struct Over(Arc<Mutex<Best>>);

impl Drop for Over {
    fn drop(&mut self) {
        self.0.lock().unwrap().over = true;
    }
}

/// Looks for the addresses of a peer in the Mainline DHT, only with its peer ID: under the key of
/// today, in the first hour of a day (UTC) at the same time under that of yesterday. Returns those
/// of the entry with the highest `seq`, or `None`. `found` gets them at once from each entry that
/// is later than those before. The caller filters them like foreign ones (SPEC 2).
pub async fn mainline_lookup(
    s: &Arc<MainlineService>,
    k_net: &[u8],
    peer: &PeerId,
    found: Option<MainlineFound>,
) -> Option<Vec<Vec<u8>>> {
    let best: Arc<Mutex<Best>> = Arc::default();
    let _over = Over(best.clone());
    let mut searches = JoinSet::new();
    for day in dht_search_days(now(s)) {
        let m_key = mainline_key(k_net, peer, day).ok()?;
        let (of, k_net, peer) = (s.clone(), k_net.to_vec(), peer.clone());
        let (best, found) = (best.clone(), found.clone());
        let take: MainlineTake = Arc::new(move |e| {
            let Ok(addrs) = open_mainline_entry(e, &m_key, &peer, &k_net, now(&of)) else {
                return false;
            };
            let mut b = best.lock().unwrap();
            if !b.over && b.addrs.as_ref().is_none_or(|(_, seq)| e.seq > *seq) {
                if let Some(found) = &found {
                    found(&addrs);
                }
                b.addrs = Some((addrs, e.seq));
            }
            true
        });
        let s = s.clone();
        searches.spawn(async move {
            mainline_find(&s, &mainline_target(&m_key), Some(take)).await;
        });
    }
    while searches.join_next().await.is_some() {}
    let mut b = best.lock().unwrap();
    b.over = true;
    b.addrs.take().map(|(addrs, _)| addrs)
}
