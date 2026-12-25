//! A running node and its `renewals.key` (SPEC 2.6): a newer file is read without a new start, an
//! older or broken one does no harm, excluded peers are cut off, and pkarr hears of the new key in
//! time. Same cases in js/src/key-watch.test.ts and go/key_watch_test.go.

mod pkarr_net;

use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alligator::issue::{Root, create_root};
use alligator::run::{
    RunOptions, RunningNode, close_node, node_connect, node_conns, node_dial, run_node,
};
use alligator::*;
use serde_json::{Value as J, json};

const HOUR: u64 = 3_600_000;
const DAY: u64 = 24 * HOUR;

fn real_now() -> u64 {
    now_ms() as u64
}

fn peer(b: u8) -> PeerId {
    create_identity(&[b; 32], Profile::Classic).unwrap().peer_id
}

fn root() -> Root {
    create_root(&[90; 32], Profile::Classic).unwrap()
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir(name: &str) -> Dir {
    let id = std::process::id();
    let dir = std::env::temp_dir().join(format!("alligator-watch-{name}-{id}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    Dir(dir)
}

async fn until<F: Future<Output = bool>>(what: &str, ok: impl Fn() -> F) {
    let end = Instant::now() + Duration::from_secs(20);
    while !ok().await {
        assert!(Instant::now() < end, "not reached: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The ring with one more renewal: key `key`, made at `now`.
fn renewed(from: &KeyRing, key: &str, now: u64, c: RenewalChange) -> KeyRing {
    let (mut ring, root) = (from.clone(), root());
    let signer = RenewalSigner::Root(&root);
    let (entry, key) = make_renewal(&ring, &signer, now, &c, Some(key.into())).unwrap();
    let r = take_renewal(&mut ring, &entry, &[key], now, |_, _| true);
    assert_eq!(r, TakeResult::Ok);
    ring
}

fn out(b: u8) -> RenewalChange {
    RenewalChange {
        out: vec![peer(b).0],
        ..Default::default()
    }
}

/// A node with the key "one" and its folder.
struct Node {
    n: RunningNode,
    dir: Dir,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
    }
}

impl Node {
    fn write(&self, ring: &KeyRing) {
        save_key_ring(&self.dir.0.join(RENEWALS_FILE), ring).unwrap();
    }
}

async fn node(name: &str, b: u8, more: J, options: RunOptions) -> Node {
    let dir = temp_dir(name);
    std::fs::write(dir.0.join("node.seed"), format!("{b:02x}").repeat(32)).unwrap();
    let mut c = json!({"v": 1, "seed": "node.seed", "appKey": "one", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": []});
    let more = more.as_object().unwrap().clone();
    c.as_object_mut().unwrap().extend(more);
    let path = dir.0.join("node.json");
    std::fs::write(&path, c.to_string()).unwrap();
    let n = run_node(&path, options).await.unwrap();
    Node { n, dir }
}

fn tcp(addr: &str) -> Vec<u8> {
    let port = addr.rsplit(':').next().unwrap();
    parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()
}

const OPEN: u8 = 1;
const CLOSED: u8 = 2;
const FAILED: u8 = 3;

#[tokio::test]
async fn a_peer_excluded_while_its_handshake_is_still_running_does_not_stay_connected() {
    let options = RunOptions {
        key_tick: Some(Duration::from_millis(20)),
        ..Default::default()
    };
    let x = Arc::new(node("handshake", 1, json!({}), options).await);
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap().to_string();
    let state = Arc::new(AtomicU8::new(0));
    let (of, node) = (state.clone(), x.clone());
    tokio::spawn(async move {
        let (s, _) = l.accept().await.unwrap();
        // the node has checked the peer already; now it learns of the exclusion
        let start = create_key_ring("one");
        node.write(&renewed(&start, "two", real_now(), out(2)));
        drop(node);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let hs = HandshakeConfig {
            profile: Profile::Classic,
            app_key: "one",
            net: None,
            seed: &[2; 32],
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
        };
        let o = AcceptOptions::default();
        match accept_hello(s, &hs, &o, &Hello::default(), |_| Ok(())).await {
            Err(_) => of.store(FAILED, SeqCst),
            Ok(sc) => {
                of.store(OPEN, SeqCst);
                rpc_done(&serve_rpc(sc, None, RpcConfig::default())).await;
                of.store(CLOSED, SeqCst);
            }
        }
    });
    let _ = node_dial(&x.n, &peer(2), &[tcp(&addr)]).await;
    until(
        "the connection came about and is closed again",
        async || {
            assert_ne!(state.load(SeqCst), FAILED);
            state.load(SeqCst) == CLOSED
        },
    )
    .await;
    assert_eq!(node_conns(&x.n, &peer(2)).len(), 0);
    let again = node_dial(&x.n, &peer(2), &[tcp("127.0.0.1:1")]).await;
    assert!(again.is_err());
}

#[tokio::test]
async fn a_file_replaced_between_loading_and_the_start_of_the_watch_is_not_missed() {
    let dir = temp_dir("first");
    let file = dir.0.join(RENEWALS_FILE);
    let now = real_now();
    let keys = create_node_keys(create_key_ring("one"), Arc::new(move || now));
    save_key_ring(&file, &renewed(&create_key_ring("one"), "two", now, out(5))).unwrap();
    let changed = Arc::new(AtomicU64::new(0));
    let count = changed.clone();
    let w = start_key_watch(KeyWatchOptions {
        keys: keys.clone(),
        file,
        changed: Box::new(move || {
            count.fetch_add(1, SeqCst);
        }),
        names: Box::new(|| {}),
        tick: Some(Duration::from_secs(1_000_000)),
    });
    for _ in 0..2 {
        key_watch_tick(&w);
        assert_eq!(changed.load(SeqCst), 1);
    }
    assert!(is_excluded(&keys.ring.lock().unwrap(), &peer(5).0));
}

#[tokio::test]
async fn a_newer_file_is_taken_over_an_older_one_completed_a_broken_one_ignored() {
    let dir = temp_dir("file");
    let file = dir.0.join(RENEWALS_FILE);
    let at = Arc::new(AtomicU64::new(real_now()));
    let of = at.clone();
    let clock: Clock = Arc::new(move || of.load(SeqCst));
    let keys = create_node_keys(create_key_ring("one"), clock);
    let calls: Arc<Mutex<Vec<&str>>> = Arc::default();
    let call = |name: &'static str| {
        let calls = calls.clone();
        Box::new(move || calls.lock().unwrap().push(name))
    };
    let w = start_key_watch(KeyWatchOptions {
        keys: keys.clone(),
        file: file.clone(),
        changed: call("changed"),
        names: call("names"),
        tick: Some(Duration::from_secs(1_000_000)),
    });
    let look = || {
        key_watch_tick(&w);
        std::mem::take(&mut *calls.lock().unwrap())
    };
    let nothing: [&str; 0] = [];
    let mine = || keys.ring.lock().unwrap().clone();
    let accept = || ring_at(&mine(), at.load(SeqCst)).accept;
    let now = || at.load(SeqCst);
    let write = |r: &KeyRing| save_key_ring(&file, r).unwrap();
    let same_as_the_file = || {
        let read = ring_at(&load_key_ring(&file, "one").unwrap(), now());
        let own = ring_at(&mine(), now());
        assert_eq!((&read.active, &read.accept), (&own.active, &own.accept));
        assert_eq!(read.next, own.next);
    };
    assert_eq!(look(), nothing);
    let two = renewed(&create_key_ring("one"), "two", now(), Default::default());
    write(&two);
    let first = look();
    assert_eq!(first, ["changed"], "nothing is published 7 days before");
    assert_eq!(look(), nothing);
    assert_eq!(accept(), ["two", "one"]);
    at.fetch_add(7 * DAY - HOUR, SeqCst);
    assert_eq!(look(), ["names"], "an hour before the switch");
    at.fetch_add(HOUR, SeqCst);
    assert_eq!(look(), ["names"], "the switch");
    assert_eq!(active_key(&keys), "two");
    // two places have renewed: both count
    let fast = RenewalChange {
        fast: true,
        ..Default::default()
    };
    let three = renewed(&two, "three", now(), fast);
    let other = renewed(&two, "four", now() + 1, out(5));
    write(&three);
    assert_eq!(look(), ["changed", "names"]);
    write(&other);
    assert_eq!(look(), ["changed"]);
    assert_eq!(accept(), ["four", "three", "two", "one"]);
    assert!(is_excluded(&mine(), &peer(5).0));
    same_as_the_file();
    assert_eq!(look(), nothing, "the own file is nothing new");
    // a file from before gets back what is missing
    write(&two);
    assert_eq!(look(), nothing);
    same_as_the_file();
    let whole = std::fs::read(&file).unwrap();
    for bad in [&whole[..40], &[]] {
        std::fs::write(&file, bad).unwrap();
        assert_eq!(look(), nothing);
    }
    std::fs::remove_file(&file).unwrap();
    assert_eq!(look(), nothing);
    assert_eq!(accept().len(), 4);
    // only signed once more: no other key, but the file is newer
    let (mut again, root) = (mine(), root());
    let entry = resign_renewal(&again, &RenewalSigner::Root(&root), now() + 5).unwrap();
    let r = take_renewal(&mut again, &entry, &[], now() + 5, |_, _| true);
    assert_eq!(r, TakeResult::Ok);
    write(&again);
    assert_eq!(look(), ["changed"]);
    // something new from elsewhere goes into the file
    let five = renewed(&mine(), "five", now() + 6, Default::default());
    *keys.ring.lock().unwrap() = five;
    keys_changed(&w);
    assert_eq!(look(), ["changed"]);
    same_as_the_file();
    stop_key_watch(&w);
}

#[tokio::test]
async fn a_running_node_takes_a_new_key_and_closes_the_connection_of_an_excluded_peer() {
    let url = pkarr_net::relay().await;
    let ahead = Arc::new(AtomicU64::new(0));
    let start = async |b: u8, more: J| {
        let of = ahead.clone();
        let options = RunOptions {
            dial_loopback: true,
            now: Some(Arc::new(move || real_now() + of.load(SeqCst))),
            key_tick: Some(Duration::from_millis(50)),
            ..Default::default()
        };
        let mut c = json!({"mode": "open"});
        let more = more.as_object().unwrap().clone();
        c.as_object_mut().unwrap().extend(more);
        node(&format!("run{b}"), b, c, options).await
    };
    let own = json!({"pkarr": [&url], "announce": ["/ip4/127.0.0.1/tcp/4101"]});
    let a = start(1, own).await;
    let (b, c) = (start(2, json!({})).await, start(3, json!({})).await);
    let at = ConnectOptions {
        addrs: vec![tcp(&a.n.addresses[0])],
        timeout: None,
    };
    let reaches = async |x: &Node| match node_connect(&x.n, &peer(1), &at).await {
        Ok(conn) => tokio::time::timeout(Duration::ZERO, rpc_done(&conn))
            .await
            .is_err(),
        Err(_) => false,
    };
    assert!(reaches(&b).await && reaches(&c).await);
    let found = async |key: &str| {
        let now = real_now() + ahead.load(SeqCst);
        let r = find_pkarr(&url, &peer(1), &[net_key(key)], now).await;
        r.unwrap().len()
    };
    assert_eq!((found("one").await, found("two").await), (1, 0));
    let change = RenewalChange {
        fast: true,
        ..out(3)
    };
    let ring = renewed(&create_key_ring("one"), "two", real_now(), change);
    a.write(&ring);
    b.write(&ring);
    until("the excluded one is cut off", async || {
        node_conns(&a.n, &peer(3)).is_empty() && node_conns(&c.n, &peer(1)).is_empty()
    })
    .await;
    assert!(!reaches(&c).await);
    let stays = node_conns(&b.n, &peer(1)).len();
    assert_eq!(stays, 1, "the others stay connected");
    until("pkarr has it under the new key too", async || {
        found("two").await == 1
    })
    .await;
    ahead.store(2 * HOUR, SeqCst);
    until(
        "after the switch it is there under the new key",
        async || found("two").await == 1,
    )
    .await;
    assert!(reaches(&b).await);
}
