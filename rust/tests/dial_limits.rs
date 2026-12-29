//! Waiting time and limits of the connection manager (step 4f.4, PLANUNG VM8, VM17, VM20, Q9).

use alligator::run::{
    RunOptions, RunningNode, close_node, node_add_record, node_connect, run_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

static ROOT: [u8; 32] = [7; 32];

fn peer_of(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn ma(s: &str) -> Vec<u8> {
    parse_multiaddr(s).unwrap()
}

fn token(holder: u8) -> TokenBundle {
    let h: String = peer_of(holder)
        .0
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); right(\"echo\");").as_str())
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

/// A node with seed byte `own`; `json` overrides keys of the default node.json. In profile
/// classic it holds a token with the right `echo`.
async fn node(name: &str, own: u8, json: J, opts: RunOptions) -> Node {
    let dir = std::env::temp_dir().join(format!(
        "alligator-dial-limits-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let classic = json.get("profile").is_none_or(|p| p == "classic");
    if classic {
        save_held(&held_dir(&dir.join("node.json")), &token(own)).unwrap();
    }
    std::fs::write(
        dir.join("node.seed"),
        format!("{}\n", format!("{own:02x}").repeat(32)),
    )
    .unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let roots = if classic {
        json!([root_id_text(&root)])
    } else {
        json!([])
    };
    let mut cfg = json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "roots": roots, "limits": {"datalogTimeMs": 1000}});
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

fn addr_of(n: &RunningNode) -> Vec<u8> {
    let port = n.addresses[0].rsplit(':').next().unwrap();
    ma(&format!("/ip4/127.0.0.1/tcp/{port}"))
}

/// TCP listener that counts connections; `hold` keeps them open without answering,
/// otherwise they are closed at once.
struct Listener {
    addr: Vec<u8>,
    count: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn listener(hold: bool) -> Listener {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let count = Arc::new(AtomicUsize::new(0));
    let c = count.clone();
    let task = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = l.accept().await {
            c.fetch_add(1, Ordering::SeqCst);
            if hold {
                held.push(s);
            }
        }
    });
    Listener {
        addr: ma(&format!("/ip4/127.0.0.1/tcp/{port}")),
        count,
        task,
    }
}

/// An injected clock (ms) near the real time.
fn clock() -> (Arc<AtomicU64>, Clock) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let c = Arc::new(AtomicU64::new(now));
    let c2 = c.clone();
    (c, Arc::new(move || c2.load(Ordering::SeqCst)))
}

fn hints(addrs: &[&Vec<u8>]) -> ConnectOptions {
    ConnectOptions {
        addrs: addrs.iter().map(|a| (*a).clone()).collect(),
        timeout: None,
    }
}

fn backoff_of(r: Result<RpcConn, ConnectError>) -> u128 {
    match r {
        Err(ConnectError::Backoff(d, None)) => d.as_millis(),
        Err(e) => panic!("expected backoff, got {e:?}"),
        Ok(_) => panic!("expected backoff, got a connection"),
    }
}

fn is_limit(r: Result<RpcConn, ConnectError>) -> bool {
    matches!(r, Err(ConnectError::Limit(_)))
}

#[test]
fn waiting_times_double_up_to_300_s_with_20_percent() {
    let mid: Vec<u128> = (1..=12)
        .map(|n| backoff_delay(n, &|| 0.5).as_millis())
        .collect();
    let want: Vec<u128> = [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300]
        .iter()
        .map(|s| s * 1000)
        .collect();
    assert_eq!(mid, want);
    for n in 1..=12u32 {
        let base = (1000u128 << (n - 1)).min(BACKOFF_MAX.as_millis()) as f64;
        assert_eq!(backoff_delay(n, &|| 0.0).as_millis() as f64, base * 0.8);
        let hi = backoff_delay(n, &|| 0.999999).as_millis() as f64;
        assert!(hi <= base * 1.2 && hi > base * 1.19, "{n}: {hi}");
    }
}

/// Pauses between repetitions after 421: none, then 0.25, 0.5, 1, 2, 2 … s with ±20 % (12.1).
#[test]
fn pauses_between_repetitions_after_421() {
    let mid: Vec<u128> = (1..=8)
        .map(|n| repeat_pause(n, &|| 0.5).as_millis())
        .collect();
    assert_eq!(mid, [0, 250, 500, 1000, 2000, 2000, 2000, 2000]);
    assert_eq!(repeat_pause(2, &|| 0.0).as_millis(), 200);
    assert_eq!(repeat_pause(99, &|| 0.0).as_millis(), 1600);
}

