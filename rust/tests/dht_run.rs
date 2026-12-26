//! Search, publishing and start contacts of the DHT on 127.0.0.1 (SPEC 2.4, PLANUNG 4d.4): first
//! services with their loop, then whole nodes. Same cases as js/src/dht-run.test.ts and
//! go/dht_run_test.go.

use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_conns, node_dht_lookup,
    run_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};

const LOOP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const TICK: Duration = Duration::from_millis(50);
const HOUR: u64 = 3_600_000;
const DAY: u32 = 20_834;

fn id_of(n: u8) -> Identity {
    create_identity(&[n; 32], Profile::Classic).unwrap()
}

fn peer(n: u8) -> PeerId {
    id_of(n).peer_id
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).unwrap();
    b
}

fn now_ms() -> u64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    d.as_millis() as u64
}

async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

async fn until<F: Future<Output = bool>>(what: &str, ok: impl Fn() -> F) {
    let end = tokio::time::Instant::now() + Duration::from_secs(20);
    while !ok().await {
        let late = tokio::time::Instant::now() > end;
        assert!(!late, "not reached: {what}");
        sleep(20).await;
    }
}

fn addr(n: u8, port: u16) -> Vec<u8> {
    parse_multiaddr(&text(n, port)).unwrap()
}

fn text(n: u8, port: u16) -> String {
    format!("/ip4/192.0.2.{n}/tcp/{port}")
}

/// Options of a service on 127.0.0.1; all nodes have the same IP here.
fn service(n: u8) -> DhtServiceOptions {
    DhtServiceOptions {
        ips: vec![LOOP],
        limits: DhtGuardLimits {
            requests_per_ip: 1_000_000,
            stores_per_ip: 1_000_000,
            ..DhtGuardLimits::default()
        },
        ..dht_service_options(id_of(n), net_key("dht-test"))
    }
}

fn client(n: u8) -> DhtServiceOptions {
    DhtServiceOptions {
        server: Arc::new(|| false),
        ..service(n)
    }
}

/// The clock of the service at noon: in the first hour of a day a search looks for the entry of
/// yesterday too, and that finds more contacts.
fn at_noon(o: DhtServiceOptions) -> DhtServiceOptions {
    let now = u64::from(DAY) * 24 * HOUR + 12 * HOUR;
    DhtServiceOptions {
        now: Some(Arc::new(move || now)),
        ..o
    }
}

/// Options of the loop of node `n`: it publishes `text(n, 4100)`.
fn publishes(n: u8, bootstrap: Vec<String>) -> DhtRunOptions {
    let own = vec![addr(n, 4100)];
    DhtRunOptions {
        bootstrap,
        tick: Some(TICK),
        ..dht_run_options(Arc::new(move || own.clone()))
    }
}

/// The same without an address: it publishes nothing and asks nobody about its entry.
fn silent(n: u8, bootstrap: Vec<String>) -> DhtRunOptions {
    DhtRunOptions {
        addrs: Arc::new(Vec::new),
        ..publishes(n, bootstrap)
    }
}

fn start(s: DhtServiceOptions, o: DhtRunOptions) -> Arc<DhtRun> {
    start_dht_run(start_dht(s).unwrap(), o)
}

/// The multiaddr of a start contact.
fn start_at(r: &DhtRun, with_peer: bool) -> Vec<String> {
    let id = peer_id_text(&r.service.options.identity.peer_id);
    let of = if with_peer {
        format!("/alg-dht/{id}")
    } else {
        String::new()
    };
    vec![format!("/ip4/127.0.0.1/udp/{}{of}", r.service.port)]
}

fn address(s: &DhtService) -> DhtAddress {
    DhtAddress {
        ip: LOOP,
        port: s.port,
        peer_id: Some(s.options.identity.peer_id.clone()),
    }
}

fn record_text(record: Option<Vec<u8>>) -> String {
    let Some(r) = record else {
        return "none".into();
    };
    let addrs = parse_address_record(&r).unwrap().addrs;
    let texts: Vec<String> = addrs.iter().map(|a| multiaddr_text(a).unwrap()).collect();
    texts.join(",")
}

async fn find(r: &DhtRun, n: u8) -> String {
    record_text(dht_lookup(&r.service, &peer(n), None).await)
}

fn state(r: &DhtRun) -> (&'static str, usize) {
    let s = dht_run_status(r);
    (s.state, s.published)
}

fn contacts(r: &DhtRun) -> usize {
    dht_run_status(r).service.contacts
}

