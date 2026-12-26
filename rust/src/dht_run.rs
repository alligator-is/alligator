//! What a node does in the DHT by itself (SPEC 2.4, PLANUNG DH13, DH17, DH19): finds its first
//! contacts, publishes its entries and looks after them, asks quiet buckets, keeps `dht.cache`. One
//! loop does one thing after the other every `DHT_TICK`, or at once when it is woken. Same behaviour as
//! `js/src/dht-run.ts` and `go/dht_run.go`.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::task::{JoinHandle, JoinSet};

use crate::config_dht::{DhtBootstrap, dht_bootstrap_target};
use crate::dht_cache::{DhtCached, dht_cache_merge, load_dht_cache, save_dht_cache};
use crate::dht_entry::{create_dht_entry, dht_target};
use crate::dht_kept::{
    DhtPlaced, dht_look_ms, dht_placed, dht_placed_without, dht_sign, dht_sign_at, dht_still_kept,
};
use crate::dht_lookup::dht_find;
use crate::dht_message::{DhtQuery, DhtReply};
use crate::dht_schedule::{
    DhtSchedule, dht_day, dht_schedule_changed, dht_schedule_done, dht_schedule_due,
    dht_start_retry_ms,
};
use crate::dht_search::dht_bucket_target;
use crate::dht_service::{
    DhtAddress, DhtService, DhtStatus, address_of, clock, close_dht, contact_count, dht_ask,
    dht_forget, dht_ping_later, dht_reach, dht_status, is_server, keep, lock as lock_service, now,
    random,
};
use crate::dht_table::{DhtNode, DhtTableContact, dht_drop_contacts};
use crate::dht_verify::{dht_prune, dht_renew};
use crate::dial_limits::{Random, system_random};
use crate::identity::PeerId;
use crate::lookup::OWN_RECORD_TTL;
use crate::multiaddr::parse_multiaddr;

/// How often the loop looks whether something is due.
pub const DHT_TICK: Duration = Duration::from_secs(5);
/// A bucket without a search for this long gets a request.
pub const DHT_REFRESH_MS: u64 = 3_600_000;
/// How often `dht.cache` is written.
pub const DHT_CACHE_EVERY_MS: u64 = 600_000;
/// With twice as many contacts as last time an entry goes out again, at the earliest after this.
pub const DHT_GROWN_MS: u64 = 60_000;
/// Start contacts asked at the same time; as many answers are enough.
pub const DHT_START_CONTACTS: usize = 8;
/// With fewer contacts than `DHT_START_CONTACTS` a node looks for its own ID again, first after this.
pub const DHT_FEW_MS: u64 = 5_000;

/// Waiting time after this many further searches: 5, 10, 20 … s, at most as long as for a quiet
/// bucket.
pub fn dht_few_ms(searches: u32) -> u64 {
    (DHT_FEW_MS << searches.min(20)).min(DHT_REFRESH_MS)
}

/// No attempt to reach the network is over yet.
pub const DHT_STARTING: &str = "starting";
/// The node has contacts.
pub const DHT_READY: &str = "ready";
/// Nobody has answered.
pub const DHT_ALONE: &str = "alone";

/// What `start_dht_run` needs besides the service.
#[derive(Clone)]
pub struct DhtRunOptions {
    /// Addresses to publish, asked at every tick; empty: nothing goes out.
    pub addrs: Arc<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>,
    /// `"bootstrap"` from node.json, multiaddr text.
    pub bootstrap: Vec<String>,
    /// Path of `dht.cache`; without it the contacts are lost at the end.
    pub cache: Option<PathBuf>,
    /// Start contacts instead of those of `dht.cache`: the servers of the same network under
    /// another key (2.6).
    pub contacts: Option<Vec<DhtCached>>,
    /// Tests: another time than `DHT_TICK`.
    pub tick: Option<Duration>,
    /// Random numbers in [0, 1).
    pub random: Random,
}

