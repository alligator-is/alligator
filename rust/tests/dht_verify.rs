//! `"verify"` of the DHT on 127.0.0.1 (SPEC 2.3, PLANUNG DH14, 4d.5): first services with a check
//! that only this file decides, then whole nodes with tokens. Same cases as
//! js/src/dht-verify.test.ts and go/dht_verify_test.go.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alligator::issue::{create_root, sign_revocation};
use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_conns, node_dht_lookup,
    node_dht_status, run_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};

const LOOP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const DAY_MS: u64 = 86_400_000;

fn id_of(n: u8) -> Identity {
    create_identity(&[n; 32], Profile::Classic).unwrap()
}

fn peer(n: u8) -> PeerId {
    id_of(n).peer_id
}

fn now_ms() -> u64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    d.as_millis() as u64
}

async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

async fn until<F: Future<Output = bool>>(what: &str, ok: impl Fn() -> F) {
    for _ in 0..500 {
        if ok().await {
            return;
        }
        sleep(20).await;
    }
    panic!("not reached: {what}");
}

/// The seeds of these nodes, sorted.
fn names<'a>(peers: impl IntoIterator<Item = &'a PeerId>) -> Vec<u8> {
    let seed = |p: &PeerId| (1..50).find(|n| peer(*n) == *p).unwrap();
    let mut out: Vec<u8> = peers.into_iter().map(seed).collect();
    out.sort();
    out
}

// ---- services ----

/// A network whose rule is a list: who is on it may call `node.dht.join` everywhere.
#[derive(Default)]
struct Net {
    all: Mutex<HashMap<u8, Arc<DhtService>>>,
    allowed: Mutex<HashSet<u8>>,
    /// (at, peer): only there.
    also: Mutex<HashSet<(u8, u8)>>,
    version: AtomicU64,
    calls: Mutex<Vec<(u8, u8)>>,
    until: AtomicU64,
    /// Both clocks go on by this.
    passed: AtomicU64,
}

fn network(allowed: &[u8]) -> Arc<Net> {
    let net = Net::default();
    net.allowed.lock().unwrap().extend(allowed);
    net.until.store(u64::MAX, SeqCst);
    Arc::new(net)
}

impl Drop for Net {
    fn drop(&mut self) {
        self.all.lock().unwrap().values().for_each(|s| close_dht(s));
    }
}

fn may(net: &Net, at: u8, n: u8) -> bool {
    net.allowed.lock().unwrap().contains(&n) || net.also.lock().unwrap().contains(&(at, n))
}

/// Node `n` calls at the node with this peer ID; both hear of it like over a connection.
fn mock_join(net: &Arc<Net>, n: u8, to: &PeerId) -> Result<bool, String> {
    let m = names([to])[0];
    net.calls.lock().unwrap().push((n, m));
    let grant = |at: u8, x: u8| {
        let s = net.all.lock().unwrap().get(&at).cloned();
        let ok = may(net, at, x);
        if let Some(s) = s.filter(|_| ok) {
            let of = Arc::downgrade(net);
            let grant = DhtGrant {
                until: net.until.load(SeqCst),
                holds: Arc::new(move || of.upgrade().is_some_and(|net| may(&net, at, x))),
            };
            dht_grant(&s, &peer(x), grant);
        }
        ok
    };
    if !grant(m, n) {
        return Err("403".into());
    }
    grant(n, m);
    Ok(false)
}