// The error repeats what a relay said at the last attempt (RF17).
#[test]
fn backoff_names_the_reason_of_the_relay() {
    let text = |why| ConnectError::Backoff(Duration::from_millis(1500), why).to_string();
    assert_eq!(text(None), "the last setup failed; next attempt in 2 s");
    assert_eq!(
        text(Some(RelayRefusal::Absent)),
        "the last setup failed (peer not at the relay); next attempt in 2 s"
    );
}

#[tokio::test]
async fn backoff_without_network_traffic_doubled_lifted_by_new_hints() {
    let (time, now) = clock();
    let states: Arc<Mutex<Vec<String>>> = Arc::default();
    let s2 = states.clone();
    let opts = RunOptions {
        now: Some(now),
        random: Some(Arc::new(|| 0.5)),
        on_peer: Some(Arc::new(move |_: &PeerId, s: &str| {
            s2.lock().unwrap().push(s.to_string())
        })),
        ..Default::default()
    };
    let lim = json!({"datalogTimeMs": 1000, "dialsPerIp": 1000});
    let a = node("backoff", 3, json!({ "limits": lim }), opts).await;
    let dead = listener(false).await;
    let peer = peer_of(9);
    assert!(
        node_connect(&a.n, &peer, &hints(&[&dead.addr]))
            .await
            .is_err()
    );
    assert_eq!(dead.count.load(Ordering::SeqCst), 1);
    assert_eq!(*states.lock().unwrap(), ["connecting", "backoff"]);
    // within the waiting time: error backoff at once, no attempt
    let r = node_connect(&a.n, &peer, &hints(&[&dead.addr])).await;
    assert_eq!(backoff_of(r), 1000);
    assert_eq!(dead.count.load(Ordering::SeqCst), 1, "no network traffic");
    // after it: dialed again, the next waiting time twice as long
    for (wait, next) in [(1000, 2000), (2000, 4000), (4000, 8000)] {
        time.fetch_add(wait, Ordering::SeqCst);
        assert!(
            node_connect(&a.n, &peer, &hints(&[&dead.addr]))
                .await
                .is_err()
        );
        let r = node_connect(&a.n, &peer, &hints(&[&dead.addr])).await;
        assert_eq!(backoff_of(r), next);
    }
    assert_eq!(dead.count.load(Ordering::SeqCst), 4);
    // a new address of the application lifts the waiting time
    let other = listener(false).await;
    let both = hints(&[&dead.addr, &other.addr]);
    assert!(node_connect(&a.n, &peer, &both).await.is_err());
    assert_eq!(other.count.load(Ordering::SeqCst), 1);
    let r = node_connect(&a.n, &peer, &both).await;
    assert_eq!(backoff_of(r), 1000, "back to 1 s");
}

#[tokio::test]
async fn a_newer_record_lifts_the_waiting_time() {
    let (time, now) = clock();
    let b = node("record-b", 2, json!({}), RunOptions::default()).await;
    let opts = RunOptions {
        now: Some(now),
        random: Some(Arc::new(|| 0.5)),
        dial_loopback: true,
        ..Default::default()
    };
    let a = node("record-a", 3, json!({}), opts).await;
    let dead = listener(false).await;
    let none = ConnectOptions::default();
    assert!(
        node_connect(&a.n, &b.n.peer_id, &hints(&[&dead.addr]))
            .await
            .is_err()
    );
    backoff_of(node_connect(&a.n, &b.n.peer_id, &none).await);
    // B's record with its loopback address arrives (e.g. from another node)
    let idb = create_identity(&[2; 32], Profile::Classic).unwrap();
    let t = time.load(Ordering::SeqCst);
    let rec = create_address_record(&idb, &[addr_of(&b.n)], 3600, t, false).unwrap();
    assert_eq!(node_add_record(&a.n, &rec), "ok");
    let c = node_connect(&a.n, &b.n.peer_id, &none).await.unwrap();
    assert_eq!(c.peer.as_ref(), Some(&b.n.peer_id));
    // the same record again is no new hint
    time.fetch_add(1, Ordering::SeqCst);
    let again = create_address_record(&idb, &[addr_of(&b.n)], 3600, t, false).unwrap();
    assert_ne!(node_add_record(&a.n, &again), "ok");
}

#[tokio::test]
async fn the_ninth_concurrent_attempt_waits() {
    ninth_attempt_waits("dials", true).await;
}

/// Without a search each attempt still takes a place (4f.9).
#[tokio::test]
async fn the_ninth_concurrent_attempt_waits_with_connect_false() {
    ninth_attempt_waits("dials-off", false).await;
}

