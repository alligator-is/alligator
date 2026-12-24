//! What a node does in the Mainline DHT by itself (SPEC 2.5, PLANUNG DH22–DH24): finds its first
//! contacts, publishes its entry and keeps `mainline.cache`. One loop does one thing after the
//! other every `DHT_TICK`, or at once when it is woken. Same behaviour as `js/src/mainline-run.ts`
//! and `go/mainline_run.go`.
//!
//! Nobody looks whether the entry is still there, as the own DHT does: publishing begins with a
//! search for the own entry anyway, the nodes keep it for two hours, and it goes out every hour.

use std::collections::{BTreeMap, VecDeque};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::task::{JoinHandle, JoinSet};

use crate::dht_cache::{DhtCached, dht_cache_merge, save_dht_cache};
use crate::dht_run::{
    DHT_ALONE, DHT_CACHE_EVERY_MS, DHT_READY, DHT_START_CONTACTS, DHT_STARTING, DHT_TICK,
};
use crate::dht_schedule::{
    DhtSchedule, dht_schedule_changed, dht_schedule_done, dht_schedule_due, dht_start_retry_ms,
};
use crate::dht_service::random;
use crate::dht_table::dht_usable;
use crate::dial_limits::Random;
use crate::identity::{Identity, PeerId};
use crate::mainline_cache::load_mainline_cache;
use crate::mainline_entry::{
    create_mainline_entry, mainline_fits, mainline_key, mainline_target, open_mainline_entry,
};
use crate::mainline_lookup::{MainlineTake, mainline_find};
use crate::mainline_message::MainlineQuery;
use crate::mainline_service::{
    MainlineAddress, MainlineService, address_of, clock, close_mainline, lock as lock_service,
    mainline_ask, mainline_contact_count, mainline_node, mainline_random_id, mainline_table, now,
};

/// An entry goes out again after this; the nodes keep it for two hours.
pub const MAINLINE_PUBLISH_MS: u64 = 3_600_000;
/// Without a search for this long there is one for a random target, so that the contacts stay
/// fresh.
pub const MAINLINE_REFRESH_MS: u64 = 3_600_000;
/// How long the names of the start contacts may take, all together.
pub const MAINLINE_DNS: Duration = Duration::from_secs(5);

/// What `start_mainline_run` needs besides the client.
pub struct MainlineRunOptions {
    pub identity: Identity,
    /// Network key, `net_key(app_key)`.
    pub k_net: Vec<u8>,
    /// Addresses to publish, asked at every tick; empty: nothing goes out.
    pub addrs: Arc<dyn Fn() -> Vec<Vec<u8>> + Send + Sync>,
    /// `"bootstrap"` from node.json, `host:port`.
    pub bootstrap: Vec<String>,
    /// Path of `mainline.cache`; without it the contacts are lost at the end.
    pub cache: Option<PathBuf>,
    /// Tests: another time than `DHT_TICK`.
    pub tick: Option<Duration>,
    /// Random numbers in [0, 1).
    pub random: Random,
}

struct RunState {
    state: &'static str,
    schedule: DhtSchedule,
    /// Nodes that took the last entry.
    published: usize,
    /// `seq` of the last own entry per day.
    seqs: BTreeMap<u32, u64>,
    /// The addresses in the last own entry.
    addrs: Vec<Vec<u8>>,
    /// They fit into no entry: nothing goes out until they change.
    too_large: bool,
    /// Contacts from `mainline.cache`, the ID in `peer_id`.
    cached: Vec<DhtCached>,
    /// Attempts in a row without a contact, and when the next one is due (clock).
    fails: u32,
    retry: u64,
    /// When `mainline.cache` was written last (clock).
    saved: u64,
}

/// The Mainline DHT of a running node; `close_mainline_run` ends it.
pub struct MainlineRun {
    pub service: Arc<MainlineService>,
    pub options: MainlineRunOptions,
    /// Never taken while the state of the service is locked.
    state: Mutex<RunState>,
    wake: Notify,
    task: Mutex<Option<JoinHandle<()>>>,
}

fn lock(r: &MainlineRun) -> MutexGuard<'_, RunState> {
    r.state.lock().unwrap()
}

