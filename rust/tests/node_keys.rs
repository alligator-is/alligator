//! Several keys of one network at the same time (SPEC 2.6): the handshake, the search in the LAN,
//! invitations and what somebody with a replaced key no longer gets. Same cases in
//! js/src/node-keys.test.ts and go/node_keys_test.go.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alligator::issue::create_root;
use alligator::run::{RunOptions, RunningNode, accept_invite, close_node, run_node};
use alligator::*;
use serde_json::json;

const DAY: u64 = 86_400_000;
/// 25 December 2026, 12:00 UTC.
const T0: u64 = 20_812 * DAY + DAY / 2;

fn seed(b: u8) -> &'static [u8; 32] {
    Box::leak(Box::new([b; 32]))
}

fn peer(b: u8, profile: Profile) -> &'static PeerId {
    let id = create_identity(&[b; 32], profile).unwrap();
    Box::leak(Box::new(id.peer_id))
}

/// Renews the key of the first ring at `now` to `key`; the same note counts for all others.
fn renew(key: &str, now: u64, c: RenewalChange, rings: &[&NodeKeys]) {
    let root = create_root(&[90; 32], Profile::Classic).unwrap();
    let first = rings[0].ring.lock().unwrap().clone();
    let signer = RenewalSigner::Root(&root);
    let (entry, key) = make_renewal(&first, &signer, now, &c, Some(key.into())).unwrap();
    for k in rings {
        let ring = &mut k.ring.lock().unwrap();
        let r = take_renewal(ring, &entry, std::slice::from_ref(&key), now, |_, _| {
            Some(Default::default())
        });
        assert_eq!(r, TakeResult::Ok);
    }
}

fn fast() -> RenewalChange {
    RenewalChange {
        fast: true,
        ..Default::default()
    }
}

/// The keys of a node that starts with the key "one", and its clock.
fn keys_at(now: u64) -> (NodeKeys, Arc<AtomicU64>) {
    let at = Arc::new(AtomicU64::new(now));
    let of = at.clone();
    let clock: Clock = Arc::new(move || of.load(SeqCst));
    (create_node_keys(create_key_ring("one"), clock), at)
}

/// The handshake of somebody with a single key.
fn plain(
    b: u8,
    app_key: &'static str,
    remote: Option<&'static PeerId>,
) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key,
        net: None,
        seed: seed(b),
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

fn config(b: u8, k: &NodeKeys, profile: Profile) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile,
        net: Some(Box::leak(Box::new(network_keys(k)))),
        ..plain(b, "one", None)
    }
}

fn local() -> Hello {
    Hello::default()
}

/// A listener: its address, the connections it accepted or why not, how often somebody dialed.
struct Listener {
    addr: String,
    got: Arc<Mutex<Vec<Result<SecureConn, TransportError>>>>,
    tried: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn listen(hs: HandshakeConfig<'static>) -> Listener {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap().to_string();
    let (got, tried) = (Arc::new(Mutex::new(vec![])), Arc::new(AtomicUsize::new(0)));
    let (all, count) = (got.clone(), tried.clone());
    let task = tokio::spawn(async move {
        loop {
            let (s, _) = l.accept().await.unwrap();
            count.fetch_add(1, SeqCst);
            let all = all.clone();
            tokio::spawn(async move {
                let o = AcceptOptions {
                    failure_delay: Duration::ZERO,
                    ..Default::default()
                };
                let r = accept_hello(s, &hs, &o, &local(), |_| Ok(())).await;
                all.lock().unwrap().push(r);
            });
        }
    });
    Listener {
        addr,
        got,
        tried,
        task,
    }
}

impl Listener {
    fn tried(&self) -> usize {
        self.tried.load(SeqCst)
    }

