//! Network change (step 4f.7, PLANUNG VM14): the rules of the watch, and what a node does on a
//! change with an injected list of interfaces.

use alligator::run::{
    MdnsTest, RunOptions, RunningNode, close_node, node_connect, node_conns, node_dial, run_node,
    stop_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

static ROOT: [u8; 32] = [7; 32];
const S: u64 = 1000;

fn peer_of(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

/// A token for `holder` with `echo` and `rights`.
fn token(holder: u8, rights: &[&str]) -> TokenBundle {
    let h: String = peer_of(holder)
        .0
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let code: String = ["echo"]
        .iter()
        .chain(rights)
        .map(|r| format!("right(\"{r}\"); "))
        .collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); {code}").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

struct Node {
    n: RunningNode,
    dir: PathBuf,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A node with seed byte `own`; `json` adds keys to the default node.json.
async fn node(name: &str, own: u8, json: J, rights: &[&str], opts: RunOptions) -> Node {
    let dir = std::env::temp_dir().join(format!("alg-net-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    save_held(&held_dir(&dir.join("node.json")), &token(own, rights)).unwrap();
    std::fs::write(
        dir.join("node.seed"),
        format!("{}\n", format!("{own:02x}").repeat(32)),
    )
    .unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let mut cfg = json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "roots": [root_id_text(&root)], "limits": {"datalogTimeMs": 1000}});
    for (k, v) in json.as_object().unwrap() {
        cfg[k] = v.clone();
    }
    std::fs::write(dir.join("node.json"), cfg.to_string()).unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods: vec![echo],
            ..opts
        },
    )
    .await
    .unwrap();
    Node { n, dir }
}

fn port(n: &RunningNode) -> u16 {
    n.addresses[0].rsplit(':').next().unwrap().parse().unwrap()
}

fn ticket(n: &RunningNode) -> String {
    ticket_text(&Ticket {
        peer_id: n.peer_id.clone(),
        addrs: vec![parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{}", port(n))).unwrap()],
        static_ek: None,
    })
    .unwrap()
}

/// As `ticket`, for a node that listens on WebSocket.
fn ws_ticket(n: &RunningNode) -> String {
    let url = n.web_sockets[0].trim_end_matches('/');
    let port = url.rsplit(':').next().unwrap();
    let addr = format!("/ip4/127.0.0.1/tcp/{port}/ws");
    ticket_text(&Ticket {
        peer_id: n.peer_id.clone(),
        addrs: vec![parse_multiaddr(&addr).unwrap()],
        static_ek: None,
    })
    .unwrap()
}

/// The open connection of `n` to `peer` that does not go away.
fn live(n: &RunningNode, peer: &PeerId) -> Option<RpcConn> {
    node_conns(n, peer)
        .into_iter()
        .find(|c| !rpc_closed(c) && !going_away(c))
}

async fn until(what: &str, cond: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_millis(8000);
    while !cond() {
        assert!(Instant::now() < end, "{what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn strs(l: &[&str]) -> Vec<String> {
    l.iter().map(|s| s.to_string()).collect()
}

type Ifs = Arc<Mutex<Vec<String>>>;
type Changes = Arc<Mutex<Vec<Vec<String>>>>;

/// Run options with an injected list of interfaces, read every 20 ms, and the changes acted on.
fn watched(ifs: &Ifs, changes: &Changes) -> RunOptions {
    let (i, c) = (ifs.clone(), changes.clone());
    RunOptions {
        interfaces: Some(Arc::new(move || i.lock().unwrap().clone())),
        net_tick: Some(Duration::from_millis(20)),
        on_net_change: Some(Arc::new(move |p| c.lock().unwrap().push(p))),
        ..RunOptions::default()
    }
}

fn read(w: &mut NetWatch, now: &mut u64, l: &[String], dt: u64) -> bool {
    *now += dt;
    net_check(w, l, *now)
}

#[test]
fn watch_order_flap_hold_off_and_lost_connections() {
    let a = strs(&["192.0.2.1", "2001:db8::1"]);
    let b = strs(&["198.51.100.7"]);
    let mut w = create_net_watch(&a);
    let mut now = 1_000_000u64;
    let t = 30 * S;
    // another order of the same addresses is no change
    let rev: Vec<String> = a.iter().rev().cloned().collect();
    assert!(!read(&mut w, &mut now, &rev, t));
    // a flap: read once, back at the next read: nothing
    assert!(!read(&mut w, &mut now, &b, t));
    assert!(!read(&mut w, &mut now, &a, t));
    assert!(!read(&mut w, &mut now, &a, t));
    // a change counts once it is still there at the next read
    assert!(!read(&mut w, &mut now, &b, t));
    assert!(read(&mut w, &mut now, &b, t));
    assert_eq!(w.hold, NET_HOLD_MIN);
    assert!(!read(&mut w, &mut now, &b, t), "acted on once");
    // another change within the hold-off waits for it, then counts once; the hold-off doubles
    assert!(!read(&mut w, &mut now, &a, 10 * S));
    assert!(!read(&mut w, &mut now, &a, 10 * S), "within 60 s");
    assert!(read(&mut w, &mut now, &a, 40 * S));
    assert_eq!(w.hold, 2 * NET_HOLD_MIN);
    // a list that changes every 2.5 min for 6 h: no chain, the hold-off grows to 30 min
    let mut acts = 0;
    for i in 0..720 {
        let l = if (i / 5) % 2 == 1 { &a } else { &b };
        if read(&mut w, &mut now, l, t) {
            acts += 1;
        }
    }
    assert_eq!(w.hold, NET_HOLD_MAX, "at most 30 min");
    assert!(acts <= 16, "{acts} changes acted on in 6 h, of 144");
    // quiet for the hold-off and 30 min more: back to 60 s
    let other = if same_addrs(&w.last, &a) { &b } else { &a };
    let last = w.last.clone();
    let quiet = 2 * NET_HOLD_MAX.as_millis() as u64;
    assert!(!read(&mut w, &mut now, &last, quiet));
    assert!(!read(&mut w, &mut now, other, t));
    assert!(read(&mut w, &mut now, other, t));
    assert_eq!(w.hold, NET_HOLD_MIN);
    // lost connections: all of at least two within 5 s count at once, without a second read
    let mut v = create_net_watch(&a);
    assert!(!net_lost(&mut v, now, 0), "one alone says nothing");
    assert!(!net_lost(&mut v, now + 6 * S, 1), "one of two");
    assert!(!net_lost(&mut v, now + 12 * S, 0), "6 s apart");
    assert!(
        net_lost(&mut v, now + 13 * S, 0),
        "two within 5 s, none open"
    );
    assert!(net_check(&mut v, &a, now + 13 * S));
}

#[test]
fn interface_addrs_sorted_without_loopback() {
    let l = interface_addrs().unwrap();
    assert_eq!(l, norm_addrs(&l));
    for a in &l {
        let ip: std::net::IpAddr = a.parse().unwrap();
        assert!(!ip.is_loopback() && !ip.is_unspecified(), "{a}");
    }
}

/// What a node announces: every address the watch reads, so also those of a second interface (OF8).
#[test]
fn local_ips_of_all_interfaces() {
    let text = |b: Vec<u8>| -> std::net::IpAddr {
        match b.len() {
            4 => <[u8; 4]>::try_from(b).unwrap().into(),
            _ => <[u8; 16]>::try_from(b).unwrap().into(),
        }
    };
    let of = |host: &str| -> Vec<std::net::IpAddr> {
        alligator::local_ips(host).into_iter().map(text).collect()
    };
    let (v4, all) = (of("0.0.0.0"), of("::"));
    assert!(v4.iter().all(|ip| ip.is_ipv4()));
    for a in interface_addrs().unwrap() {
        let ip = a.parse().unwrap();
        assert!(all.contains(&ip), "{a}");
        assert_eq!(v4.contains(&ip), ip.is_ipv4(), "{a}");
    }
    let mut once = all.clone();
    once.sort();
    once.dedup();
    assert_eq!(once.len(), all.len(), "no address twice");
    assert_eq!(
        of("127.0.0.1"),
        ["127.0.0.1".parse::<std::net::IpAddr>().unwrap()]
    );
}

/// The states `on_peer` reports for `peer`.
fn states_of(peer: PeerId) -> (OnPeer, Arc<Mutex<Vec<String>>>) {
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let s2 = seen.clone();
    let f: OnPeer = Arc::new(move |p: &PeerId, s: &str| {
        if *p == peer {
            s2.lock().unwrap().push(s.into());
        }
    });
    (f, seen)
}

/// Where mDNS questions go without an answer, and how many came.
async fn quiet_mdns() -> (std::net::SocketAddr, Arc<AtomicUsize>) {
    let s = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let at = s.local_addr().unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let c = count.clone();
    tokio::spawn(async move {
        let mut buf = [0u8; 9000];
        while s.recv_from(&mut buf).await.is_ok() {
            c.fetch_add(1, Ordering::SeqCst);
        }
    });
    (at, count)
}

fn no_address(r: Result<RpcConn, ConnectError>) {
    match r {
        Err(ConnectError::NoAddress) => {}
        Err(e) => panic!("expected NoAddress, got {e:?}"),
        Ok(_) => panic!("expected NoAddress, got a connection"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn net_change_ends_waiting_reports_idle_and_asks_mdns_again() {
    let (to, asked) = quiet_mdns().await;
    let x = peer_of(9);
    let (on_peer, states) = states_of(x.clone());
    let ifs: Ifs = Arc::new(Mutex::new(strs(&["192.0.2.1"])));
    let changes: Changes = Arc::default();
    // a clock that stands still: the waiting time and the quiet of mDNS end only by the change
    let t0 = 1_800_000_000_000u64;
    let a = node(
        "wait-a",
        3,
        json!({"mdns": {"ask": true}}),
        &[],
        RunOptions {
            on_peer: Some(on_peer),
            now: Some(Arc::new(move || t0)),
            mdns_test: Some(MdnsTest {
                bind: None,
                to: Some(to),
                timeout_ms: Some(200),
            }),
            ..watched(&ifs, &changes)
        },
    )
    .await;
    let o = ConnectOptions::default();
    no_address(node_connect(&a.n, &x, &o).await);
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    let r = node_connect(&a.n, &x, &o).await;
    assert!(matches!(r, Err(ConnectError::Backoff(..))), "{:?}", r.err());
    assert_eq!(asked.load(Ordering::SeqCst), 1, "waits without traffic");
    assert_eq!(states.lock().unwrap().last().unwrap(), PEER_BACKOFF);
    // a network change
    *ifs.lock().unwrap() = strs(&["192.0.2.2"]);
    until("A acts on the change", || {
        changes.lock().unwrap().len() == 1
    })
    .await;
    assert_eq!(
        changes.lock().unwrap()[0],
        strs(&["record", "reach", "mdns", "punch"]),
        "no kept peers, no pkarr, no relays"
    );
    assert_eq!(
        states.lock().unwrap().last().unwrap(),
        PEER_IDLE,
        "no longer reported in backoff"
    );
    no_address(node_connect(&a.n, &x, &o).await);
    assert_eq!(
        asked.load(Ordering::SeqCst),
        2,
        "dialed again at once, mDNS asks again at once"
    );
}

/// `seq` of A's own record, asked by B over its connection to A.
async fn seq_of(a: &RunningNode, b: &RunningNode) -> u64 {
    let recs = lookup_peer(&live(b, &a.peer_id).unwrap(), &a.peer_id)
        .await
        .unwrap();
    parse_address_record(&recs[0]).unwrap().seq
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn net_change_new_record_reach_and_kept_peers_anew() {
    let b = node("rec-b", 2, json!({}), &[], RunOptions::default()).await;
    let ifs: Ifs = Arc::new(Mutex::new(strs(&["192.0.2.1", "2001:db8::1"])));
    let changes: Changes = Arc::default();
    let a = node(
        "rec-a",
        3,
        json!({"connect": {"keep": [ticket(&b.n)]}}),
        &[],
        watched(&ifs, &changes),
    )
    .await;
    let (pa, pb) = (a.n.peer_id.clone(), b.n.peer_id.clone());
    until("A keeps B", || {
        live(&a.n, &pb).is_some() && live(&b.n, &pa).is_some()
    })
    .await;
    let (before, before_b) = (live(&a.n, &pb).unwrap(), live(&b.n, &pa).unwrap());
    let seq0 = seq_of(&a.n, &b.n).await;
    // the same addresses in another order: no change, no new connection, no new record
    *ifs.lock().unwrap() = strs(&["2001:db8::1", "192.0.2.1"]);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(changes.lock().unwrap().is_empty());
    assert!(
        Arc::ptr_eq(&live(&a.n, &pb).unwrap(), &before),
        "no new connection"
    );
    assert_eq!(seq_of(&a.n, &b.n).await, seq0);
    // a change: once, with only the parts that are on (no pkarr, mDNS, relays)
    *ifs.lock().unwrap() = strs(&["192.0.2.9"]);
    until("A acts on the change", || {
        changes.lock().unwrap().len() == 1
    })
    .await;
    assert_eq!(
        changes.lock().unwrap()[0],
        strs(&["record", "reach", "keep", "punch"])
    );
    until("a new connection to B replaces the old one (5.2)", || {
        live(&a.n, &pb).is_some_and(|c| !Arc::ptr_eq(&c, &before))
    })
    .await;
    until("B uses it too", || {
        live(&b.n, &pa).is_some_and(|c| !Arc::ptr_eq(&c, &before_b))
    })
    .await;
    assert!(seq_of(&a.n, &b.n).await > seq0, "a higher seq");
    let r = invoke_name(
        &live(&a.n, &pb).unwrap(),
        "echo",
        vec![Value::Text("new".into())],
    )
    .await
    .unwrap();
    assert_eq!(r, Value::Text("new".into()));
    // within the hold-off no second one
    *ifs.lock().unwrap() = strs(&["192.0.2.10"]);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(changes.lock().unwrap().len(), 1);
}

/// Connections over TCP from an address the machine no longer has end at once, also within the
/// hold-off, and count neither as lost ones nor against the kept peer (NW2).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn net_change_closes_conns_from_a_gone_address() {
    // loopback is there, 192.0.2.123 is not
    assert!(own_addr("127.0.0.1:1".parse().unwrap()));
    assert!(own_addr("[::ffff:127.0.0.1]:1".parse().unwrap()));
    assert!(!own_addr("192.0.2.123:1".parse().unwrap()));
    let b = node("gone-b", 45, json!({}), &[], RunOptions::default()).await;
    // C only over WebSocket, which knows its own address too
    let ws = json!({"listen": ["/ip4/127.0.0.1/tcp/0/ws"]});
    let c = node("gone-c", 46, ws, &[], RunOptions::default()).await;
    let ifs: Ifs = Arc::new(Mutex::new(strs(&["192.0.2.1"])));
    let changes: Changes = Arc::default();
    let (gone, ahead) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let mut opts = watched(&ifs, &changes);
    let g = gone.clone();
    opts.own_addr = Some(Arc::new(move |a: std::net::SocketAddr| {
        g.load(Ordering::SeqCst) == 0 || !a.ip().is_loopback()
    }));
    let h = ahead.clone();
    let start = Instant::now();
    let base = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();
    opts.now = Some(Arc::new(move || {
        (base + start.elapsed()).as_millis() as u64 + h.load(Ordering::SeqCst) as u64
    }));
    let keep = json!({"connect": {"keep": [ticket(&b.n), ws_ticket(&c.n)]}});
    let a = node("gone-a", 47, keep, &[], opts).await;
    let both = |not: &[RpcConn]| {
        [&b, &c].iter().all(|x| {
            live(&a.n, &x.n.peer_id).is_some_and(|l| !not.iter().any(|o| Arc::ptr_eq(o, &l)))
        })
    };
    let now = || [&b, &c].map(|x| live(&a.n, &x.n.peer_id).unwrap());
    until("A keeps B and C", || both(&[])).await;
    let first = now();
    gone.store(1, Ordering::SeqCst);
    *ifs.lock().unwrap() = strs(&["192.0.2.2"]);
    until("A acts on the change", || {
        changes.lock().unwrap().len() == 1
    })
    .await;
    assert!(first.iter().all(rpc_closed), "closed at once");
    let t = Instant::now();
    until("B and C are there again", || both(&first)).await;
    assert!(
        t.elapsed() < Duration::from_millis(700),
        "without the 1 s after a loss: {:?}",
        t.elapsed()
    );
    // within the hold-off: closed too, without a second change
    let second = now();
    *ifs.lock().unwrap() = strs(&["192.0.2.3"]);
    until("closed within the hold-off", || {
        second.iter().all(rpc_closed)
    })
    .await;
    gone.store(0, Ordering::SeqCst);
    *ifs.lock().unwrap() = strs(&["192.0.2.2"]);
    until("B and C are there once more", || both(&second)).await;
    // both closed within 5 s, but not lost: after the hold-off no change on their account
    ahead.store(3 * 60 * S as usize, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(changes.lock().unwrap().len(), 1);
}

/// A connection from before the watch starts, e.g. to a relay, belongs to it too (NW6).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn net_change_knows_conns_from_before_the_watch() {
    let serve = json!({"relay": {"serve": true}});
    let r = node("early-r", 50, serve, &[], RunOptions::default()).await;
    let r = Arc::new(r);
    let me = create_identity(&[51; 32], Profile::Classic)
        .unwrap()
        .peer_id;
    let relay = format!(
        "/ip4/127.0.0.1/tcp/{}/alg-relay/{}",
        port(&r.n),
        peer_id_text(&r.n.peer_id)
    );
    let ifs: Ifs = Arc::new(Mutex::new(strs(&["192.0.2.1"])));
    let mut opts = watched(&ifs, &Arc::default());
    // the start of the watch waits until the relay is connected
    let (relay_node, list, first) = (r.clone(), ifs.clone(), AtomicUsize::new(0));
    opts.interfaces = Some(Arc::new(move || {
        if first.fetch_add(1, Ordering::SeqCst) == 0 {
            let end = Instant::now() + Duration::from_secs(8);
            while live(&relay_node.n, &me).is_none() && Instant::now() < end {
                std::thread::sleep(Duration::from_millis(5));
            }
            // the relay knows the connection a moment before A does
            std::thread::sleep(Duration::from_millis(200));
        }
        list.lock().unwrap().clone()
    }));
    let gone = Arc::new(AtomicUsize::new(0));
    let g = gone.clone();
    opts.own_addr = Some(Arc::new(move |_| g.load(Ordering::SeqCst) == 0));
    let a = node(
        "early-a",
        51,
        json!({"relay": {"use": [relay]}}),
        &["node.relay.reserve"],
        opts,
    )
    .await;
    let before = live(&a.n, &r.n.peer_id).expect("connected before the watch");
    gone.store(1, Ordering::SeqCst);
    *ifs.lock().unwrap() = strs(&["192.0.2.2"]);
    until("the connection to the relay ends", || rpc_closed(&before)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn net_change_punches_again_despite_waiting_time() {
    let r = node(
        "punch-r",
        40,
        json!({"relay": {"serve": true}}),
        &[],
        RunOptions::default(),
    )
    .await;
    let relay_addr = format!("/ip4/127.0.0.1/tcp/{}/alg-relay/{}", port(&r.n), r.n.peer);
    let relay = parse_multiaddr(&relay_addr).unwrap();
    let b = node(
        "punch-b",
        41,
        json!({"relay": {"use": [relay_addr]}}),
        &["node.relay.reserve", "node.relay.accept"],
        RunOptions::default(),
    )
    .await;
    // a node with A's peer ID uses up B's node.nat.punch for A (3 per minute, 12.4) ...
    let c = node(
        "punch-c",
        42,
        json!({"connect": {"punch": false}}),
        &["node.relay.connect"],
        RunOptions::default(),
    )
    .await;
    let mut via = None;
    for _ in 0..100 {
        match node_dial(&c.n, &b.n.peer_id, std::slice::from_ref(&relay)).await {
            Ok(x) => {
                via = Some(x);
                break;
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
    let via = via.expect("over the relay");
    let cand = parse_multiaddr("/ip4/127.0.0.1/tcp/9").unwrap();
    for _ in 0..3 {
        let args = vec![Value::Array(vec![Value::Bytes(cand.clone())])];
        invoke_name(&via, "node.nat.punch", args).await.unwrap();
    }
    close_rpc(&via);
    stop_node(&c.n).await;
    drop(c);
    // ... so the hole punching of A fails and waits 30 min
    let ifs: Ifs = Arc::new(Mutex::new(strs(&["192.0.2.1"])));
    let changes: Changes = Arc::default();
    let states: Arc<Mutex<Vec<String>>> = Arc::default();
    let (s2, pb) = (states.clone(), b.n.peer_id.clone());
    let on_peer: OnPeer = Arc::new(move |p: &PeerId, s: &str| {
        if *p == pb {
            s2.lock().unwrap().push(s.into());
        }
    });
    let a = node(
        "punch-a",
        42,
        json!({}),
        &["node.relay.connect"],
        RunOptions {
            on_peer: Some(on_peer),
            ..watched(&ifs, &changes)
        },
    )
    .await;
    let o = ConnectOptions {
        addrs: vec![relay],
        timeout: None,
    };
    node_connect(&a.n, &b.n.peer_id, &o).await.unwrap();
    let punched = || {
        let s = states.lock().unwrap();
        s.iter().filter(|x| *x == PEER_PUNCHING).count()
    };
    until("the first hole punching ends", || {
        punched() == 1 && states.lock().unwrap().last().map(String::as_str) == Some(PEER_RELAYED)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(punched(), 1, "waits, also with the relayed connection open");
    // a network change: at once a new attempt
    *ifs.lock().unwrap() = strs(&["192.0.2.2"]);
    until("A acts on the change", || {
        changes.lock().unwrap().len() == 1
    })
    .await;
    assert!(changes.lock().unwrap()[0].iter().any(|p| p == "punch"));
    until("a second hole punching", || punched() == 2).await;
}