/// Options without start contacts and without `dht.cache`.
pub fn dht_run_options(addrs: Arc<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>) -> DhtRunOptions {
    DhtRunOptions {
        addrs,
        bootstrap: Vec::new(),
        cache: None,
        contacts: None,
        tick: None,
        random: Arc::new(system_random),
    }
}

struct RunState {
    state: &'static str,
    schedule: DhtSchedule,
    /// Servers that took the last entry.
    published: usize,
    /// `seq` of the last own entry.
    seq: u64,
    /// The addresses in the last own entry.
    addrs: Vec<Vec<u8>>,
    /// Contacts in the table when a server last took an entry, 0 = none yet, and when that was.
    known: usize,
    sent: u64,
    /// Path of `dht.cache`; changes with the network key (`dht_run_cache`).
    cache: Option<PathBuf>,
    /// Contacts from there.
    cached: Vec<DhtCached>,
    /// Attempts in a row without a contact, and when the next one is due (clock).
    fails: u32,
    retry: u64,
    /// Searches for the own ID since the state is `ready`, because there are few contacts, and when
    /// the next one is due (clock).
    few: u32,
    more: u64,
    /// When the start contacts were last asked (clock).
    asked: Option<u64>,
    /// The own entries per day as they went out, when one of those servers is asked for today's next
    /// (clock), and how often in a row it was gone.
    placed: BTreeMap<u32, DhtPlaced>,
    look: u64,
    losses: u32,
    /// The role at the last tick.
    server: bool,
    /// When `dht.cache` was written last (clock).
    saved: u64,
}

/// The DHT of a running node; `close_dht_run` ends it.
pub struct DhtRun {
    pub service: Arc<DhtService>,
    pub options: DhtRunOptions,
    /// Never taken while the state of the service is locked.
    state: Mutex<RunState>,
    wake: Notify,
    task: Mutex<Option<JoinHandle<()>>>,
}

fn lock(r: &DhtRun) -> MutexGuard<'_, RunState> {
    r.state.lock().unwrap()
}

/// Starts the loop for a running service; inside a tokio runtime.
pub fn start_dht_run(service: Arc<DhtService>, options: DhtRunOptions) -> Arc<DhtRun> {
    let load = |f| load_dht_cache(f, now(&service)); // missing or broken: none
    let cached = match &options.contacts {
        Some(list) => list.clone(),
        None => options.cache.as_deref().map(load).unwrap_or_default(),
    };
    let at = clock(&service);
    let r = Arc::new(DhtRun {
        state: Mutex::new(RunState {
            state: DHT_STARTING,
            schedule: DhtSchedule::new(),
            published: 0,
            seq: 0,
            addrs: Vec::new(),
            known: 0,
            sent: 0,
            cache: options.cache.clone(),
            cached,
            fails: 0,
            retry: at,
            few: 0,
            more: 0,
            asked: None,
            placed: BTreeMap::new(),
            look: 0,
            losses: 0,
            server: false,
            saved: at,
        }),
        service,
        options,
        wake: Notify::new(),
        task: Mutex::new(None),
    });
    let of = r.clone();
    let task = tokio::spawn(async move {
        loop {
            while tick(&of).await {}
            let wait = of.options.tick.unwrap_or(DHT_TICK);
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = of.wake.notified() => {}
            }
        }
    });
    *r.task.lock().unwrap() = Some(task);
    r
}

/// Ends the loop, writes `dht.cache` and closes the service. Calling it more than once does
/// nothing.
pub fn close_dht_run(r: &DhtRun) {
    let Some(task) = r.task.lock().unwrap().take() else {
        return;
    };
    task.abort();
    save(r, &mut lock(r));
    close_dht(&r.service);
}

/// Looks now whether something is due, not only at the next tick.
pub fn dht_wake(r: &DhtRun) {
    r.wake.notify_one();
}

/// State for `admin.status` (DH19).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DhtRunStatus {
    pub service: DhtStatus,
    /// `DHT_STARTING`, `DHT_READY` or `DHT_ALONE`.
    pub state: &'static str,
    /// Servers that took the last entry.
    pub published: usize,
}

