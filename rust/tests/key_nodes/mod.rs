//! Nodes on 127.0.0.1 for the tests of the handover of network keys.
#![allow(dead_code)]

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use alligator::issue::{Grant, Root, create_root, grant_code, issue_code};
use alligator::run::{RunOptions, RunningNode, close_node, node_dial, run_node};
use alligator::*;
use serde_json::{Value as J, json};

pub const HOUR: u64 = 3_600_000;
pub const DAY: u64 = 24 * HOUR;
/// The root of the network, and one it does not know.
pub const ROOT: u8 = 90;
pub const OTHER: u8 = 91;

pub fn real_now() -> u64 {
    now_ms() as u64
}

pub fn id(b: u8) -> Identity {
    create_identity(&[b; 32], Profile::Classic).unwrap()
}

pub fn peer(b: u8) -> PeerId {
    id(b).peer_id
}

pub fn root(b: u8) -> Root {
    create_root(&[b; 32], Profile::Classic).unwrap()
}

pub struct Dir(pub PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The folder of a node with the key `one`; without `roots` in `more` it trusts the root `ROOT`.
pub fn folder(b: u8, more: J) -> Dir {
    static COUNT: AtomicUsize = AtomicUsize::new(0);
    let (pid, i) = (std::process::id(), COUNT.fetch_add(1, SeqCst));
    let dir = std::env::temp_dir().join(format!("alligator-share-{pid}-{i}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), format!("{b:02x}").repeat(32)).unwrap();
    let mut c = json!({"v": 1, "seed": "node.seed", "appKey": "one", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "roots": [root_id_text(&root(ROOT).root_id)],
        "mdns": false, "local": false, "limits": {"datalogTimeMs": 1000}});
    let more = more.as_object().unwrap().clone();
    c.as_object_mut().unwrap().extend(more);
    std::fs::write(dir.join("node.json"), c.to_string()).unwrap();
    Dir(dir)
}

/// A token of the root `r` for the peer `b`, valid for so many hours; `check` limits it.
pub fn grant_with(r: u8, b: u8, right: &str, hours: i64, check: &str) -> TokenBundle {
    let g = Grant {
        holder: peer(b).0,
        rights: vec![right.into()],
        expires: Some(now_ms() / 1000 + hours * 3600),
        ..Default::default()
    };
    issue_code(&root(r), &format!("{}\n{check}", grant_code(&g).unwrap())).unwrap()
}

pub fn grant(r: u8, b: u8, right: &str, hours: i64) -> TokenBundle {
    grant_with(r, b, right, hours, "")
}

pub fn hold(dir: &Dir, b: &TokenBundle) {
    save_held(&held_dir(&dir.0.join("node.json")), b).unwrap();
}

/// A ring renewed once more; the key and the signer as given.
pub fn renewed(
    from: &KeyRing,
    key: &str,
    s: &RenewalSigner,
    c: RenewalChange,
    now: u64,
) -> KeyRing {
    let mut ring = from.clone();
    let (entry, key) = make_renewal(&ring, s, now, &c, Some(key.into())).unwrap();
    let r = take_renewal(&mut ring, &entry, &[key], now, |_, _| {
        Some(Default::default())
    });
    assert_eq!(r, TakeResult::Ok);
    ring
}

/// [`renewed`] by the root of the network, now.
pub fn by_root(from: &KeyRing, key: &str, c: RenewalChange) -> KeyRing {
    let root = root(ROOT);
    renewed(from, key, &RenewalSigner::Root(&root), c, real_now())
}

pub fn one() -> KeyRing {
    create_key_ring("one")
}

pub fn out(id: Vec<u8>) -> RenewalChange {
    RenewalChange {
        out: vec![id],
        ..Default::default()
    }
}

pub fn put(dir: &Dir, r: &KeyRing) {
    save_key_ring(&dir.0.join(RENEWALS_FILE), r).unwrap();
}

/// Has the node written that it knows of a renewal?
pub fn has(dir: &Dir) -> bool {
    dir.0.join(RENEWALS_FILE).exists()
}

pub fn ring_of(dir: &Dir) -> KeyRing {
    load_key_ring(&dir.0.join(RENEWALS_FILE), "one").unwrap()
}

/// The keys the file of a node names, newest first.
pub fn keys_of(dir: &Dir) -> Vec<String> {
    ring_at(&ring_of(dir), real_now()).accept
}

pub async fn until(what: &str, ok: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !ok() {
        assert!(Instant::now() < end, "not reached: {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Long enough for a comparison that must not hand over anything.
pub async fn quiet() {
    tokio::time::sleep(Duration::from_millis(300)).await;
}

/// A running node, closed at the end of its test.
pub struct Node(pub RunningNode);

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.0);
    }
}

pub async fn start_with(dir: &Dir, now: Option<Clock>) -> Node {
    let options = RunOptions {
        key_tick: Some(Duration::from_millis(20)),
        now,
        ..Default::default()
    };
    Node(run_node(&dir.0.join("node.json"), options).await.unwrap())
}

pub async fn start(dir: &Dir) -> Node {
    start_with(dir, None).await
}

pub async fn try_dial(from: &Node, to: &Node) -> Option<RpcConn> {
    let port = to.0.addresses[0].rsplit(':').next().unwrap();
    let at = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    node_dial(&from.0, &to.0.peer_id, &[at]).await.ok()
}

pub async fn dial(from: &Node, to: &Node) -> RpcConn {
    try_dial(from, to).await.expect("no connection")
}

pub fn list(x: Vec<Value>) -> Value {
    Value::Array(x)
}

pub fn text(s: &str) -> Value {
    Value::Text(s.into())
}

pub fn id_value(e: &RenewalEntry) -> Value {
    Value::Bytes(renewal_id(&e.note).to_vec())
}

/// `[renewal-entry, [* appKey], renewal-path]` as it goes over the wire, without a path.
pub fn item(e: &RenewalEntry, keys: &[&str]) -> Value {
    let keys = keys.iter().map(|k| text(k)).collect();
    list(vec![renewal_entry_value(e), list(keys), list(vec![])])
}

/// Calls the method by hand: how many renewals the callee wants (`None`: the call ended without an
/// item), and how many items come after `send`; or the code of the error.
pub async fn ask(
    c: &RpcConn,
    ids: Vec<Value>,
    send: Vec<Value>,
) -> Result<(Option<usize>, usize), u64> {
    let code = |e: CallError| e.code;
    let st = open_stream_name(c, KEY_SYNC, vec![list(ids)]);
    let st = st.await.map_err(code)?;
    let Some(want) = stream_recv(&st).await.map_err(code)? else {
        stream_result(&st).await.map_err(code)?;
        return Ok((None, 0));
    };
    let Value::Array(want) = want else {
        panic!("{want:?}")
    };
    for x in send {
        // a call that has ended says so below
        let _ = stream_send(&st, x).await;
    }
    let _ = stream_close_send(&st);
    let mut items = 0;
    while stream_recv(&st).await.map_err(code)?.is_some() {
        items += 1;
    }
    stream_result(&st).await.map_err(code)?;
    Ok((Some(want.len()), items))
}

pub fn made(from: &KeyRing, s: &RenewalSigner, now: u64, key: &str) -> RenewalEntry {
    let c = RenewalChange::default();
    let (e, _) = make_renewal(from, s, now, &c, Some(key.into())).unwrap();
    e
}

/// The rules of a node that is not running.
pub fn trust_of(dir: &Dir) -> KeyTrust {
    trust_at(dir, Arc::new(real_now))
}

pub fn trust_at(dir: &Dir, now: Clock) -> KeyTrust {
    let loaded = load_node_config(&dir.0.join("node.json")).unwrap();
    let setup = Arc::new(node_from_config_with(&loaded, now_ms(), now).unwrap());
    KeyTrust {
        own_root: own_root_of(&setup),
        setup,
        named: HashSet::new(),
        calls: OnceLock::new(),
    }
}

pub fn itself(identity: &Identity) -> RenewalSigner<'_> {
    RenewalSigner::Identity {
        identity,
        token: None,
    }
}

/// The invitation root of the device `b`.
pub fn device_root(b: u8) -> Root {
    root(b + 100)
}

pub fn device(b: u8, lost: bool) -> OwnDevice {
    OwnDevice {
        peer: peer(b).0,
        root_id: device_root(b).root_id,
        lost,
        todo: vec![],
    }
}

pub fn with_devices(dir: &Dir, devices: &[(u8, bool)]) {
    put_devices(dir, devices.iter().map(|(b, lost)| device(*b, *lost)));
}

pub fn put_devices(dir: &Dir, devices: impl Iterator<Item = OwnDevice>) {
    let own = InviteDevices {
        devices: devices.collect(),
        gone: vec![],
    };
    save_invite_devices(&dir.0, &own).unwrap();
}