    /// What became of attempt `n`, once it is over.
    async fn result(&self, n: usize) -> Result<SecureConn, TransportError> {
        until("the listener is done", async || {
            self.got.lock().unwrap().len() >= n
        })
        .await;
        let empty = Err(TransportError::Closed);
        std::mem::replace(&mut self.got.lock().unwrap()[n - 1], empty)
    }
}

async fn until<F: Future<Output = bool>>(what: &str, ok: impl Fn() -> F) {
    let end = Instant::now() + Duration::from_secs(20);
    while !ok().await {
        assert!(Instant::now() < end, "timeout: {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn failed<T>(r: Result<T, TransportError>) -> TransportError {
    match r {
        Ok(_) => panic!("a connection came about"),
        Err(e) => e,
    }
}

async fn a_device_that_was_away_and_the_node_find_each_other(profile: Profile) {
    let ((fresh, now), (away, now2)) = (keys_at(T0), keys_at(T0));
    let set = |t: u64| {
        now.store(t, SeqCst);
        now2.store(t, SeqCst);
    };
    renew("two", T0, RenewalChange::default(), &[&fresh]);
    let a = listen(config(1, &fresh, profile)).await;
    let b = listen(config(2, &away, profile)).await;
    let dial = async |from: u8, k: &NodeKeys, to: &Listener, remote: u8| {
        let hs = HandshakeConfig {
            remote: Some(peer(remote, profile)),
            ..config(from, k, profile)
        };
        connect_hello(to.addr.as_str(), &hs, &local()).await
    };
    // before the switch both use the old one
    assert!(!dial(2, &away, &a, 1).await.unwrap().old_key);
    set(T0 + RENEWAL_SPREAD_MS);
    assert_eq!(active_key(&fresh), "two");
    let before = b.tried();
    // the node that knows more accepts the old key and tries it when dialing
    let c = dial(2, &away, &a, 1).await.unwrap();
    assert!(!c.old_key, "the one who was away does not know better");
    let theirs = a.result(a.tried()).await;
    assert!(theirs.unwrap().old_key);
    assert!(dial(1, &fresh, &b, 2).await.unwrap().old_key);
    let tried = b.tried();
    assert!(tried > before + 1, "first the new key, then the old one");
    // 90 days after the switch the old key opens nothing any more
    set(T0 + RENEWAL_SPREAD_MS + RENEWAL_GRACE_MS);
    let e = failed(dial(2, &away, &a, 1).await);
    assert_eq!(e, TransportError::Handshake);
    let e = failed(dial(1, &fresh, &b, 2).await);
    assert_eq!(e, TransportError::Handshake);
}

#[tokio::test]
async fn a_device_that_was_away_classic() {
    a_device_that_was_away_and_the_node_find_each_other(Profile::Classic).await;
}

#[tokio::test]
async fn a_device_that_was_away_pq() {
    a_device_that_was_away_and_the_node_find_each_other(Profile::Pq).await;
}

#[tokio::test]
async fn a_node_whose_clock_is_behind_already_accepts_the_next_key() {
    let (ahead, _) = keys_at(T0 + RENEWAL_FAST_MS);
    let (behind, _) = keys_at(T0 + RENEWAL_FAST_MS - 60_000);
    renew("two", T0, fast(), &[&ahead, &behind]);
    assert_eq!(active_key(&behind), "one");
    let b = listen(config(2, &behind, Profile::Classic)).await;
    let two = Some(peer(2, Profile::Classic));
    let hs = HandshakeConfig {
        remote: two,
        ..config(1, &ahead, Profile::Classic)
    };
    let c = connect_hello_once(b.addr.as_str(), &hs, &local(), false).await;
    drop(c.unwrap());
    let theirs = b.result(1).await.unwrap();
    assert!(!theirs.old_key, "a key to come is not an old one");
    // an unknown one never
    let e = failed(connect_hello(b.addr.as_str(), &plain(1, "three", two), &local()).await);
    assert_eq!(e, TransportError::Handshake);
    assert_eq!(failed(b.result(2).await), TransportError::Handshake);
}

/// With whatever key, and it is not dialed (GS).
#[tokio::test]
async fn an_excluded_device_gets_no_connection() {
    let (k, _) = keys_at(T0);
    let a = listen(config(1, &k, Profile::Classic)).await;
    let (one, three) = (peer(1, Profile::Classic), peer(3, Profile::Classic));
    let to = a.addr.as_str();
    let thief = async |app_key| connect_hello(to, &plain(3, app_key, Some(one)), &local()).await;
    thief("one").await.unwrap();
    let out = RenewalChange {
        out: vec![three.0.clone()],
        ..fast()
    };
    renew("two", T0, out, &[&k]);
    // at once, not only from the switch on; the same silence as with a wrong key
    for key in ["one", "two"] {
        assert_eq!(failed(thief(key).await), TransportError::Handshake, "{key}");
    }
    let tried = a.tried();
    let own = HandshakeConfig {
        remote: Some(three),
        ..config(1, &k, Profile::Classic)
    };
    let e = failed(connect_hello(to, &own, &local()).await);
    assert_eq!(e, TransportError::Excluded);
    let e = failed(connect_hello_once(to, &own, &local(), false).await);
    assert_eq!(e, TransportError::Excluded);
    assert_eq!(a.tried(), tried);
    // the others are not affected, and somebody who is taken back neither
    let other = HandshakeConfig {
        remote: Some(one),
        ..config(4, &k, Profile::Classic)
    };
    connect_hello(to, &other, &local()).await.unwrap();
    let back = RenewalChange {
        back: vec![three.0.clone()],
        ..Default::default()
    };
    renew("three", T0 + 1, back, &[&k]);
    thief("one").await.unwrap();
}

/// May the peer with this key stay at a node in open mode, and call as a guest of a relay in closed
/// mode?
async fn may(a: &Listener, app_key: &'static str) -> [bool; 2] {
    let guests = ServiceMethod {
        name: "guests".into(),
        id: 600,
        handler: handler(|_c: Call| async move { Ok(Value::Null) }),
        describe: None,
    };
    let service = create_service_with(vec![guests], &[600]).unwrap();
    let one = peer(1, Profile::Classic);
    let mut out = [false; 2];
    for (open, i) in [(true, 0), (false, 1)] {
        let limits = AuthorizerLimits {
            time_ms: 1000,
            ..DEFAULT_AUTHORIZER_LIMITS
        };
        let az = new_authorizer(Profile::Classic, &one.0, &[], &[], limits, &[]).unwrap();
        let store = create_token_store(None, 10).unwrap();
        let access = create_access(az, open, store, Duration::from_millis(300));
        let hs = plain(5, app_key, Some(one));
        let sc = connect_hello(a.addr.as_str(), &hs, &local()).await.unwrap();
        let c = serve_rpc(sc, None, RpcConfig::default());
        let cfg = RpcConfig {
            access: Some(access),
            invite_from: Some("192.0.2.1".into()),
            ..RpcConfig::default()
        };
        let theirs = a.result(a.tried()).await.unwrap();
        let s = serve_rpc(theirs, Some(service.clone()), cfg);
        out[i] = if open {
            let end = Duration::from_millis(1500);
            tokio::time::timeout(end, rpc_done(&c)).await.is_err()
        } else {
            invoke(&c, 600, vec![]).await.is_ok() // otherwise closed after the deadline
        };
        close_rpc(&c);
        close_rpc(&s);
    }
    out
}

#[tokio::test]
async fn with_a_replaced_key_an_open_node_is_closed_and_a_relay_takes_no_guests() {
    let (k, now) = keys_at(T0);
    renew("two", T0, RenewalChange::default(), &[&k]);
    let a = listen(config(1, &k, Profile::Classic)).await;
    assert_eq!(may(&a, "one").await, [true, true], "until the switch");
    now.store(T0 + RENEWAL_SPREAD_MS, SeqCst);
    assert_eq!(may(&a, "one").await, [false, false]);
    assert_eq!(may(&a, "two").await, [true, true]);
}

#[tokio::test]
async fn around_a_switch_a_node_is_found_in_the_lan_under_both_keys() {
    let (k, now) = keys_at(T0);
    renew("two", T0, RenewalChange::default(), &[&k]);
    let (one, two) = (net_key("one"), net_key("two"));
    let at = T0 + RENEWAL_SPREAD_MS;
    let of = k.clone();
    let r = serve_mdns(MdnsServeOptions {
        k_nets: Arc::new(move || announce_keys(&of, SWITCH_CLOCK_MS, SWITCH_CLOCK_MS)),
        peer: peer(1, Profile::Classic).clone(),
        tcp_port: 4100,
        ips: Arc::new(|| vec![ip_bytes("192.168.1.9").unwrap()]),
        bind: Some("127.0.0.1:0".parse().unwrap()),
        now: None,
    })
    .await
    .unwrap();
    // until the first answer; it waits long only for one that must come (PLANUNG CI43)
    let found = async |k_net: &Vec<u8>, comes: bool| {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let found = find_mdns(MdnsFindOptions {
            k_net: k_net.clone(),
            peer: peer(1, Profile::Classic).clone(),
            to: Some(r.addr),
            timeout: Duration::from_millis(if comes { 20_000 } else { 300 }),
            now_ms: None,
            found: Some(Arc::new(move |_: &[Vec<u8>]| {
                let _ = tx.send(());
            })),
        });
        tokio::select! {
            Some(()) = rx.recv() => true,
            l = found => !l.unwrap().is_empty(),
        }
    };
    let cases = [
        (at - SWITCH_CLOCK_MS - 1, vec![&one], [true, false]),
        (at - SWITCH_CLOCK_MS, vec![&one, &two], [true, true]),
        (at, vec![&two, &one], [true, true]),
        (at + SWITCH_CLOCK_MS - 1, vec![&two, &one], [true, true]),
        (at + SWITCH_CLOCK_MS, vec![&two], [false, true]),
    ];
    for (time, keys, want) in cases {
        now.store(time, SeqCst);
        let off = time as i64 - at as i64;
        let got = announce_keys(&k, SWITCH_CLOCK_MS, SWITCH_CLOCK_MS);
        assert_eq!(got.iter().collect::<Vec<_>>(), keys, "{off}");
        assert_eq!(
            [found(&one, want[0]).await, found(&two, want[1]).await],
            want,
            "{off}"
        );
    }
    // searching where a question tells nobody anything: the active key, then the older ones that
    // count
    assert_eq!(search_keys(&k, 2), [two.clone(), one]);
    now.store(at + RENEWAL_GRACE_MS, SeqCst);
    assert_eq!(search_keys(&k, 2), [two]);
    close_mdns(&r);
}

struct Node {
    n: RunningNode,
    dir: Dir,
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
    }
}

/// A node folder with the key "one"; `more` goes into node.json.
fn folder(name: &str, b: u8, more: serde_json::Value) -> Dir {
    let dir = std::env::temp_dir().join(format!("alligator-keys-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), format!("{b:02x}").repeat(32)).unwrap();
    let mut c = json!({"v": 1, "seed": "node.seed", "appKey": "one", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": []});
    let more = more.as_object().unwrap().clone();
    c.as_object_mut().unwrap().extend(more);
    std::fs::write(dir.join("node.json"), c.to_string()).unwrap();
    Dir(dir)
}

async fn node(name: &str, b: u8, ring: Option<&KeyRing>) -> Node {
    let more = json!({"invite": {"groups": ["visitors"]}, "limits": {"datalogTimeMs": 1000}});
    let dir = folder(name, b, more);
    if let Some(r) = ring {
        save_key_ring(&dir.0.join(RENEWALS_FILE), r).unwrap();
    }
    let n = run_node(&dir.0.join("node.json"), RunOptions::default()).await;
    Node { n: n.unwrap(), dir }
}

/// The text of an invitation that `admin.invites.create` makes at this node, with the key.
async fn created(node: &Node) -> String {
    let loaded = load_node_config(&node.dir.0.join("node.json")).unwrap();
    let setup = Arc::new(node_from_config(&loaded, now_ms()).unwrap());
    let id = setup.identity.peer_id.clone();
    let admin = create_admin(id, Profile::Classic, 0, None);
    let methods = admin_invite_methods(&setup, &admin, ADMIN_INVITE_IDS, None);
    let l = listen(plain(1, "one", None)).await;
    let hs = plain(9, "one", Some(peer(1, Profile::Classic)));
    let sc = connect_hello(l.addr.as_str(), &hs, &local()).await.unwrap();
    let c = serve_rpc(sc, None, RpcConfig::default());
    let service = create_service(methods).unwrap();
    let theirs = l.result(1).await.unwrap();
    let s = serve_rpc(theirs, Some(service), RpcConfig::default());
    let t = |s: &str| Value::Text(s.into());
    let arg = Value::Map(vec![
        (t("groups"), Value::Array(vec![t("visitors")])),
        (t("net"), Value::Bool(true)),
    ]);
    let made = invoke(&c, ADMIN_INVITE_IDS.create, vec![arg]).await;
    close_rpc(&c);
    close_rpc(&s);
    let Value::Map(m) = made.unwrap() else {
        panic!()
    };
    let text = m.into_iter().find(|(k, _)| *k == t("text"));
    let Some((_, Value::Text(text))) = text else {
        panic!()
    };
    text
}

/// An invitation written into the folder of the node, with this key or none.
fn invite(a: &Node, net: Option<&str>) -> String {
    let cfg = InviteConfig {
        groups: vec!["visitors".into()],
        confirm: false,
    };
    let host = InviteHost {
        dir: &a.dir.0,
        config: Some(&cfg),
        peer_id: &a.n.peer_id.0,
        app_key: net.unwrap_or_default(),
    };
    let c = InviteCreate {
        groups: vec!["visitors".into()],
        net: net.is_some(),
        ..Default::default()
    };
    let port = a.n.addresses[0].rsplit(':').next().unwrap();
    let at = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    let now = now_ms() as u64 / 1000;
    create_invite(&host, &[at], &c, now, None).unwrap().1
}

/// Who knows it or an older one that still counts is in the same network.
#[tokio::test]
async fn invitations_name_the_key_that_applies() {
    // renewed 8 days ago, so the new key took over yesterday
    let (renewed, _) = keys_at(0);
    let ago = now_ms() as u64 - 8 * DAY;
    renew("two", ago, RenewalChange::default(), &[&renewed]);
    let ring = renewed.ring.lock().unwrap().clone();
    let a = node("inviting", 1, Some(&ring)).await;
    let made = parse_invite(&created(&a).await).unwrap();
    assert_eq!(made.net.as_deref(), Some("two"));
    let knows = node("knows", 2, Some(&ring)).await;
    let away = node("away", 3, None).await;
    let accept = async |n: &Node, net: Option<&str>| {
        let r = accept_invite(&n.n, &invite(&a, net), None).await;
        r.map(|_| ()).map_err(|e| e.message.unwrap_or_default())
    };
    for net in ["one", "two"] {
        assert_eq!(accept(&knows, Some(net)).await, Ok(()), "{net}");
    }
    // away for long: a key it never heard of is another network, the old one still opens the
    // handshake
    let file = away.dir.0.join(RENEWALS_FILE);
    let other = Err("invitation for another network".to_string());
    assert_eq!(accept(&away, Some("two")).await, other);
    assert!(!file.exists());
    assert_eq!(accept(&away, None).await, Ok(()));
    // from now on it follows the node that invited it, which hands it the new key
    let end = Instant::now() + Duration::from_secs(20);
    while !file.exists() {
        assert!(Instant::now() < end, "it did not get the new key");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    for net in ["one", "two"] {
        assert_eq!(accept(&away, Some(net)).await, Ok(()), "{net}");
    }
}

#[test]
fn a_node_reads_renewals_key_and_a_broken_file_stops_the_start() {
    let dir = folder("reads", 1, json!({}));
    let path = dir.0.join("node.json");
    let active = |now: u64| {
        let loaded = load_node_config(&path).unwrap();
        let clock: Clock = Arc::new(move || now);
        active_key(
            &node_from_config_with(&loaded, now as i64, clock)
                .unwrap()
                .keys,
        )
    };
    let file = dir.0.join(RENEWALS_FILE);
    assert_eq!(active(T0 + 30 * DAY), "one");
    let (k, _) = keys_at(T0);
    renew("two", T0, RenewalChange::default(), &[&k]);
    save_key_ring(&file, &k.ring.lock().unwrap()).unwrap();
    assert_eq!(active(T0), "one");
    assert_eq!(active(T0 + 30 * DAY), "two");
    std::fs::write(&file, "nonsense").unwrap();
    let e = load_node_config(&path).err().unwrap().to_string();
    assert!(e.contains("renewals.key is broken"), "{e}");
}

/// Local tools reach the node also after the first key no longer counts.
#[test]
fn the_local_target_has_the_key_that_applies() {
    let dir = folder("target", 1, json!({"local": null}));
    let path: &Path = &dir.0.join("node.json");
    let key = || admin_client::local_target(path).unwrap().unwrap().app_key;
    assert_eq!(key(), "one");
    let (k, _) = keys_at(0);
    let ago = now_ms() as u64 - 8 * DAY;
    renew("two", ago, RenewalChange::default(), &[&k]);
    save_key_ring(&dir.0.join(RENEWALS_FILE), &k.ring.lock().unwrap()).unwrap();
    assert_eq!(key(), "two");
}