/// State for `admin.status` (DH19).
pub fn dht_run_status(r: &DhtRun) -> DhtRunStatus {
    let service = dht_status(&r.service);
    let st = lock(r);
    DhtRunStatus {
        service,
        state: st.state,
        published: st.published,
    }
}

/// Forgets the contact with this peer ID, in the table, in `dht.cache` and as server with the own
/// entry, and its checks (13.4). True if there was any of it.
pub fn dht_forget_peer(r: &DhtRun, peer: &PeerId) -> bool {
    let mut st = lock(r);
    let before = st.cached.len();
    st.cached.retain(|c| c.peer_id != *peer);
    let cached = st.cached.len() < before;
    let mut took = false;
    st.placed = std::mem::take(&mut st.placed)
        .into_iter()
        .filter_map(|(day, p)| {
            let others = dht_placed_without(&p, peer);
            took |= (others.as_ref()).is_none_or(|o| o.takers.len() < p.takers.len());
            others.map(|p| (day, p))
        })
        .collect();
    let known = dht_forget(&r.service, peer);
    save(r, &mut st);
    known || cached || took
}

/// The contact with this peer ID in the table or in `dht.cache` (13.4), replacements included, or
/// that of a server with the own entry.
pub fn dht_known_peer(r: &DhtRun, peer: &PeerId) -> Option<DhtCached> {
    let mut all = dht_contacts(r);
    let st = lock_service(&r.service);
    let table = st.table.buckets.iter();
    all.extend(
        table
            .flat_map(|b| b.contacts.iter().chain(&b.replacements))
            .map(cached_of),
    );
    drop(st); // the state of the loop is never locked while that of the service is
    for p in lock(r).placed.values() {
        all.extend(p.takers.iter().map(|n| DhtCached {
            peer_id: n.peer_id.clone(),
            ip: n.ip,
            port: n.port,
            seen: p.seq,
        }));
    }
    all.into_iter().find(|c| c.peer_id == *peer)
}

/// A connected peer has named itself as server (`node.dht.info`): it is asked at once.
pub async fn dht_meet(r: &DhtRun, to: &DhtAddress) {
    dht_reach(&r.service, to).await;
    if lock(r).state != DHT_READY {
        dht_wake(r);
    }
}

fn count(s: &DhtService) -> usize {
    contact_count(&lock_service(s).table)
}

fn dice(r: &DhtRun) -> f64 {
    (r.options.random)()
}

fn state_is(r: &DhtRun, state: &str) -> bool {
    lock(r).state == state
}

/// Looks after today's entry if it is time or there is a sign; it goes out again if it is gone.
async fn look_after(r: &DhtRun) {
    let s = &r.service;
    let today = dht_day(now(s));
    let placed = {
        let mut guard = lock(r);
        let st = &mut *guard;
        st.placed.retain(|day, _| (today..=today + 1).contains(day));
        // after a failure publishing has its own waiting time
        let failed = st.schedule.get(&today).is_some_and(|e| e.fails > 0);
        let Some(p) = st.placed.get_mut(&today).filter(|_| !failed) else {
            return;
        };
        if dht_sign(s, p) {
            st.look = (st.look).min(dht_sign_at(p, st.losses, clock(s), dice(r)));
        }
        if clock(s) < st.look {
            return;
        }
        p.clone()
    };
    let kept = dht_still_kept(s, placed, dice(r)).await;
    let mut st = lock(r);
    if kept {
        st.losses = 0;
    } else {
        st.losses += 1;
        dht_schedule_changed(&mut st.schedule, now(s), dice(r));
    }
    st.look = clock(s) + dht_look_ms(st.losses, dice(r));
}