#[tokio::test]
async fn eleven_nodes_find_each_other() {
    let first = start(service(1), publishes(1, vec![]));
    let mut all = vec![first.clone()];
    for n in 2..=11 {
        let s = if n > 8 { client(n) } else { service(n) };
        all.push(start(s, publishes(n, start_at(&first, n % 2 == 0))));
    }
    let done = |r: &Arc<DhtRun>| state(r).0 == DHT_READY && state(r).1 > 0;
    until("all have published", || async { all.iter().all(done) }).await;
    let mut lookups = tokio::task::JoinSet::new();
    for r in &all {
        for n in 1..=11 {
            let r = r.clone();
            lookups.spawn(async move { assert_eq!(find(&r, n).await, text(n, 4100)) });
        }
    }
    lookups.join_all().await;
    assert_eq!(find(&first, 12).await, "none");
    let client = &all[10];
    let knows = || async { dht_run_status(client).service.contacts == 8 };
    until("a client knows all servers", knows).await;
    let s = dht_run_status(client);
    let d = s.service;
    assert_eq!((d.server, d.stored, d.inbound), (false, 0, 0), "a client");
    // it may have published before it knew all of them
    assert!((1..=8).contains(&s.published), "{}", s.published);
    all.iter().for_each(|r| close_dht_run(r));
}

/// Who starts while its start contact is alone knows the others soon.
#[tokio::test]
async fn a_start_contact_that_is_alone() {
    let ms = Arc::new(AtomicU64::new(0));
    let at = ms.clone();
    let a = start(at_noon(service(1)), publishes(1, vec![]));
    let with_clock = DhtServiceOptions {
        clock: Some(Arc::new(move || at.load(SeqCst))),
        ..at_noon(client(2))
    };
    let c = start(with_clock, publishes(2, start_at(&a, true)));
    until("C is ready", || async { state(&c).1 == 1 }).await;
    let [b, d] = [3, 4].map(|n| start(at_noon(service(n)), publishes(n, start_at(&a, true))));
    // who published when it knew only one of the others does so again after a minute
    let known = |r: &Arc<DhtRun>| contacts(r) == 2 && state(r).1 > 0;
    until("the servers know each other", || async {
        [&a, &b, &d].into_iter().all(known)
    })
    .await;
    assert_eq!(find(&c, 3).await, text(3, 4100));
    let why = "A has the entry itself and names nobody";
    assert_eq!(contacts(&c), 1, "{why}");
    ms.store(4999, SeqCst);
    sleep(150).await;
    assert_eq!(contacts(&c), 1, "not yet");
    ms.store(5000, SeqCst);
    until("C has searched again", || async { contacts(&c) == 3 }).await;
    close_dht_run(&a);
    assert_eq!(find(&c, 4).await, text(4, 4100), "without A");
    let waits = [0, 1, 2, 9, 10, 1000].map(dht_few_ms);
    assert_eq!(waits, [5000, 10_000, 20_000, 2_560_000, HOUR, HOUR]);
    [&b, &c, &d].into_iter().for_each(|r| close_dht_run(r));
}

