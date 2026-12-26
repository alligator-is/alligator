//! The own DHT while the network key changes (SPEC 2.4, 2.6): two keys on one UDP port, the way from
//! the old to the new one, and what somebody finds who knows only the old key. Same cases in
//! js/src/dht-switch.test.ts and go/dht_switch_test.go.

use std::collections::HashSet;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alligator::issue::create_root;
use alligator::run::{
    RunOptions, RunningNode, close_node, node_dht_lookup, node_dht_status, run_node,
};
use alligator::*;
use serde_json::json;

const LOOP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const TICK: Duration = Duration::from_millis(50);
const TIMEOUT: Duration = Duration::from_millis(300);
const MIN: u64 = 60_000;

fn one() -> Vec<u8> {
    net_key("one")
}

fn two() -> Vec<u8> {
    net_key("two")
}

fn peer(n: u8) -> PeerId {
    create_identity(&[n; 32], Profile::Classic).unwrap().peer_id
}

fn real_now() -> u64 {
    now_ms() as u64
}

async fn until<F: Future<Output = bool>>(what: &str, ok: impl Fn() -> F) {
    let end = tokio::time::Instant::now() + Duration::from_secs(20);
    while !ok().await {
        let late = tokio::time::Instant::now() > end;
        assert!(!late, "not reached: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir(name: &str) -> Dir {
    let id = std::process::id();
    let dir = std::env::temp_dir().join(format!("alligator-switch-{name}-{id}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    Dir(dir)
}

fn options(n: u8, k_net: Vec<u8>) -> DhtServiceOptions {
    let id = create_identity(&[n; 32], Profile::Classic).unwrap();
    DhtServiceOptions {
        ips: vec![LOOP],
        tcp_port: Some(4100),
        limits: DhtGuardLimits {
            requests_per_ip: 1_000_000,
            stores_per_ip: 1_000_000,
            ..DhtGuardLimits::default()
        },
        timeout: Some(TIMEOUT),
        ..dht_service_options(id, k_net)
    }
}

fn service(n: u8, k_net: Vec<u8>) -> Arc<DhtService> {
    start_dht(options(n, k_net)).unwrap()
}

fn client(n: u8, k_net: Vec<u8>, now: Option<Clock>) -> Arc<DhtService> {
    start_dht(DhtServiceOptions {
        server: Arc::new(|| false),
        now,
        ..options(n, k_net)
    })
    .unwrap()
}

fn at(n: u8, port: u16) -> DhtAddress {
    DhtAddress {
        ip: LOOP,
        port,
        peer_id: Some(peer(n)),
    }
}

async fn ping(s: &Arc<DhtService>, n: u8, port: u16) -> Result<(), DhtAskError> {
    let answer = dht_ask(s, &at(n, port), DhtQuery::Ping).await;
    answer.map(|_| ())
}

/// The contacts that node `n` at this port names under the key of `s`.
async fn named(s: &Arc<DhtService>, n: u8, port: u16) -> Vec<PeerId> {
    let answer = dht_ask(s, &at(n, port), DhtQuery::FindNode([7; 32])).await;
    match answer.unwrap().reply {
        DhtReply::Nodes(list) => list.into_iter().map(|c| c.peer_id).collect(),
        r => panic!("{r:?}"),
    }
}

/// Each packet reaches the service of its key; the last one closes the socket.
#[tokio::test]
async fn two_keys_on_one_port() {
    let a = service(1, one());
    let b = start_dht_beside(&a, two()).unwrap();
    let (x, y, z) = (
        service(2, one()),
        service(3, two()),
        service(4, net_key("three")),
    );
    assert_eq!(a.port, b.port);
    let silent = Err(DhtAskError::Timeout);
    assert_eq!(ping(&x, 1, a.port).await, Ok(()));
    assert_eq!(ping(&y, 1, b.port).await, Ok(()));
    assert_eq!(ping(&z, 1, a.port).await, silent);
    assert_eq!(ping(&a, 2, x.port).await, Ok(()));
    assert_eq!(ping(&b, 3, y.port).await, Ok(()));
    assert_eq!(ping(&a, 3, y.port).await, silent);
    // a server that has asked is a contact only under its key
    let (left, right) = (client(8, one(), None), client(9, two(), None));
    assert_eq!(named(&left, 1, a.port).await, [peer(2)]);
    assert_eq!(named(&right, 1, a.port).await, [peer(3)]);
    close_dht(&a);
    assert_eq!(ping(&x, 1, a.port).await, silent);
    assert_eq!(ping(&y, 1, b.port).await, Ok(()));
    let e = start_dht_beside(&a, one()).err();
    assert_eq!(e, Some(DhtAskError::Closed));
    close_dht(&b);
    assert_eq!(ping(&y, 1, b.port).await, silent);
    // the port is free again; the tasks let go of the socket a moment later
    until("the port is free", async || {
        let again = start_dht(DhtServiceOptions {
            port: b.port,
            ..options(1, one())
        });
        again.map(|s| close_dht(&s)).is_ok()
    })
    .await;
    [x, y, z, left, right].iter().for_each(|s| close_dht(s));
}

/// A node with its network keys, which the test changes.
struct Switching {
    d: Arc<NodeDht>,
    keys: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Drop for Switching {
    fn drop(&mut self) {
        close_node_dht(&self.d);
    }
}

impl Switching {
    fn set(&self, keys: &[Vec<u8>]) {
        *self.keys.lock().unwrap() = keys.to_vec();
    }

    fn last(&self) -> Arc<DhtRun> {
        dht_runs(&self.d).last().unwrap().clone()
    }

    fn active_key(&self) -> Vec<u8> {
        active_dht(&self.d).service.options.k_net.clone()
    }

    /// Has the last run this many contacts, and has it published?
    fn ready(&self, contacts: usize) -> bool {
        let s = dht_run_status(&self.last());
        s.service.contacts >= contacts && s.published > 0
    }
}

fn switching(n: u8, bootstrap: Vec<String>, cache: PathBuf) -> Switching {
    let keys = Arc::new(Mutex::new(vec![one()]));
    let own = vec![parse_multiaddr(&format!("/ip4/192.0.2.{n}/tcp/4100")).unwrap()];
    let options = DhtRunOptions {
        bootstrap,
        cache: Some(cache),
        tick: Some(TICK),
        ..dht_run_options(Arc::new(move || own.clone()))
    };
    let of = keys.clone();
    let k_nets: NetKeys = Arc::new(move || of.lock().unwrap().clone());
    let d = start_node_dht_runs(service(n, one()), options, k_nets, TICK);
    Switching { d, keys }
}

async fn find(s: &Arc<DhtService>, n: u8) -> Option<String> {
    let rec = dht_lookup(s, &peer(n), None).await?;
    let addrs = parse_address_record(&rec).unwrap().addrs;
    let texts: Vec<String> = addrs.iter().map(|a| multiaddr_text(a).unwrap()).collect();
    Some(texts.join(","))
}

fn found(n: u8) -> Option<String> {
    Some(format!("/ip4/192.0.2.{n}/tcp/4100"))
}

/// Also one that hears of it later.
#[tokio::test]
async fn the_servers_move_to_the_new_key_without_a_new_start_contact() {
    let dir = temp_dir("move");
    let start = |n: u8, bootstrap| switching(n, bootstrap, dir.0.join(format!("{n}.cache")));
    let a = start(1, vec![]);
    let first = vec![format!(
        "/ip4/127.0.0.1/udp/{}",
        active_dht(&a.d).service.port
    )];
    let mut all = vec![a];
    all.extend([2, 3, 4].map(|n| start(n, first.clone())));
    let a = &all[0];
    let everybody = |ok: fn(&Switching) -> bool| all.iter().all(ok);
    until("all know each other", async || everybody(|d| d.ready(3))).await;
    // an hour before the switch: 1 to 3 have the new key, 4 not yet
    all[..3].iter().for_each(|d| d.set(&[one(), two()]));
    until("three under the new key", async || {
        let moved = |d: &Switching| dht_runs(&d.d).len() == 2 && d.ready(2);
        all[..3].iter().all(moved)
    })
    .await;
    assert_eq!(a.active_key(), one());
    let ports: HashSet<u16> = dht_services(&a.d).iter().map(|s| s.port).collect();
    assert_eq!(ports.len(), 1);
    let next = a.last().service.clone();
    assert_eq!(find(&next, 3).await, found(3));
    assert_eq!(find(&next, 4).await, None);
    assert_eq!(find(&active_dht(&a.d).service, 4).await, found(4));
    all[3].set(&[one(), two()]);
    until("4 under the new key", async || {
        dht_runs(&all[3].d).len() == 2 && all[3].ready(3)
    })
    .await;
    // the switch, then five minutes later the end of the old key
    all.iter().for_each(|d| d.set(&[two(), one()]));
    until("the new one applies", async || {
        everybody(|d| d.active_key() == two())
    })
    .await;
    assert!(everybody(|d| dht_runs(&d.d).len() == 2));
    let old = a.last().service.clone();
    all.iter().for_each(|d| d.set(&[two()]));
    until("the old one is over", async || {
        everybody(|d| dht_runs(&d.d).len() == 1)
    })
    .await;
    let closed = start_dht_beside(&old, one()).err();
    assert_eq!(closed, Some(DhtAskError::Closed));
    let last = active_dht(&all[3].d).service.clone();
    assert_eq!(find(&last, 2).await, found(2));
    // somebody with only the old key, who knows the address of a server
    let left = client(9, one(), None);
    let port = active_dht(&a.d).service.port;
    assert_eq!(ping(&left, 1, port).await, Err(DhtAskError::Timeout));
    assert_eq!(find(&left, 2).await, None);
    close_dht(&left);
}

/// A peer is shown and forgotten under both.
#[tokio::test]
async fn the_cache_holds_the_contacts_of_the_key_that_applies() {
    let dir = temp_dir("cache");
    let cache = dir.0.join(DHT_CACHE_FILE);
    let s = service(1, one());
    let keys = Arc::new(Mutex::new(vec![one()]));
    let options = DhtRunOptions {
        cache: Some(cache.clone()),
        tick: Some(TICK),
        ..dht_run_options(Arc::new(Vec::new))
    };
    let of = keys.clone();
    let k_nets: NetKeys = Arc::new(move || of.lock().unwrap().clone());
    let d = start_node_dht_runs(s.clone(), options, k_nets, Duration::from_secs(60));
    let (x, y) = (service(2, one()), service(3, two()));
    assert_eq!(ping(&s, 2, x.port).await, Ok(()));
    let started = Arc::new(Mutex::new(Vec::new()));
    let ports = started.clone();
    let hook = move |r: &Arc<DhtRun>| ports.lock().unwrap().push(r.service.port);
    assert!(d.started.set(Box::new(hook)).is_ok());
    *keys.lock().unwrap() = vec![one(), two()];
    switch_dht(&d);
    assert_eq!(*started.lock().unwrap(), [s.port]);
    let next = dht_runs(&d)[1].service.clone();
    assert_eq!(ping(&next, 3, y.port).await, Ok(()));
    let shown = node_dht_peer(&d, &peer(3)).0;
    assert_eq!(shown.map(|c| c.port), Some(y.port));
    *keys.lock().unwrap() = vec![two()];
    switch_dht(&d);
    assert!(!cache.exists(), "the old one writes nothing at its end");
    let known = node_dht_forget(&d, &peer(2));
    assert!(known, "from the start contacts of the new one");
    assert!(!node_dht_forget(&d, &peer(2)));
    close_node_dht(&d);
    let kept = load_dht_cache(&cache, real_now());
    let kept: Vec<_> = kept.into_iter().map(|c| c.peer_id).collect();
    assert_eq!(kept, [peer(3)]);
    [x, y].iter().for_each(|s| close_dht(s));
}

struct Node {
    n: RunningNode,
    _dir: Dir,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
    }
}

impl Node {
    async fn finds(&self, n: u8) -> bool {
        node_dht_lookup(&self.n, &peer(n)).await.unwrap().is_some()
    }
}

/// `ring`: what the node knows of the renewals; `ahead`: how far its clock is ahead.
async fn node(
    n: u8,
    ring: Option<&KeyRing>,
    bootstrap: &[String],
    mode: &str,
    ahead: &Arc<AtomicU64>,
) -> Node {
    let dir = temp_dir(&format!("node{n}"));
    std::fs::write(dir.0.join("node.seed"), format!("{n:02x}").repeat(32)).unwrap();
    let c = json!({"v": 1, "seed": "node.seed", "appKey": "one", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "announce": [format!("/ip4/127.0.0.1/tcp/{}", 4100 + u16::from(n))],
        "mdns": false, "local": false, "roots": [], "connect": {"lookup": false},
        "dht": {"mode": mode, "bootstrap": bootstrap, "port": null}});
    let path = dir.0.join("node.json");
    std::fs::write(&path, c.to_string()).unwrap();
    if let Some(r) = ring {
        save_key_ring(&dir.0.join(RENEWALS_FILE), r).unwrap();
    }
    let ahead = ahead.clone();
    let options = RunOptions {
        dial_loopback: true,
        now: Some(Arc::new(move || real_now() + ahead.load(SeqCst))),
        dht_test: DhtTest {
            tick: Some(TICK),
            timeout: Some(TIMEOUT),
            ..Default::default()
        },
        ..Default::default()
    };
    Node {
        n: run_node(&path, options).await.unwrap(),
        _dir: dir,
    }
}

/// Who missed it does not.
#[tokio::test]
async fn running_nodes_find_each_other_before_at_and_after_the_switch() {
    let real = real_now();
    let from = real + 90 * MIN;
    let (ahead, others) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let root = create_root(&[90; 32], Profile::Classic).unwrap();
    let mut ring = create_key_ring("one");
    let (entry, key) = make_renewal(
        &ring,
        &RenewalSigner::Root(&root),
        from - RENEWAL_SPREAD_MS,
        &RenewalChange::default(),
        Some("two".into()),
    )
    .unwrap();
    let r = take_renewal(&mut ring, &entry, &[key], real, |_, _| {
        Some(Default::default())
    });
    assert_eq!(r, TakeResult::Ok);
    let ring = Some(&ring);
    let a = node(1, ring, &[], "server", &ahead).await;
    let port = a.n.dht_port.unwrap();
    let at = [format!("/ip4/127.0.0.1/udp/{port}")];
    let b = node(2, ring, &at, "server", &others).await;
    let c = node(3, ring, &at, "client", &others).await;
    // as a server it would still have the old entries itself for an hour
    let missed = node(4, None, &at, "client", &others).await;
    until("everyone under the old key", async || {
        c.finds(2).await && b.finds(3).await && c.finds(4).await && missed.finds(2).await
    })
    .await;
    assert!(node_dht_status(&a.n).unwrap().service.server);
    // Half an hour before the switch. Somebody who only knows the new key looks whether they are
    // there: first the server, so that the first try of the others does not go to nobody and is
    // repeated only after a minute.
    ahead.store(60 * MIN, SeqCst);
    let of = ahead.clone();
    let clock: Clock = Arc::new(move || real_now() + of.load(SeqCst));
    let fresh = client(9, two(), Some(clock));
    until("the server under the new key", async || {
        ping(&fresh, 1, port).await.is_ok()
    })
    .await;
    others.store(60 * MIN, SeqCst);
    let new = async |n: u8| dht_lookup(&fresh, &peer(n), None).await.is_some();
    until("the others under the new key", async || {
        new(2).await && new(3).await
    })
    .await;
    assert!(!new(4).await);
    // their clocks jumped by an hour: an entry may be over until its owner looks at the clock
    until("still everyone under the old key", async || {
        missed.finds(2).await && c.finds(4).await
    })
    .await;
    let jump = |ms: u64| {
        ahead.store(ms, SeqCst);
        others.store(ms, SeqCst);
    };
    jump(91 * MIN);
    until("right after the switch", async || !c.finds(4).await).await;
    assert!(c.finds(2).await && b.finds(3).await);
    jump(96 * MIN);
    until("the old key is over", async || !missed.finds(2).await).await;
    assert!(c.finds(2).await && b.finds(3).await);
    close_dht(&fresh);
}