/// Starts the loop for a running client; inside a tokio runtime.
pub fn start_mainline_run(
    service: Arc<MainlineService>,
    options: MainlineRunOptions,
) -> Arc<MainlineRun> {
    let cached = (options.cache.as_ref()).map_or_else(Vec::new, |f| {
        load_mainline_cache(f, now(&service)) // missing or broken: none
    });
    let at = clock(&service);
    let r = Arc::new(MainlineRun {
        state: Mutex::new(RunState {
            state: DHT_STARTING,
            schedule: DhtSchedule::new(),
            published: 0,
            seqs: BTreeMap::new(),
            addrs: Vec::new(),
            too_large: false,
            cached,
            fails: 0,
            retry: at,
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
            tick(&of).await;
            tokio::select! {
                _ = tokio::time::sleep(of.options.tick.unwrap_or(DHT_TICK)) => {}
                _ = of.wake.notified() => {}
            }
        }
    });
    *r.task.lock().unwrap() = Some(task);
    r
}

/// Ends the loop, writes `mainline.cache` and closes the client. Calling it more than once does
/// nothing.
pub fn close_mainline_run(r: &MainlineRun) {
    let Some(task) = r.task.lock().unwrap().take() else {
        return;
    };
    task.abort();
    save(r, &mut lock(r));
    close_mainline(&r.service);
}

/// Looks now whether something is due, not only at the next tick.
pub fn mainline_wake(r: &MainlineRun) {
    r.wake.notify_one();
}

/// State for `admin.status` (DH24).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MainlineRunStatus {
    /// `DHT_STARTING`, `DHT_READY` or `DHT_ALONE`.
    pub state: &'static str,
    pub contacts: usize,
    /// Nodes that took the last own entry.
    pub published: usize,
    /// The own addresses fit into no entry, so nothing goes out.
    pub too_large: bool,
}

/// State for `admin.status` (DH24).
pub fn mainline_run_status(r: &MainlineRun) -> MainlineRunStatus {
    let contacts = mainline_contact_count(&r.service);
    let st = lock(r);
    MainlineRunStatus {
        state: st.state,
        contacts,
        published: st.published,
        too_large: st.too_large,
    }
}

fn dice(r: &MainlineRun) -> f64 {
    (r.options.random)()
}

fn silent(s: &MainlineService) -> bool {
    lock_service(s).silent
}

async fn tick(r: &MainlineRun) {
    let s = &r.service;
    let start = {
        let mut st = lock(r);
        if silent(s) {
            save(r, &mut st); // they stay start contacts
            let mut of = lock_service(s);
            (of.table, of.silent) = (mainline_table(s.loopback), false);
        }
        let none = mainline_contact_count(s) == 0;
        if none && st.state == DHT_READY {
            st.state = DHT_ALONE;
        }
        none && clock(s) >= st.retry
    };
    if start {
        ask_start(r).await;
        let mut st = lock(r);
        st.fails += 1;
        st.retry = clock(s) + dht_start_retry_ms(st.fails);
    }
    let contacts = mainline_contact_count(s) > 0;
    let fresh = {
        let mut st = lock(r);
        if !contacts {
            st.state = DHT_ALONE;
        }
        contacts && st.state != DHT_READY
    };
    if contacts {
        let last = lock_service(s).searched;
        let quiet = last.is_none_or(|at| clock(s).saturating_sub(at) >= MAINLINE_REFRESH_MS);
        if fresh || quiet {
            mainline_find(s, &mainline_random_id(), None).await;
        }
        if silent(s) {
            return; // the start contact is gone again
        }
        if fresh {
            let mut st = lock(r);
            (st.state, st.fails, st.retry) = (DHT_READY, 0, clock(s));
            dht_schedule_changed(&mut st.schedule, now(s), dice(r));
        }
        publish(r).await;
    }
    let mut st = lock(r);
    if clock(s).saturating_sub(st.saved) >= DHT_CACHE_EVERY_MS {
        save(r, &mut st);
    }
}

/// Asks the system, for IPv4 and IPv6: the standard library cannot ask only for IPv4 (ML19).
async fn system_lookup(host: String) -> Vec<IpAddr> {
    let all = tokio::net::lookup_host((host.as_str(), 0)).await;
    all.map_or_else(|_| Vec::new(), |all| all.map(|a| a.ip()).collect())
}