/// The 12 nearest to the target know and name only each other; the honest ones are farther away
/// than all of them.
#[tokio::test]
async fn attackers_keep_one_path_for_themselves_not_three() {
    let now = u64::from(DAY) * 24 * HOUR + 12 * HOUR;
    let k_net = net_key("dht-test");
    let own = [addr(99, 4100)];
    let entry = create_dht_entry(&id_of(99), &k_net, &own, 3600, now, DAY, &random()).unwrap();
    let target = dht_target(&entry.blind_key);
    let id = |n: u8| dht_node_id(&k_net, &peer(n));
    let mut sorted: Vec<u8> = (1..=40).collect();
    sorted.sort_by(|a, b| dht_compare_distance(&target, &id(*a), &id(*b)));
    let server = |n: &u8| start_dht(at_noon(service(*n))).unwrap();
    let evil: Vec<_> = sorted[..12].iter().map(server).collect();
    let [keeper, between, one, two] = [12, 37, 38, 39].map(|i| server(&sorted[i]));
    let knows = |s: &Arc<DhtService>, x: &DhtService| {
        let contact = DhtContact {
            peer_id: x.options.identity.peer_id.clone(),
            ip: LOOP,
            port: x.port,
        };
        dht_hint(s, &contact);
    };
    for s in &evil {
        evil.iter()
            .filter(|x| x.port != s.port)
            .for_each(|x| knows(s, x));
    }
    for s in [&one, &two, &keeper] {
        knows(s, &between);
    }
    let count = |s: &Arc<DhtService>| dht_status(s).contacts;
    let done = || async { count(&between) == 3 && evil.iter().all(|s| count(s) == 11) };
    until("they know each other", done).await;
    let publisher = start_dht(at_noon(client(50))).unwrap();
    let a = dht_ask(&publisher, &address(&keeper), DhtQuery::Store(entry)).await;
    assert_eq!(a.unwrap().reply, DhtReply::Stored("ok"));
    let search = async |n: u8, paths: usize| {
        let o = DhtServiceOptions {
            paths,
            ..at_noon(client(n))
        };
        let s = start_dht(o).unwrap();
        // with one path three attackers are nearer than the honest ones, who are therefore never
        // asked
        let near = if paths == 1 { 9..12 } else { 11..12 };
        let start: Vec<_> = evil[near].iter().chain([&one, &two]).collect();
        start.iter().for_each(|x| knows(&s, x));
        let known = || async { count(&s) == start.len() };
        until("start contacts", known).await;
        let found = record_text(dht_lookup(&s, &peer(99), None).await);
        close_dht(&s);
        found
    };
    // one path is lost unless the honest ones happen to answer first
    let mut alone = String::new();
    for n in 53..58 {
        alone = search(n, 1).await;
        if alone == "none" {
            break;
        }
    }
    assert_eq!(alone, "none", "one path");
    assert_eq!(search(52, 3).await, text(99, 4100), "three paths");
    let all = [&keeper, &between, &one, &two, &publisher];
    all.into_iter().chain(&evil).for_each(|s| close_dht(s));
}

#[tokio::test]
async fn one_server_and_one_client() {
    let a = start(service(1), publishes(1, vec![]));
    until("alone", || async { state(&a).0 == DHT_ALONE }).await;
    let c = start(client(2), publishes(2, start_at(&a, true)));
    until("published", || async { state(&c).1 == 1 }).await;
    assert_eq!(find(&a, 2).await, text(2, 4100), "its own store");
    assert_eq!(find(&c, 1).await, text(1, 4100), "a server keeps its entry");
    assert_eq!(find(&c, 2).await, text(2, 4100));
    assert_eq!(state(&a), (DHT_ALONE, 0));
    [a, c].iter().for_each(|r| close_dht_run(r));
}

#[tokio::test]
async fn new_addresses_and_the_latest_record() {
    let a = start(service(1), publishes(1, vec![]));
    let b = start(service(2), publishes(2, start_at(&a, true)));
    // else C may publish at A alone
    until("A knows B", || async { contacts(&a) == 1 }).await;
    let port = Arc::new(AtomicU16::new(4100));
    let of = port.clone();
    let own = move || match of.load(SeqCst) {
        0 => vec![],
        p => vec![addr(3, p)],
    };
    let o = DhtRunOptions {
        addrs: Arc::new(own),
        ..publishes(3, start_at(&a, true))
    };
    let c = start(service(3), o);
    until("published", || async {
        state(&c).1 == 2 && find(&b, 3).await == text(3, 4100)
    })
    .await;
    port.store(4200, SeqCst);
    until("changed", || async { find(&b, 3).await == text(3, 4200) }).await;

    // A has only a later one: `found` gets each better one, the result is the latest
    let (now, k) = (now_ms() + 1000, net_key("dht-test"));
    let later = [addr(3, 4300)];
    let e = create_dht_entry(&id_of(3), &k, &later, 3600, now, dht_day(now), &random()).unwrap();
    let r = dht_ask(&b.service, &address(&a.service), DhtQuery::Store(e)).await;
    assert_eq!(r.unwrap().reply, DhtReply::Stored("ok"));
    let found = Arc::new(Mutex::new(Vec::new()));
    let all = found.clone();
    let take = move |r: &[u8]| all.lock().unwrap().push(record_text(Some(r.to_vec())));
    let last = dht_lookup(&b.service, &peer(3), Some(Arc::new(take))).await;
    assert_eq!(record_text(last), text(3, 4300));
    assert_eq!(found.lock().unwrap().last(), Some(&text(3, 4300)));

    port.store(0, SeqCst);
    until("nothing to publish", || async { state(&c).1 == 0 }).await;
    [a, b, c].iter().for_each(|r| close_dht_run(r));
}