fn service(net: &Arc<Net>, n: u8, verify: bool, server: bool) -> Arc<DhtService> {
    let (a, b, c, d) = (
        Arc::downgrade(net),
        Arc::downgrade(net),
        Arc::downgrade(net),
        Arc::downgrade(net),
    );
    let options = DhtVerifyOptions {
        join: Arc::new(move |node| {
            let r = (a.upgrade()).map_or(Err("closed".into()), |net| {
                mock_join(&net, n, &node.peer_id)
            });
            Box::pin(async move { r })
        }),
        version: Arc::new(move || b.upgrade().map_or(0, |net| net.version.load(SeqCst))),
    };
    let start = Instant::now();
    let start_ms = now_ms();
    let s = start_dht(DhtServiceOptions {
        ips: vec![LOOP],
        server: Arc::new(move || server),
        tcp_port: Some(4100),
        verify: verify.then_some(options),
        limits: DhtGuardLimits {
            requests_per_ip: 1_000_000,
            ..DhtGuardLimits::default()
        },
        now: Some(Arc::new(move || {
            start_ms + c.upgrade().map_or(0, |net| net.passed.load(SeqCst))
        })),
        clock: Some(Arc::new(move || {
            let passed = d.upgrade().map_or(0, |net| net.passed.load(SeqCst));
            start.elapsed().as_millis() as u64 / 1_000_000 + passed
        })),
        ..dht_service_options(id_of(n), b"dht-test".to_vec())
    })
    .unwrap();
    net.all.lock().unwrap().insert(n, s.clone());
    s
}

fn at(s: &DhtService) -> DhtAddress {
    DhtAddress {
        ip: LOOP,
        port: s.port,
        peer_id: Some(s.options.identity.peer_id.clone()),
    }
}

fn contact(s: &DhtService) -> DhtContact {
    DhtContact {
        peer_id: s.options.identity.peer_id.clone(),
        ip: LOOP,
        port: s.port,
    }
}

/// Whom a server names; `by` only asks.
async fn named(by: &Arc<DhtService>, to: &DhtAddress) -> Vec<u8> {
    let a = dht_ask(by, to, DhtQuery::FindNode([9; 32])).await;
    match a.unwrap().reply {
        DhtReply::Nodes(list) => names(list.iter().map(|c| &c.peer_id)),
        r => panic!("{r:?}"),
    }
}

fn entry_of(n: u8) -> DhtEntry {
    let (at, now) = (format!("/ip4/192.0.2.{n}/tcp/4100"), now_ms());
    let addrs = [parse_multiaddr(&at).unwrap()];
    let day = (now / DAY_MS) as u32;
    create_dht_entry(&id_of(n), b"dht-test", &addrs, 3600, now, day, &[1; 12]).unwrap()
}

#[tokio::test]
async fn only_verified_contacts_come_into_the_table_and_into_answers() {
    let net = network(&[1, 2, 3]);
    let [a, b, c] = [1, 2, 3].map(|n| service(&net, n, true, true));
    let open = service(&net, 4, false, true); // no token, asks without checking
    let outside = network(&[]);
    let spy = service(&outside, 6, false, false);
    dht_hint(&a, &contact(&b));
    dht_hint(&c, &contact(&b));
    dht_hint(&open, &contact(&a));
    dht_hint(&open, &contact(&b));
    dht_hint(&a, &contact(&open));
    until("B knows A and C", || async {
        named(&spy, &at(&b)).await == [1, 3]
    })
    .await;
    until("the other one knows A and B", || async {
        dht_status(&open).contacts >= 2
    })
    .await;
    sleep(100).await;
    // 4 has asked B and answered it, but shown no token; it may still ask
    assert_eq!(named(&open, &at(&b)).await, [1, 3]);
    for s in [&a, &c] {
        assert!(!named(&spy, &at(s)).await.contains(&4));
    }
    assert_eq!(dht_status(&b).verified, Some(2));
    assert_eq!(dht_status(&open).verified, None);
    // whoever 4 names is not even asked
    let other = network(&[1, 2, 3]);
    let d = service(&other, 5, true, true);
    let _ = dht_ask(&d, &at(&open), DhtQuery::FindNode([1; 32])).await;
    sleep(50).await;
    assert_eq!(dht_status(&d).contacts, 0);
    assert!(other.calls.lock().unwrap().iter().all(|(_, m)| *m == 4));
    // store stays open for everyone
    let r = dht_ask(&open, &at(&b), DhtQuery::Store(entry_of(4))).await;
    assert_eq!(r.unwrap().reply, DhtReply::Stored("ok"));
}