/// The IPv4 addresses of the start contacts, in their order. All names are looked up at the same
/// time; one without an answer after `timeout` is left out. On loopback no name is looked up.
async fn resolve<F>(
    loopback: bool,
    contacts: &[String],
    lookup: impl Fn(String) -> F,
    timeout: Duration,
) -> Vec<MainlineAddress>
where
    F: Future<Output = Vec<IpAddr>> + Send + 'static,
{
    let mut found = vec![Vec::new(); contacts.len()];
    let mut names = JoinSet::new();
    for (i, text) in contacts.iter().enumerate() {
        let Some((host, port)) = text.rsplit_once(':') else {
            continue;
        };
        let Ok(port) = port.parse::<u16>() else {
            continue;
        };
        let v4 = move |ip: &IpAddr| match *ip {
            IpAddr::V4(ip) => Some(MainlineAddress { ip, port, id: None }),
            IpAddr::V6(_) => None,
        };
        if let Ok(ip) = host.parse() {
            found[i].extend(v4(&ip));
        } else if !loopback {
            let ips = tokio::time::timeout(timeout, lookup(host.into()));
            names.spawn(async move {
                let ips = ips.await.unwrap_or_default();
                (i, ips.iter().filter_map(v4).collect())
            });
        }
    }
    while let Some(done) = names.join_next().await {
        if let Ok((i, list)) = done {
            found[i] = list;
        }
    }
    found.concat()
}

/// Asks the start contacts until enough have answered: those of `mainline.cache`, then those of
/// node.json.
async fn ask_start(r: &MainlineRun) {
    let s = &r.service;
    let cached = lock(r).cached.clone();
    let of = |c: &DhtCached| {
        let id = c.peer_id.0.as_slice().try_into().ok()?;
        match c.ip {
            IpAddr::V4(ip) => address_of(&mainline_node(&id, ip, c.port)),
            IpAddr::V6(_) => None,
        }
    };
    let answers = ask_some(s, cached.iter().filter_map(of).collect(), 0).await;
    if answers < DHT_START_CONTACTS {
        let list = resolve(
            s.loopback,
            &r.options.bootstrap,
            system_lookup,
            MAINLINE_DNS,
        )
        .await;
        ask_some(s, list.into(), answers).await;
    }
}

/// Asks one after the other, several at the same time, until enough have answered.
async fn ask_some(
    s: &Arc<MainlineService>,
    mut list: VecDeque<MainlineAddress>,
    mut answers: usize,
) -> usize {
    let usable = |to: &MainlineAddress| {
        let id = to.id.unwrap_or_else(mainline_random_id);
        dht_usable(&lock_service(s).table, &mainline_node(&id, to.ip, to.port)).is_some()
    };
    list.retain(usable);
    let mut asks = JoinSet::new();
    loop {
        while asks.len() < DHT_START_CONTACTS && answers < DHT_START_CONTACTS {
            let Some(to) = list.pop_front() else { break };
            let s = s.clone();
            asks.spawn(async move {
                let q = MainlineQuery::Ping;
                (mainline_ask(&s, &to, &mainline_random_id(), &q).await).is_some()
            });
        }
        let Some(answered) = asks.join_next().await else {
            return answers;
        };
        answers += usize::from(answered.unwrap_or(false));
    }
}