#[tokio::test]
async fn a_network_that_grows_quickly() {
    // noon: in the last hour of a day the entry of tomorrow goes out too (DX3)
    let now = Arc::new(AtomicU64::new(u64::from(DAY) * 24 * HOUR + 12 * HOUR));
    let clocked = |n: u8| {
        let now = now.clone();
        DhtServiceOptions {
            now: Some(Arc::new(move || now.load(SeqCst))),
            ..service(n)
        }
    };
    let a = start(clocked(1), publishes(1, vec![]));
    let b = start(clocked(2), publishes(2, start_at(&a, true)));
    let first = || [&a, &b].map(|r| state(r).1);
    until("published", || async { first() == [1, 1] }).await;
    let both = [start_at(&a, true), start_at(&b, true)].concat();
    let c = start(clocked(3), publishes(3, both.clone()));
    let d = start(clocked(4), publishes(4, both));
    let all = || [&a, &b, &c, &d].map(|r| contacts(r));
    until("all know each other", || async { all() == [3; 4] }).await;
    now.fetch_add(DHT_GROWN_MS - 1, SeqCst);
    sleep(200).await;
    assert_eq!(first(), [1, 1], "before a minute");
    now.fetch_add(1, SeqCst);
    until("published again", || async { first() == [3, 3] }).await;
    [a, b, c, d].iter().for_each(|r| close_dht_run(r));
}