#[tokio::test]
async fn a_search_checks_whom_it_hears_of() {
    let net = network(&[1, 2, 3, 5]);
    // A and B take the one without a token, as if their rule were another
    net.also.lock().unwrap().extend([(1, 4), (2, 4)]);
    let [a, b, c] = [1, 2, 3].map(|n| service(&net, n, true, true));
    let bad = service(&net, 4, false, true);
    let s = service(&net, 5, true, false);
    let store = DhtQuery::Store(entry_of(9));
    dht_ask(&a, &at(&bad), store.clone()).await.unwrap();
    dht_hint(&a, &contact(&bad));
    dht_hint(&b, &contact(&bad));
    dht_hint(&b, &contact(&c));
    let outside = network(&[]);
    let spy = service(&outside, 6, false, false);
    until("B knows A or C, and 4", || async {
        let n = named(&spy, &at(&b)).await;
        n.contains(&4) && n.contains(&3)
    })
    .await;
    dht_hint(&s, &contact(&b));
    until("contact", || async { dht_status(&s).contacts == 1 }).await;
    assert_eq!(dht_lookup(&s, &peer(9), None).await, None, "only 4 has it");
    assert!(
        net.calls.lock().unwrap().contains(&(5, 4)),
        "it was checked"
    );
    dht_ask(&a, &at(&c), store).await.unwrap();
    assert!(dht_lookup(&s, &peer(9), None).await.is_some(), "now C too");
    let day = (now_ms() / DAY_MS) as u32;
    let key = dht_blind_key(b"dht-test", &peer(9), day).unwrap();
    let found = dht_find(&s, &dht_target(&key), None).await;
    let found = names(found.iter().map(|n| &n.peer_id));
    assert!(!found.is_empty() && !found.contains(&4), "{found:?}");
}

#[tokio::test]
async fn verified_ends_with_the_token_after_a_day_and_with_a_revocation() {
    let net = network(&[1, 2, 3]);
    net.until.store(now_ms() + 3 * DAY_MS, SeqCst);
    let [a, b, c] = [1, 2, 3].map(|n| service(&net, n, true, true));
    dht_hint(&a, &contact(&b));
    dht_hint(&a, &contact(&c));
    until("contacts", || async { dht_status(&a).contacts == 2 }).await;
    net.allowed.lock().unwrap().remove(&2);
    assert_eq!(dht_status(&a).contacts, 2, "nobody has said so yet");
    net.version.fetch_add(1, SeqCst);
    assert_eq!(dht_status(&a).contacts, 1);
    // for the access (13.4)
    let kept = |n: u8| dht_verify_known(&a, &peer(n));
    let in_a_day = (a.options.now.as_ref().unwrap())() + DHT_VERIFIED_MS;
    assert_eq!(kept(2), None);
    let k = kept(3).unwrap().until.unwrap();
    assert!(k.abs_diff(in_a_day) < 1000, "{k} {in_a_day}");
    net.passed.fetch_add(DHT_VERIFIED_MS - 1, SeqCst);
    assert_eq!(dht_status(&a).verified, Some(1));
    net.passed.fetch_add(1, SeqCst);
    assert_eq!(dht_status(&a).verified, Some(0), "after a day");
    let now = (a.options.now.as_ref().unwrap())();
    net.until.store(now + 60_000, SeqCst);
    // a ping under way when the clock jumps is out of date, so it asks until one arrives
    let back = || async {
        dht_hint(&a, &contact(&c));
        dht_status(&a).contacts == 1
    };
    until("again", back).await;
    net.passed.fetch_add(59_999, SeqCst);
    assert_eq!(dht_status(&a).verified, Some(1));
    net.passed.fetch_add(1, SeqCst);
    assert_eq!(dht_status(&a).verified, Some(0), "its token has ended");
    // a deletion (13.4) forgets that it was verified too: the table does not take it without a check
    net.until.fetch_add(60_000, SeqCst);
    until("once more", back).await;
    let (ends, failed) = (Some(net.until.load(SeqCst)), vec![]);
    let want = DhtVerifyKnown {
        until: ends,
        failed,
    };
    assert_eq!(kept(3), Some(want), "its token ends first");
    assert!(dht_forget(&a, &peer(3)));
    assert_eq!(kept(3), None);
    net.calls.lock().unwrap().clear();
    dht_hint(&a, &contact(&c));
    until("after a new check", || async {
        dht_status(&a).contacts == 1
    })
    .await;
    assert_eq!(*net.calls.lock().unwrap(), [(1, 3)]);
}