/// Many contacts in a row have not answered, and nobody else has. If start contacts at other addresses
/// do, it is not the own network: the contacts are gone, and the node begins anew with those.
async fn nobody_answers(r: &DhtRun) {
    let s = &r.service;
    let (contacts, silent) = {
        let st = lock_service(s);
        (contact_count(&st.table), st.silent.len())
    };
    {
        let mut st = lock(r);
        if silent == 0 {
            (st.fails, st.retry) = (0, clock(s));
        }
        let enough = contacts > 0 && silent >= contacts.min(DHT_START_CONTACTS);
        if !enough || clock(s) < st.retry {
            return;
        }
        save(r, &mut st); // they stay start contacts
    }
    let (places, _) = ask_start(r).await;
    let mut st = lock(r);
    if places.is_empty() {
        st.fails += 1;
        st.retry = clock(s) + dht_start_retry_ms(st.fails);
        return;
    }
    // only those that were asked: the others may still be there
    let service = &mut *lock_service(s);
    let silent = &service.silent;
    dht_drop_contacts(&mut service.table, |n| {
        places.contains(&(n.ip, n.port)) || !silent.contains(&n.id)
    });
    st.state = DHT_ALONE; // from here on as after the start
}

/// Does what is due; true: look again at once.
async fn tick(r: &DhtRun) -> bool {
    let s = &r.service;
    let server = is_server(s);
    dht_prune(s);
    if state_is(r, DHT_READY) {
        look_after(r).await;
        nobody_answers(r).await;
    }
    let (turned, start) = {
        let mut st = lock(r);
        let turned = server && !st.server; // others learn of a new server by its requests
        st.server = server;
        let none = count(s) == 0;
        if none && st.state == DHT_READY {
            (st.state, st.retry) = (DHT_ALONE, clock(s));
        }
        (turned, none && clock(s) >= st.retry)
    };
    if start {
        ask_start(r).await;
        let mut st = lock(r);
        st.fails += 1;
        st.retry = clock(s) + dht_start_retry_ms(st.fails);
    }
    let known = count(s);
    let contacts = known > 0;
    let (fresh, few, ask) = {
        let mut st = lock(r);
        if !contacts {
            st.state = DHT_ALONE;
        }
        let fresh = contacts && st.state != DHT_READY;
        // the start contact may have been alone at the first search
        let few = !fresh && contacts && known < DHT_START_CONTACTS && clock(s) >= st.more;
        if few {
            st.few += 1;
            st.more = clock(s) + dht_few_ms(st.few);
        }
        // after a disturbance two parts of a network would stay apart: each names only its own
        let due = (st.asked).is_none_or(|at| clock(s).saturating_sub(at) >= DHT_REFRESH_MS);
        (fresh, few, few || (!fresh && contacts && due))
    };
    let news = ask && ask_start(r).await.1;
    if fresh || few || news || (contacts && turned) {
        let own = crate::dht_entry::dht_node_id(&s.options.k_net, &s.options.identity.peer_id);
        dht_find(s, &own, None).await;
    }
    if fresh {
        lock_service(s).searched.clear(); // now every bucket with a contact
        let mut st = lock(r);
        (st.state, st.fails, st.retry) = (DHT_READY, 0, clock(s));
        (st.few, st.more) = (0, clock(s) + dht_few_ms(0));
        dht_schedule_changed(&mut st.schedule, now(s), dice(r));
    }
    publish(r).await;
    let again = refresh(r).await;
    dht_ping_later(s);
    dht_renew(s);
    let mut st = lock(r);
    if drop_ended(r, &mut st) || clock(s).saturating_sub(st.saved) >= DHT_CACHE_EVERY_MS {
        save(r, &mut st);
    }
    again
}

/// The addresses of a start contact; a name may have several (one per server).
async fn resolve(b: &DhtBootstrap) -> Vec<IpAddr> {
    if let Ok(ip) = b.host.parse() {
        return vec![ip];
    }
    let Ok(all) = tokio::net::lookup_host((b.host.as_str(), b.port)).await else {
        return Vec::new();
    };
    let wanted = |ip: &IpAddr| match b.network {
        "udp4" => ip.is_ipv4(),
        "udp6" => ip.is_ipv6(),
        _ => true,
    };
    all.map(|a| a.ip()).filter(wanted).collect()
}