#[tokio::test]
async fn the_day_changes() {
    let now = Arc::new(AtomicU64::new(u64::from(DAY) * 24 * HOUR + 22 * HOUR));
    let clocked = |n: u8| {
        let now = now.clone();
        DhtServiceOptions {
            now: Some(Arc::new(move || now.load(SeqCst))),
            ..service(n)
        }
    };
    let half = |n: u8, start: Vec<String>| DhtRunOptions {
        random: Arc::new(|| 0.5),
        ..publishes(n, start)
    };
    let a = start(clocked(1), half(1, vec![]));
    let b = start(clocked(2), half(2, start_at(&a, true)));
    let probe = start_dht(clocked(3)).unwrap();
    let seq = async |day: u32| {
        let key = dht_blind_key(&net_key("dht-test"), &peer(2), day).unwrap();
        let q = DhtQuery::FindValue(dht_target(&key));
        match dht_ask(&probe, &address(&a.service), q)
            .await
            .unwrap()
            .reply
        {
            DhtReply::Found(e) => Some(e.seq),
            _ => None,
        }
    };
    // each of the two keeps the entries of both
    let stored = || [&a, &b].map(|r| dht_run_status(r).service.stored);
    until("published", || async { stored() == [2, 2] }).await;
    assert!(seq(DAY).await.is_some() && seq(DAY + 1).await.is_none());
    now.fetch_add(HOUR, SeqCst); // 23:00: tomorrow's entry waits for its time
    sleep(200).await;
    assert_eq!(stored(), [2, 2], "at 23:00");
    // 23:30, or later if a slow computer has planned it only now, but before midnight
    now.fetch_add(HOUR / 2, SeqCst);
    let midnight = u64::from(DAY + 1) * 24 * HOUR;
    let mut looks = 0;
    while stored() != [4, 4] {
        sleep(20).await;
        looks += 1;
        if looks % 50 == 0 {
            now.fetch_add(60_000, SeqCst);
        }
        assert!(now.load(SeqCst) < midnight, "tomorrow is not out");
    }
    let tomorrow = seq(DAY + 1).await;
    assert!(tomorrow.is_some());
    assert_ne!(tomorrow, seq(DAY).await, "each day has its own seq (DB11)");
    now.store(midnight + 1000, SeqCst);
    assert_eq!(find(&a, 2).await, text(2, 4100), "after midnight");
    now.store(midnight + 50 * 60_000, SeqCst); // 00:50: today's entry has been renewed
    until("renewed", || async {
        seq(DAY + 1).await.is_some_and(|s| Some(s) > tomorrow)
    })
    .await;
    assert_eq!(find(&a, 2).await, text(2, 4100), "at 00:50");
    [a, b].iter().for_each(|r| close_dht_run(r));
    close_dht(&probe);
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir() -> Dir {
    let name = hex::encode(random::<8>());
    let dir = std::env::temp_dir().join(format!("alg-dht-{name}"));
    std::fs::create_dir_all(&dir).unwrap();
    Dir(dir)
}

#[tokio::test]
async fn a_restart_only_with_dht_cache() {
    let dir = temp_dir();
    let cache = dir.0.join("dht.cache");
    let with_cache = |start| DhtRunOptions {
        cache: Some(cache.clone()),
        ..publishes(3, start)
    };
    let a = start(service(1), publishes(1, vec![]));
    let b = start(service(2), publishes(2, start_at(&a, true)));
    let c = start(service(3), with_cache(start_at(&a, true)));
    until("C knows both", || async { contacts(&c) == 2 }).await;
    close_dht_run(&c);
    let in_file = || {
        let list = decode_dht_cache(&std::fs::read(&cache).unwrap()).unwrap();
        let mut ids: Vec<PeerId> = list.into_iter().map(|c| c.peer_id).collect();
        ids.sort_by(|a, b| a.0.cmp(&b.0));
        ids
    };
    let mut both = vec![peer(1), peer(2)];
    both.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(in_file(), both);
    let again = start(service(3), with_cache(vec![]));
    until("ready again", || async { state(&again).0 == DHT_READY }).await;
    assert_eq!(find(&again, 2).await, text(2, 4100));
    close_dht_run(&b);
    assert!(dht_forget_peer(&again, &peer(2)));
    assert_eq!(in_file(), [peer(1)]);
    assert!(!dht_forget_peer(&again, &peer(2)));
    [a, again].iter().for_each(|r| close_dht_run(r));
}

#[tokio::test]
async fn without_a_contact_again_after_5_seconds() {
    let (ms, server) = (
        Arc::new(AtomicU64::new(0)),
        Arc::new(AtomicBool::new(false)),
    );
    let late = start_dht(service(1)).unwrap();
    close_dht(&late);
    let (clock, on) = (ms.clone(), server.clone());
    let s = DhtServiceOptions {
        clock: Some(Arc::new(move || clock.load(SeqCst))),
        timeout: Some(Duration::from_millis(100)),
        server: Arc::new(move || on.load(SeqCst)),
        ..service(2)
    };
    let start_contact = format!("/ip4/127.0.0.1/udp/{}", late.port);
    let b = start(s, publishes(2, vec![start_contact]));
    until("alone", || async { state(&b).0 == DHT_ALONE }).await;
    // the port of the closed service is free as soon as its tasks have ended
    let port = late.port;
    let mut a = None;
    for _ in 0..100 {
        a = start_dht(DhtServiceOptions { port, ..service(1) }).ok();
        if a.is_some() {
            break;
        }
        sleep(20).await;
    }
    let a = a.expect("the port is free again");
    ms.store(4_999, SeqCst);
    sleep(200).await;
    assert_eq!(state(&b).0, DHT_ALONE, "before 5 s");
    ms.store(5_000, SeqCst);
    until("ready", || async { state(&b).0 == DHT_READY }).await;
    sleep(100).await;
    assert_eq!(dht_status(&a).contacts, 0, "a client names itself nowhere");
    server.store(true, SeqCst);
    let known = || async { dht_status(&a).contacts == 1 };
    until("A knows the new server", known).await;
    close_dht_run(&b);
    close_dht(&a);
}

/// Who has lost the others asks its start contacts again, not only the contacts it still has (DX19).
#[tokio::test]
async fn who_has_lost_the_others_asks_its_start_contacts() {
    let ms = Arc::new(AtomicU64::new(0));
    let clock = ms.clone();
    let clocked = |n| DhtServiceOptions {
        clock: Some(Arc::new(move || clock.load(SeqCst))),
        ..service(n)
    };
    // they ask nobody by themselves
    let (a, d) = (
        start_dht(service(1)).unwrap(),
        start_dht(service(2)).unwrap(),
    );
    let at = format!("/ip4/127.0.0.1/udp/{}", a.port);
    let c = start(clocked(3), publishes(3, vec![at]));
    until("C is ready", || async { dht_run_status(&c).published == 1 }).await;
    dht_ask(&c.service, &address(&d), DhtQuery::Ping)
        .await
        .unwrap();
    let contacts = || dht_status(&c.service).contacts;
    until("A stays forgotten", || async {
        dht_forget(&c.service, &peer(1)); // again while what A still has under way makes it known again
        sleep(200).await;
        contacts() == 1
    })
    .await;
    ms.store(4_999, SeqCst);
    sleep(150).await;
    assert_eq!(contacts(), 1, "D knows nobody else");
    ms.store(5_000, SeqCst);
    until("C knows A again", || async { contacts() == 2 }).await;
    close_dht_run(&c);
    [a, d].iter().for_each(|s| close_dht(s));
}

/// With enough contacts it asks the lost ones after an hour, so that two parts of a network meet
/// again.
#[tokio::test]
async fn lost_contacts_are_asked_every_hour() {
    let ms = Arc::new(AtomicU64::new(0));
    let clock = ms.clone();
    let s = DhtServiceOptions {
        clock: Some(Arc::new(move || clock.load(SeqCst))),
        ..service(1)
    };
    let c = start(s, silent(1, vec![]));
    let contacts = || dht_status(&c.service).contacts;
    let mut others = Vec::new();
    for n in 2..=10 {
        let s = start_dht(service(n)).unwrap();
        dht_ask(&c.service, &address(&s), DhtQuery::Ping)
            .await
            .unwrap();
        others.push(s);
    }
    until("ready", || async {
        state(&c).0 == DHT_READY && contacts() == 9
    })
    .await;
    ms.store(600_000, SeqCst); // now dht.cache is written
    sleep(300).await;
    dht_forget(&c.service, &peer(2));
    ms.store(HOUR - 1, SeqCst);
    sleep(150).await;
    assert_eq!(contacts(), 8);
    ms.store(HOUR, SeqCst);
    until("it knows the lost one again", || async { contacts() == 9 }).await;
    close_dht_run(&c);
    others.iter().for_each(|s| close_dht(s));
}

/// An entry that cannot be opened is no fault of the server that keeps it.
#[tokio::test]
async fn a_foreign_entry_is_no_fault_of_the_server() {
    let a = start_dht(service(1)).unwrap();
    let b = start_dht(client(2)).unwrap();
    let (now, k) = (now_ms(), net_key("dht-test"));
    let own = [addr(9, 4100)];
    let e = create_dht_entry(&id_of(9), &k, &own, 3600, now, dht_day(now), &random()).unwrap();
    let target = dht_target(&e.blind_key);
    let r = dht_ask(&b, &address(&a), DhtQuery::Store(e)).await;
    assert_eq!(r.unwrap().reply, DhtReply::Stored("ok"));
    for _ in 0..4 {
        let got = Arc::new(AtomicU64::new(0));
        let n = got.clone();
        let take = Arc::new(move |_: &DhtEntry| {
            n.fetch_add(1, SeqCst);
        });
        assert_eq!(dht_find(&b, &target, Some(take)).await.len(), 1);
        assert_eq!(got.load(SeqCst), 1);
        assert_eq!(dht_lookup(&b, &peer(8), None).await, None);
        assert_eq!(dht_status(&b).contacts, 1, "it stays");
    }
    [a, b].iter().for_each(|s| close_dht(s));
}

#[tokio::test]
async fn a_quiet_bucket_is_asked_after_an_hour() {
    let ms = Arc::new(AtomicU64::new(0));
    let clock = ms.clone();
    let a = start(service(1), publishes(1, vec![]));
    let s = DhtServiceOptions {
        clock: Some(Arc::new(move || clock.load(SeqCst))),
        ..client(2)
    };
    let b = start(s, publishes(2, start_at(&a, true)));
    until("ready", || async { state(&b) == (DHT_READY, 1) }).await;
    sleep(200).await;
    let asked = || dht_run_status(&a).service.inbound;
    let before = asked() + 2;
    ms.store(HOUR - 1, SeqCst);
    // whether A still has its entry; and with one contact it looks for its own ID, the next time
    // after 10 s
    until("asked for its entry and its own ID", || async {
        asked() == before
    })
    .await;
    sleep(200).await;
    assert_eq!(asked(), before, "before an hour");
    ms.store(HOUR, SeqCst);
    until("asked again (DT3)", || async { asked() == before + 1 }).await;
    sleep(200).await;
    assert_eq!(asked(), before + 1, "once");
    [a, b].iter().for_each(|r| close_dht_run(r));
}

#[tokio::test]
async fn unsolicited_requests_of_the_last_hour() {
    let ms = Arc::new(AtomicU64::new(0));
    let clock = ms.clone();
    let a = start_dht(DhtServiceOptions {
        clock: Some(Arc::new(move || clock.load(SeqCst))),
        timeout: Some(Duration::from_millis(50)),
        ..service(1)
    })
    .unwrap();
    let b = start_dht(client(2)).unwrap();
    let ping = async || dht_ask(&b, &address(&a), DhtQuery::Ping).await.unwrap();
    ping().await;
    assert_eq!(dht_status(&a).inbound, 1);
    // whom A has asked itself may come through a firewall
    let r = dht_ask(&a, &address(&b), DhtQuery::Ping).await;
    assert_eq!(r, Err(DhtAskError::Timeout));
    ping().await;
    assert_eq!(dht_status(&a).inbound, 1, "one that was asked");
    ms.store(DHT_SOLICITED_MS, SeqCst);
    ping().await;
    assert_eq!(dht_status(&a).inbound, 2, "later again");
    ms.store(HOUR - 1, SeqCst);
    assert_eq!(dht_status(&a).inbound, 2, "within the hour");
    ms.store(HOUR, SeqCst);
    assert_eq!(dht_status(&a).inbound, 1, "only the last hour");
    [a, b].iter().for_each(|s| close_dht(s));
}

const ROOT: [u8; 32] = [7; 32];

struct Node {
    n: RunningNode,
    port: u16,
    dir: Dir,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
    }
}