#[tokio::test]
async fn a_check_that_fails_waits_a_minute() {
    let net = network(&[1]);
    let a = service(&net, 1, true, false);
    let b = service(&net, 2, true, true);
    let calls = || net.calls.lock().unwrap().len();
    dht_hint(&a, &contact(&b));
    until("the check is over", || async { calls() == 1 }).await;
    sleep(1200).await; // until the other side can no longer call back
    net.allowed.lock().unwrap().insert(2);
    dht_hint(&a, &contact(&b));
    sleep(100).await;
    assert_eq!((calls(), dht_status(&a).contacts), (1, 0), "pauses");
    let known = dht_verify_known(&a, &peer(2)).unwrap(); // for the access (13.4)
    let ports: Vec<u16> = known.failed.iter().map(|f| f.port()).collect();
    assert_eq!((known.until, ports), (None, vec![b.port]));
    net.passed.fetch_add(60_000, SeqCst);
    dht_hint(&a, &contact(&b));
    until("after a minute", || async { dht_status(&a).contacts == 1 }).await;
    // the other side shows its token itself: then it is asked at once
    net.allowed.lock().unwrap().remove(&2);
    net.version.fetch_add(1, SeqCst);
    assert_eq!(dht_status(&a).contacts, 0);
    dht_hint(&a, &contact(&b));
    until("the third check", || async { calls() == 3 }).await;
    sleep(1200).await;
    let grant = DhtGrant {
        until: u64::MAX,
        holds: Arc::new(|| true),
    };
    dht_grant(&a, &peer(2), grant);
    until("asked again", || async { dht_status(&a).contacts == 1 }).await;
    assert_eq!(calls(), 3);
}

// ---- nodes ----

const ROOT: [u8; 32] = [7; 32];
const JOIN: &str = "right_prefix(\"node.dht.\");";

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Node {
    n: RunningNode,
    token: Vec<u8>,
    _dir: Dir,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
    }
}

/// A node on 127.0.0.1 with one token of the root all of them trust.
async fn node(n: u8, dht: J, code: &str) -> Node {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).unwrap();
    let dir = Dir(std::env::temp_dir().join(format!("al-dht-verify-{}", hex::encode(b))));
    std::fs::create_dir_all(&dir.0).unwrap();
    let path = dir.0.join("node.json");
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let holder = hex::encode(&peer(n).0);
    let code = format!("holder(hex:{holder}); right(\"echo\"); {code}");
    let token = Biscuit::builder().code(code.as_str()).unwrap();
    let token = token.build(&key).unwrap().to_vec().unwrap();
    let bundle = TokenBundle {
        token: token.clone(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    };
    save_held(&held_dir(&path), &bundle).unwrap();
    std::fs::write(dir.0.join("node.seed"), hex::encode([n; 32]) + "\n").unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let cfg = json!({ "v": 1, "seed": "node.seed", "appKey": "verify", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "announce": [format!("/ip4/192.0.2.{n}/tcp/4100")],
        "mdns": false, "local": false, "roots": [root_id_text(&root)],
        "connect": { "lookup": false }, "dht": dht,
        "limits": { "datalogTimeMs": 1000, "dhtRequestsPerIp": 10_000, "dialsPerIp": 1000,
            "connectionsPerIp": 1000, "handshakeRate": 1000 } });
    std::fs::write(&path, cfg.to_string()).unwrap();
    let opts = RunOptions {
        dial_loopback: true,
        dht_test: DhtTest {
            tick: Some(Duration::from_millis(50)),
            ..Default::default()
        },
        ..Default::default()
    };
    let n = run_node(&path, opts).await.unwrap();
    Node {
        n,
        token,
        _dir: dir,
    }
}