/// Publishes the entry of one day if it is due: a search for its place, then `put` to the nearest
/// nodes.
async fn publish(r: &MainlineRun) {
    let s = &r.service;
    let (id, k_net) = (&r.options.identity, &r.options.k_net);
    let addrs = (r.options.addrs)();
    let (day, before) = {
        let at = now(s);
        let mut st = lock(r);
        if addrs != st.addrs {
            st.addrs = addrs.clone();
            st.too_large = !addrs.is_empty() && !mainline_fits(&id.peer_id, k_net, &addrs);
            dht_schedule_changed(&mut st.schedule, at, dice(r));
        }
        if addrs.is_empty() || st.too_large {
            st.published = 0;
            return;
        }
        let Some(day) = dht_schedule_due(&mut st.schedule, at, dice(r)) else {
            return;
        };
        (day, st.seqs.get(&day).copied().unwrap_or(0))
    };
    let Ok(m_key) = mainline_key(k_net, &id.peer_id, day) else {
        return;
    };
    let seen = Arc::new(Mutex::new(before));
    let take: MainlineTake = {
        let (s, seen) = (s.clone(), seen.clone());
        let (k_net, peer) = (k_net.clone(), id.peer_id.clone());
        Arc::new(move |e| {
            let valid = open_mainline_entry(e, &m_key, &peer, &k_net, now(&s)).is_ok();
            if valid {
                let mut seen = seen.lock().unwrap(); // from before a restart
                *seen = e.seq.max(*seen);
            }
            valid
        })
    };
    let (nodes, own) = mainline_find(s, &mainline_target(&m_key), Some(take)).await;
    let seq = (now(s) * 1000).max(*seen.lock().unwrap() + 1);
    let mut taken = 0;
    if let Ok(entry) = create_mainline_entry(id, k_net, &addrs, seq, day, &random::<12>()) {
        let mut puts = JoinSet::new();
        for (n, token) in nodes {
            let (Some(to), Some(token)) = (address_of(&n), token) else {
                continue;
            };
            let entry = entry.clone();
            let (s, q) = (s.clone(), MainlineQuery::Put { token, entry });
            puts.spawn(async move { mainline_ask(&s, &to, &own, &q).await.is_some() });
        }
        while let Some(ok) = puts.join_next().await {
            taken += usize::from(ok.unwrap_or(false));
        }
    }
    let at = now(s);
    let mut st = lock(r);
    st.seqs.retain(|d, _| *d + 1 >= day);
    st.seqs.insert(day, seq);
    st.published = taken;
    dht_schedule_done(&mut st.schedule, day, at, taken > 0);
    if let Some(p) = st.schedule.get_mut(&day).filter(|_| taken > 0) {
        p.due = at + MAINLINE_PUBLISH_MS;
    }
}

/// Writes `mainline.cache`. If it is not writable, the start contacts of node.json remain.
fn save(r: &MainlineRun, st: &mut RunState) {
    let s = &r.service;
    st.saved = clock(s);
    let contacts: Vec<DhtCached> = {
        let of = lock_service(s);
        let all = of.table.buckets.iter().flat_map(|b| &b.contacts);
        all.map(|c| DhtCached {
            peer_id: PeerId(c.node.id.clone()),
            ip: c.node.ip,
            port: c.node.port,
            seen: c.last_seen,
        })
        .collect()
    };
    st.cached = dht_cache_merge(&contacts, &st.cached, now(s));
    if let Some(f) = &r.options.cache {
        let _ = save_dht_cache(f, &st.cached);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TIMEOUT: Duration = Duration::from_millis(200);

    async fn lookup(host: String) -> Vec<IpAddr> {
        match host.as_str() {
            "good" => ["192.0.2.1", "2001:db8::1", "192.0.2.2"]
                .map(|ip| ip.parse().unwrap())
                .to_vec(),
            "bad" => Vec::new(),
            _ => std::future::pending().await,
        }
    }

    async fn find(loopback: bool, contacts: &[&str]) -> Vec<String> {
        let contacts: Vec<String> = contacts.iter().map(|c| c.to_string()).collect();
        let list = resolve(loopback, &contacts, lookup, TIMEOUT).await;
        let text = |a: &MainlineAddress| format!("{}:{}", a.ip, a.port);
        list.iter().map(text).collect()
    }

    /// All at once, and one without an answer does not hold up the others.
    #[tokio::test]
    async fn names_of_start_contacts() {
        let start = std::time::Instant::now();
        let all = ["slow:1", "192.0.2.9:5", "slower:2", "bad:3", "good:4"];
        let found = find(false, &all).await;
        assert_eq!(found, ["192.0.2.9:5", "192.0.2.1:4", "192.0.2.2:4"]);
        assert!(start.elapsed() < TIMEOUT * 19 / 10, "one after the other");
        let found = find(true, &["127.0.0.1:5", "good:4"]).await;
        assert_eq!(found, ["127.0.0.1:5"], "on loopback nobody asks for a name");
    }
}