/// A port that is free for TCP and for UDP.
fn free_port() -> u16 {
    loop {
        let u = std::net::UdpSocket::bind((LOOP, 0)).unwrap();
        let port = u.local_addr().unwrap().port();
        if std::net::TcpListener::bind((LOOP, port)).is_ok() {
            return port;
        }
    }
}

/// A node on 127.0.0.1 with the same port for TCP and UDP, which is also its published address.
/// It may call `echo` and `admin.` everywhere.
async fn node(n: u8, dht: J) -> Node {
    let (dir, port) = (temp_dir(), free_port());
    let path = dir.0.join("node.json");
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let holder = hex::encode(&peer(n).0);
    let code = format!("holder(hex:{holder}); right(\"echo\"); right_prefix(\"admin.\");");
    let token = Biscuit::builder().code(code.as_str()).unwrap();
    let token = TokenBundle {
        token: token.build(&key).unwrap().to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
    };
    save_held(&held_dir(&path), &token).unwrap();
    std::fs::write(dir.0.join("node.seed"), hex::encode([n; 32]) + "\n").unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let at = format!("/ip4/127.0.0.1/tcp/{port}");
    let cfg = json!({ "v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": [at], "announce": [at], "mdns": false, "local": false, "adminRemote": true,
        "roots": [root_id_text(&root)], "connect": { "lookup": false },
        "limits": { "datalogTimeMs": 1000 }, "dht": dht });
    std::fs::write(&path, cfg.to_string()).unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let opts = RunOptions {
        methods: vec![echo],
        dial_loopback: true,
        dht_test: DhtTest {
            tick: Some(TICK),
            ..Default::default()
        },
        ..Default::default()
    };
    let n = run_node(&path, opts).await.unwrap();
    Node { n, port, dir }
}