fn server(start: &[&Node]) -> J {
    let udp = |m: &&Node| format!("/ip4/127.0.0.1/udp/{}", m.n.dht_port.unwrap());
    let at: Vec<String> = start.iter().map(udp).collect();
    json!({ "mode": "server", "verify": true, "bootstrap": at })
}

fn contacts(m: &Node) -> usize {
    node_dht_status(&m.n).unwrap().service.contacts
}

async fn found(m: &Node, n: u8) -> bool {
    let r = node_dht_lookup(&m.n, &peer(n)).await;
    r.unwrap().is_some()
}

async fn connect(from: &Node, to: &Node) -> RpcConn {
    let port = to.n.addresses[0].rsplit(':').next().unwrap();
    let o = ConnectOptions {
        addrs: vec![parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()],
        ..Default::default()
    };
    node_connect(&from.n, &to.n.peer_id, &o).await.unwrap()
}

async fn join(from: &Node, to: &Node, args: Vec<Value>) -> Result<Value, u64> {
    let o = ConnectOptions::default();
    let r = node_call(&from.n, &to.n.peer_id, DHT_JOIN, args, &o).await;
    r.map_err(|e| e.code)
}

#[tokio::test]
async fn nodes_with_a_token_find_each_other() {
    let a = node(1, server(&[]), JOIN).await;
    let b = node(2, server(&[&a]), JOIN).await;
    let c = node(3, server(&[&a]), JOIN).await;
    let _bad = node(4, server(&[&a, &b]), "right_prefix(\"other.\");").await;
    let three = [&a, &b, &c];
    until("the three know each other", || async {
        three.iter().all(|m| contacts(m) == 2)
    })
    .await;
    let mut dht = server(&[&a, &b]);
    dht["verify"] = json!(false);
    let open = node(5, dht, "").await;
    until("all are published", || async {
        found(&c, 1).await && found(&c, 2).await && found(&c, 3).await && found(&c, 5).await
    })
    .await;
    until("the open one knows them", || async { contacts(&open) >= 3 }).await;
    sleep(300).await;
    let verified = |m: &Node| node_dht_status(&m.n).unwrap().service.verified;
    assert_eq!((verified(&a), verified(&open)), (Some(2), None));
    // 4 may know the others, but nobody knows 4: ask the three
    let spy = start_dht(DhtServiceOptions {
        ips: vec![LOOP],
        server: Arc::new(|| false),
        ..dht_service_options(id_of(9), net_key("verify"))
    })
    .unwrap();
    for (m, want) in three.into_iter().zip([[2, 3], [1, 3], [1, 2]]) {
        let to = DhtAddress {
            ip: LOOP,
            port: m.n.dht_port.unwrap(),
            peer_id: None,
        };
        assert_eq!(named(&spy, &to).await, want);
    }
    close_dht(&spy);
    assert!(found(&open, 2).await, "a node without verify may still ask");
}

#[tokio::test]
async fn two_that_check_each_other_at_once_do_not_block() {
    let (a, b) = (
        node(1, server(&[]), JOIN).await,
        node(2, server(&[]), JOIN).await,
    );
    let conn = connect(&a, &b).await;
    until("B has the connection", || async {
        !node_conns(&b.n, &a.n.peer_id).is_empty()
    })
    .await;
    let t0 = Instant::now();
    let all = tokio::join!(
        join(&a, &b, vec![]),
        join(&b, &a, vec![]),
        join(&a, &b, vec![])
    );
    assert_eq!(all, (Ok(Value::Null), Ok(Value::Null), Ok(Value::Null)));
    assert!(t0.elapsed() < Duration::from_secs(2), "{:?}", t0.elapsed());
    assert!(!rpc_closed(&conn));
    until("in both tables", || async {
        contacts(&a) == 1 && contacts(&b) == 1
    })
    .await;
}