/// Asks the start contacts that are not in the table, first those of `dht.cache`, until enough have
/// answered. Returns the addresses that have, and whether the table has grown.
async fn ask_start(r: &DhtRun) -> (HashSet<(IpAddr, u16)>, bool) {
    let known: HashSet<_> = (contacts(r).iter()).map(|c| (c.ip, c.port)).collect();
    let cached = {
        let mut st = lock(r);
        st.asked = Some(clock(&r.service));
        st.cached.clone()
    };
    let mut list: VecDeque<DhtAddress> = cached
        .into_iter()
        .map(|c| DhtAddress {
            ip: c.ip,
            port: c.port,
            peer_id: Some(c.peer_id),
        })
        .collect();
    for text in &r.options.bootstrap {
        let Some(b) = (parse_multiaddr(text).ok()).and_then(|m| dht_bootstrap_target(&m).ok())
        else {
            continue;
        };
        let at = |ip| DhtAddress {
            ip,
            port: b.port,
            peer_id: b.peer_id.clone(),
        };
        list.extend(resolve(&b).await.into_iter().map(at));
    }
    list.retain(|to| !known.contains(&(to.ip, to.port)));
    let mut asks = JoinSet::new();
    let mut places = HashSet::new();
    loop {
        while asks.len() < DHT_START_CONTACTS && places.len() < DHT_START_CONTACTS {
            let Some(to) = list.pop_front() else { break };
            let s = r.service.clone();
            asks.spawn(async move {
                let peer = dht_reach(&s, &to).await;
                // a name may lead to the node itself
                let other = peer.is_some_and(|p| p != s.options.identity.peer_id);
                other.then_some((to.ip.to_canonical(), to.port))
            });
        }
        let Some(answered) = asks.join_next().await else {
            return (places, count(&r.service) > known.len());
        };
        places.extend(answered.ok().flatten());
    }
}

/// Publishes the entry of one day if it is due.
async fn publish(r: &DhtRun) {
    let s = &r.service;
    let (addrs, contacts) = ((r.options.addrs)(), count(s));
    let (day, seq) = {
        let at = now(s);
        let mut st = lock(r);
        // in a network that starts all at once the first entry went to few servers, not to the
        // nearest
        let more = st.known > 0 && contacts >= 2 * st.known;
        let grown = more && at.abs_diff(st.sent) >= DHT_GROWN_MS;
        if grown {
            st.known = contacts;
        }
        if grown || addrs != st.addrs {
            st.addrs = addrs.clone();
            dht_schedule_changed(&mut st.schedule, at, dice(r));
        }
        if addrs.is_empty() {
            st.published = 0;
            return;
        }
        let Some(day) = dht_schedule_due(&mut st.schedule, at, dice(r)) else {
            return;
        };
        st.seq = at.max(st.seq + 1);
        (day, st.seq)
    };
    let (target, takers) = publish_day(s, &addrs, day, seq).await;
    let mut st = lock(r);
    let took = !takers.is_empty();
    st.published = takers.len();
    if took {
        (st.known, st.sent) = (contacts, now(s));
        let placed = dht_placed(s, day, target, seq, takers);
        st.placed.insert(day, placed);
        if day == dht_day(now(s)) {
            st.look = clock(s) + dht_look_ms(st.losses, dice(r));
        }
    }
    dht_schedule_done(&mut st.schedule, day, now(s), took);
}