async fn looked_up(n: &Node, who: &PeerId) -> String {
    record_text(node_dht_lookup(&n.n, who).await.unwrap())
}

async fn call(from: &Node, to: &Node, name: &str, args: Vec<Value>) -> Result<Value, CallError> {
    node_call(&from.n, &to.n.peer_id, name, args, &Default::default()).await
}

async fn connect(from: &Node, to: &Node) {
    let at = format!("/ip4/127.0.0.1/tcp/{}", to.port);
    let o = ConnectOptions {
        addrs: vec![parse_multiaddr(&at).unwrap()],
        ..Default::default()
    };
    node_connect(&from.n, &to.n.peer_id, &o).await.unwrap();
}

fn field(v: &Value, name: &str) -> Option<Value> {
    let Value::Map(m) = v else {
        panic!("not a map: {v:?}")
    };
    let all = m.iter().find(|(k, _)| *k == Value::Text(name.into()));
    all.map(|(_, v)| v.clone())
}

#[tokio::test]
async fn a_call_only_with_the_peer_id() {
    let a = node(1, json!({ "mode": "server" })).await;
    let start = [format!("/ip4/127.0.0.1/udp/{}", a.port)];
    let client = json!({ "mode": "client", "bootstrap": start });
    let b = node(2, client.clone()).await;
    let c = node(3, client).await;
    assert_ne!(b.n.dht_port, Some(b.port), "a client takes any port");
    until("B and C are published", || async {
        looked_up(&a, &b.n.peer_id).await != "none" && looked_up(&a, &c.n.peer_id).await != "none"
    })
    .await;
    let at = format!("/ip4/127.0.0.1/tcp/{}", b.port);
    let hello = Value::Text("hello".into());
    let r = call(&c, &b, "echo", vec![hello.clone()]).await;
    assert_eq!(r.unwrap(), hello, "DH15");
    assert_eq!(looked_up(&c, &b.n.peer_id).await, at);
    assert_eq!(looked_up(&c, &peer(9)).await, "none");

    let status = call(&c, &a, "admin.status", vec![]).await.unwrap();
    let Some(Value::Map(mut dht)) = field(&status, "dht") else {
        panic!("{status:?}")
    };
    dht.retain(|(k, v)| {
        let inbound = *k == Value::Text("inbound".into());
        assert!(!inbound || *v != Value::Int(0), "no request counted");
        !inbound
    });
    let t = |s: &str| Value::Text(s.into());
    let want = vec![
        (t("mode"), t("server")),
        (t("state"), t("alone")),
        (t("contacts"), Value::Int(0)),
        (t("stored"), Value::Int(3)),
        (t("published"), Value::Int(0)),
        (t("verified"), Value::Null),
        (t("weak-key"), Value::Bool(true)),
    ];
    let sorted = |v: Vec<(Value, Value)>| {
        let mut v: Vec<String> = v.iter().map(|x| format!("{x:?}")).collect();
        v.sort();
        v
    };
    assert_eq!(sorted(dht), sorted(want), "DH19");

    let ask = async |who: Vec<u8>| call(&c, &a, "admin.dht.lookup", vec![Value::Bytes(who)]).await;
    let Value::Bytes(record) = ask(b.n.peer_id.0.clone()).await.unwrap() else {
        panic!("no record")
    };
    assert_eq!(record_text(Some(record)), at);
    assert_eq!(ask(peer(9).0).await.unwrap(), Value::Null);
    assert_eq!(ask(vec![1]).await.unwrap_err().code, CODE_BAD_REQUEST);
    let info = async |of: &Node| call(&c, of, "node.dht.info", vec![]).await.unwrap();
    let want = |port: u16, on| Value::Array(vec![Value::Int(port.into()), Value::Bool(on)]);
    assert_eq!(info(&a).await, want(a.port, true));
    assert_eq!(info(&b).await, want(b.n.dht_port.unwrap(), false));
}