async fn ninth_attempt_waits(name: &str, connect: bool) {
    let cfg = json!({"connect": connect});
    let a = Arc::new(node(name, 3, cfg, RunOptions::default()).await);
    let hole = listener(true).await;
    let count = || hole.count.load(Ordering::SeqCst);
    let start = |i: u8| {
        let (a, o) = (a.clone(), hints(&[&hole.addr]));
        tokio::spawn(async move {
            let _ = node_connect(&a.n, &peer_of(40 + i), &o).await;
        })
    };
    let reach = async |n| {
        for _ in 0..500 {
            if count() >= n {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    // the first one surely holds a place
    let first = start(0);
    reach(1).await;
    let rest: Vec<_> = (1..9).map(start).collect();
    reach(8).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(count(), 8, "eight run, the ninth waits");
    first.abort();
    reach(9).await;
    assert_eq!(count(), 9, "the ninth starts once a place is free");
    for t in rest {
        t.abort();
    }
}

#[tokio::test]
async fn the_eleventh_attempt_at_the_same_ip_within_a_minute_is_skipped() {
    let (time, now) = clock();
    let opts = RunOptions {
        now: Some(now),
        ..Default::default()
    };
    let a = node("per-ip", 3, json!({}), opts).await;
    let dead = listener(false).await;
    let o = hints(&[&dead.addr]);
    for i in 0..10 {
        assert!(node_connect(&a.n, &peer_of(60 + i), &o).await.is_err());
    }
    assert_eq!(dead.count.load(Ordering::SeqCst), 10);
    assert!(is_limit(node_connect(&a.n, &peer_of(70), &o).await));
    assert_eq!(
        dead.count.load(Ordering::SeqCst),
        10,
        "skipped without traffic"
    );
    time.fetch_add(60_000, Ordering::SeqCst);
    let r = node_connect(&a.n, &peer_of(71), &o).await;
    assert!(r.is_err() && !is_limit(r));
    assert_eq!(
        dead.count.load(Ordering::SeqCst),
        11,
        "a minute later again"
    );
}

#[tokio::test]
async fn own_connections_count_for_limits_connections() {
    let b = node("own-b", 2, json!({}), RunOptions::default()).await;
    let c = node("own-c", 4, json!({}), RunOptions::default()).await;
    let lim = json!({"datalogTimeMs": 1000, "connections": 1});
    let a = node("own-a", 3, json!({ "limits": lim }), RunOptions::default()).await;
    node_connect(&a.n, &b.n.peer_id, &hints(&[&addr_of(&b.n)]))
        .await
        .unwrap();
    let probe = listener(false).await;
    let r = node_connect(&a.n, &c.n.peer_id, &hints(&[&probe.addr])).await;
    assert!(is_limit(r));
    assert_eq!(probe.count.load(Ordering::SeqCst), 0, "not dialed");
}

#[tokio::test]
async fn at_most_ten_fetches_of_the_static_key_per_ip_and_minute() {
    let lim = json!({"datalogTimeMs": 1000, "handshakeRate": 1000});
    let n = node(
        "key-fetch",
        5,
        json!({"profile": "pq", "mode": "open", "limits": lim}),
        RunOptions::default(),
    )
    .await;
    let target = n.n.addresses[0].clone();
    let hello = Hello {
        features: 1,
        manifest_hash: vec![0; HASH_SIZE],
        ..Hello::default()
    };
    let mut got = Vec::new();
    for i in 0..11u8 {
        let keys = create_key_cache(0);
        let seed = [80 + i; 32];
        let cfg = HandshakeConfig {
            profile: Profile::Pq,
            app_key: "test",
            seed: &seed,
            remote: Some(&n.n.peer_id),
            ephemeral: None,
            keys: Some(&keys),
            kem_random: None,
            net: None,
        };
        let r = connect_hello_once(target.as_str(), &cfg, &hello, false).await;
        assert!(r.is_err(), "only a fetch");
        got.push(cached_static_key(&keys, &n.n.peer_id).is_some());
    }
    let mut want = vec![true; 10];
    want.push(false);
    assert_eq!(got, want);
}

// PV19: counters per target IP go once they limit nothing any more (SPEC 13.3).
#[test]
fn sweep_of_the_attempts_per_target_ip() {
    let time = Arc::new(AtomicU64::new(1_000_000));
    let clock = time.clone();
    let d = create_dial_limits(8, 1, Arc::new(move || clock.load(Ordering::SeqCst)));
    let (old, new) = (ma("/ip4/192.0.2.1/tcp/1"), ma("/ip4/192.0.2.2/tcp/1"));
    assert!(take_dial_ip(&d, &old));
    time.fetch_add(30_000, Ordering::SeqCst);
    assert!(take_dial_ip(&d, &new));
    time.fetch_add(30_000, Ordering::SeqCst);
    sweep_dial_limits(&d);
    let left: Vec<_> = d.state.lock().unwrap().per_ip.keys().cloned().collect();
    assert_eq!(left, [dial_ip_key(&new).unwrap()]);
    assert!(!take_dial_ip(&d, &new), "still limited");
    assert!(take_dial_ip(&d, &old));
}