/// Sends the entry of a day to the nearest servers; its target and who has taken it.
async fn publish_day(
    s: &Arc<DhtService>,
    addrs: &[Vec<u8>],
    day: u32,
    seq: u64,
) -> ([u8; 32], Vec<DhtNode>) {
    let (id, k_net) = (&s.options.identity, &s.options.k_net);
    let Ok(entry) = create_dht_entry(id, k_net, addrs, OWN_RECORD_TTL, seq, day, &random()) else {
        return ([0; 32], Vec::new());
    };
    // a server keeps its own entry like one of another; it does not ask itself
    if is_server(s) {
        let at = now(s);
        keep(&mut lock_service(s), &entry, Ipv4Addr::LOCALHOST.into(), at);
    }
    let target = dht_target(&entry.blind_key);
    let mut stores = JoinSet::new();
    for n in dht_find(s, &target, None).await {
        let (s, entry) = (s.clone(), entry.clone());
        stores.spawn(async move {
            let a = dht_ask(&s, &address_of(&n), DhtQuery::Store(entry)).await;
            let ok = a.is_ok_and(|a| matches!(a.reply, DhtReply::Stored("ok" | "known")));
            ok.then_some(n)
        });
    }
    let mut takers = Vec::new();
    while let Some(n) = stores.join_next().await {
        takers.extend(n.ok().flatten());
    }
    (target, takers)
}

/// Asks one bucket that had no search for an hour: a random target in it, at its first contact.
/// True: there may be more of them. In a new node all are due at once: one after the other,
/// without waiting for the next tick.
async fn refresh(r: &DhtRun) -> bool {
    let s = &r.service;
    let (target, to) = {
        let at = clock(s);
        let mut guard = lock_service(s);
        let st = &mut *guard;
        let quiet = |i: usize| {
            let last = st.searched.get(&i);
            last.is_none_or(|x| at.saturating_sub(*x) >= DHT_REFRESH_MS)
        };
        let mut all = st.table.buckets.iter().enumerate();
        let Some((i, b)) = all.find(|(i, b)| !b.contacts.is_empty() && quiet(*i)) else {
            return false;
        };
        let target = dht_bucket_target(&st.table.self_id, i, &random::<32>());
        let to = address_of(&b.contacts[0].node);
        st.searched.insert(i, at);
        (target, to)
    };
    let target = target.try_into().expect("as long as the own ID");
    let _ = dht_ask(s, &to, DhtQuery::FindNode(target)).await;
    true
}

fn cached_of(c: &DhtTableContact) -> DhtCached {
    DhtCached {
        peer_id: c.node.peer_id.clone(),
        ip: c.node.ip,
        port: c.node.port,
        seen: c.last_seen,
    }
}

/// The contacts in the table and in `dht.cache`, as they are written there.
pub(crate) fn dht_contacts(r: &DhtRun) -> Vec<DhtCached> {
    let known = contacts(r);
    dht_cache_merge(&known, &lock(r).cached, now(&r.service))
}

/// From now on the run writes this `dht.cache`, with `None` none.
pub(crate) fn dht_run_cache(r: &DhtRun, cache: Option<PathBuf>) {
    lock(r).cache = cache;
}

fn contacts(r: &DhtRun) -> Vec<DhtCached> {
    let st = lock_service(&r.service);
    let all = st.table.buckets.iter().flat_map(|b| &b.contacts);
    all.map(cached_of).collect()
}

/// With `verify`: whoever has no right any more is no start contact either. True: `dht.cache` had
/// one of them.
fn drop_ended(r: &DhtRun, st: &mut RunState) -> bool {
    let mut s = lock_service(&r.service);
    let ended = s.verify.as_mut().map(|v| std::mem::take(&mut v.ended));
    let before = st.cached.len();
    if let Some(ended) = ended.filter(|e| !e.is_empty()) {
        st.cached.retain(|c| !ended.contains(&c.peer_id));
    }
    st.cached.len() < before
}

/// Writes `dht.cache`. If it is not writable, the start contacts of node.json remain.
fn save(r: &DhtRun, st: &mut RunState) {
    st.saved = clock(&r.service);
    drop_ended(r, st);
    st.cached = dht_cache_merge(&contacts(r), &st.cached, now(&r.service));
    if let Some(f) = &st.cache {
        let _ = save_dht_cache(f, &st.cached);
    }
}