#[tokio::test]
async fn only_with_the_right_and_with_verify() {
    let a = node(1, server(&[]), JOIN).await;
    let b = node(2, json!({ "mode": "server" }), JOIN).await; // has the right, but verify is off
    let c = node(3, json!(false), "right_prefix(\"admin.\");").await;
    connect(&b, &a).await;
    connect(&c, &a).await;
    connect(&c, &b).await;
    assert_eq!(join(&c, &a, vec![]).await, Err(CODE_FORBIDDEN));
    assert_eq!(join(&c, &b, vec![]).await, Err(CODE_NOT_FOUND));
    let one = vec![Value::Int(1)];
    assert_eq!(join(&b, &a, one).await, Err(CODE_BAD_REQUEST));
    // calling back finds no method, that changes nothing
    assert_eq!(join(&b, &a, vec![]).await, Ok(Value::Null));
    until(
        "B is a contact of A, and as before without verify",
        || async { contacts(&a) == 1 && contacts(&b) == 1 },
    )
    .await;
}

#[tokio::test]
async fn a_revocation_ends_it_at_once_an_expired_token_too() {
    let a = node(1, server(&[]), JOIN).await;
    let b = node(2, server(&[&a]), JOIN).await;
    let soon = now_ms() / 1000 + 6;
    let ends = format!(
        "{JOIN} check if time($t), $t < {};",
        datalog_time(soon as i64)
    );
    let c = node(3, server(&[&a, &b]), &ends).await;
    until("A knows both", || async { contacts(&a) == 2 }).await;
    let admin = node(4, json!(false), "right_prefix(\"admin.\");").await;
    connect(&admin, &a).await;
    let exported = async |of: &Node| {
        let (args, o) = (
            vec![Value::Bytes(of.n.peer_id.0.clone())],
            ConnectOptions::default(),
        );
        let r = node_call(&admin.n, &a.n.peer_id, "admin.privacy.export", args, &o);
        let Value::Map(list) = r.await.unwrap() else {
            panic!("no map")
        };
        let mut found = list
            .into_iter()
            .filter(|(k, _)| *k == Value::Text("dht-verify".into()));
        found.next().unwrap().1
    };
    let ends = Value::Map(vec![
        (
            Value::Text("until".into()),
            Value::Int((soon * 1000).into()),
        ),
        (Value::Text("failed".into()), Value::Array(vec![])),
    ]);
    let (got, want) = (exported(&c).await, Value::Array(vec![ends]));
    assert_eq!(encode_value(&got).unwrap(), encode_value(&want).unwrap());
    assert_eq!(exported(&admin).await, Value::Array(vec![]));
    let root = create_root(&ROOT, Profile::Classic).unwrap();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let token = Biscuit::from(&b.token, key.public()).unwrap();
    let id = &token.revocation_identifiers()[0];
    let entry = sign_revocation(&root, 1, id, 0).unwrap();
    let args = vec![Value::Bytes(entry)];
    let o = ConnectOptions::default();
    let r = node_call(&admin.n, &a.n.peer_id, "admin.revocations.put", args, &o);
    r.await.unwrap();
    assert_eq!(contacts(&a), 1, "at once");
    while contacts(&a) > 0 {
        assert!(now_ms() < (soon + 2) * 1000, "its token has ended");
        sleep(20).await;
    }
    assert!(now_ms() >= soon * 1000, "not before its token ended");
    until("no longer at B either", || async { contacts(&b) == 1 }).await;
    sleep(300).await;
    assert_eq!((contacts(&a), contacts(&b)), (0, 1), "nobody comes back");
}