#[tokio::test]
async fn a_connected_server_is_a_start_contact() {
    let a = node(1, json!({ "mode": "server" })).await;
    let b = node(2, json!({ "mode": "server" })).await;
    let c = node(3, json!(true)).await; // reachability unknown: client
    let known = async |of: &Node, by: &Node| {
        let v = call(by, of, "admin.status", vec![]).await.unwrap();
        field(&field(&v, "dht").unwrap(), "contacts").unwrap()
    };
    connect(&b, &a).await;
    // whoever was dialed has the connection from its first message on
    until("A has it too", || async {
        node_conns(&a.n, &b.n.peer_id).len() == 1
    })
    .await;
    until("both have each other (DH17)", || async {
        known(&a, &b).await == Value::Int(1) && known(&b, &a).await == Value::Int(1)
    })
    .await;
    connect(&a, &c).await;
    until("C is in the DHT", || async {
        looked_up(&b, &c.n.peer_id).await != "none"
    })
    .await;

    // access and deletion: the contact in the table and in dht.cache (DH20)
    let admin = async |name: &str| {
        let who = Value::Bytes(a.n.peer_id.0.clone());
        call(&a, &c, name, vec![who]).await.unwrap()
    };
    let export = async || match field(&admin("admin.privacy.export").await, "dht") {
        Some(Value::Array(list)) => list,
        other => panic!("{other:?}"),
    };
    until("C knows A", || async { export().await.len() == 1 }).await;
    let at = Value::Text(format!("127.0.0.1:{}", a.n.dht_port.unwrap()));
    assert_eq!(field(&export().await[0], "address"), Some(at));
    let gone = admin("admin.privacy.delete").await;
    let gone = field(&field(&gone, "deleted").unwrap(), "dht");
    assert_eq!(gone, Some(Value::Int(1)));
    close_node(&c.n);
    assert!(c.dir.0.join("dht.cache").exists(), "B is in it");
}

#[tokio::test]
async fn without_dht_no_methods_and_no_file() {
    let a = node(1, json!(false)).await;
    let b = node(2, json!(true)).await;
    connect(&b, &a).await;
    let status = call(&b, &a, "admin.status", vec![]).await.unwrap();
    assert_eq!((field(&status, "dht"), a.n.dht_port), (None, None));
    let who = Value::Bytes(b.n.peer_id.0.clone());
    for (name, args) in [("node.dht.info", vec![]), ("admin.dht.lookup", vec![who])] {
        let e = call(&b, &a, name, args).await.unwrap_err();
        assert_eq!(e.code, CODE_NOT_FOUND, "{name}");
    }
    let e = node_dht_lookup(&a.n, &b.n.peer_id).await.unwrap_err();
    assert!(e.contains("\"dht\""), "{e}");
    assert!(!a.dir.0.join("dht.cache").exists());
}
