//! A node that is not running, for the tests about renewing the network key.
#![allow(dead_code)]

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, OnceLock};

use alligator::issue::{Root, create_root};
use alligator::*;
use serde_json::{Value as J, json};

pub const DAY: u64 = 86_400_000;
/// 4 January 2027, 12:00 UTC.
pub const T0: u64 = 20_822 * DAY + DAY / 2;

pub fn id(b: u8) -> Identity {
    create_identity(&[b; 32], Profile::Classic).unwrap()
}

pub fn peer(b: u8) -> PeerId {
    id(b).peer_id
}

pub fn root(b: u8) -> Root {
    create_root(&[b; 32], Profile::Classic).unwrap()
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

pub struct Dir(pub PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn folder(b: u8, more: J) -> Dir {
    static COUNT: AtomicUsize = AtomicUsize::new(0);
    let (pid, i) = (std::process::id(), COUNT.fetch_add(1, SeqCst));
    let dir = std::env::temp_dir().join(format!("alligator-renew-{pid}-{i}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), format!("{b:02x}").repeat(32)).unwrap();
    let mut c = json!({"v": 1, "seed": "node.seed", "appKey": "one", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "roots": [], "mdns": false, "local": false,
        "invite": {"groups": ["family"]}, "limits": {"datalogTimeMs": 1000}});
    let more = more.as_object().unwrap().clone();
    c.as_object_mut().unwrap().extend(more);
    c.as_object_mut().unwrap().retain(|_, v| !v.is_null());
    std::fs::write(dir.join("node.json"), c.to_string()).unwrap();
    Dir(dir)
}

pub fn setup_of(dir: &Path, now: Clock) -> Arc<NodeSetup> {
    let loaded = load_node_config(&dir.join("node.json")).unwrap();
    let at = now() as i64;
    Arc::new(node_from_config_with(&loaded, at, now).unwrap())
}

pub fn trust_of(setup: Arc<NodeSetup>) -> KeyTrust {
    KeyTrust {
        own_root: own_root_of(&setup),
        setup,
        named: HashSet::new(),
        calls: OnceLock::new(),
    }
}

/// A node that is not running, with a clock that only moves when told, and how often it told the
/// others.
pub struct Bench {
    pub k: Arc<KeyRenew>,
    pub dir: Dir,
    pub at: Arc<AtomicU64>,
    pub told: Arc<AtomicUsize>,
}

pub struct Extra {
    pub more: J,
    pub devices: Vec<u8>,
    pub part: f64,
    pub now: u64,
}

impl Default for Extra {
    fn default() -> Self {
        Extra {
            more: json!({}),
            devices: vec![],
            part: 0.5,
            now: T0,
        }
    }
}

pub fn bench_with(b: u8, o: Extra) -> Bench {
    let dir = folder(b, o.more);
    if !o.devices.is_empty() {
        put_devices(
            &dir.0,
            o.devices.iter().map(|d| device(*d, false)).collect(),
        );
    }
    let at = Arc::new(AtomicU64::new(o.now));
    let of = at.clone();
    let setup = setup_of(&dir.0, Arc::new(move || of.load(SeqCst)));
    let told = Arc::new(AtomicUsize::new(0));
    let of = told.clone();
    let changed = Box::new(move || {
        of.fetch_add(1, SeqCst);
    });
    let k = create_key_renew(Arc::new(trust_of(setup)), changed, Some(o.part));
    Bench { k, dir, at, told }
}

/// The node started again from its folder: what it had not written is gone.
pub fn again(x: Bench) -> Bench {
    let of = x.at.clone();
    let setup = setup_of(&x.dir.0, Arc::new(move || of.load(SeqCst)));
    let told = Arc::new(AtomicUsize::new(0));
    let of = told.clone();
    let changed = Box::new(move || {
        of.fetch_add(1, SeqCst);
    });
    let k = create_key_renew(Arc::new(trust_of(setup)), changed, Some(0.5));
    Bench { k, told, ..x }
}

pub fn bench(b: u8, devices: &[u8]) -> Bench {
    let devices = devices.to_vec();
    bench_with(
        b,
        Extra {
            devices,
            ..Default::default()
        },
    )
}

pub fn put_devices(dir: &Path, devices: Vec<OwnDevice>) {
    let gone = vec![];
    save_invite_devices(dir, &InviteDevices { devices, gone }).unwrap();
}

impl Bench {
    pub fn now(&self) -> u64 {
        self.at.load(SeqCst)
    }

    pub fn wait(&self, ms: u64) {
        self.at.fetch_add(ms, SeqCst);
    }

    pub fn told(&self) -> usize {
        self.told.load(SeqCst)
    }

    pub fn setup(&self) -> &NodeSetup {
        &self.k.trust.setup
    }

    pub fn ring(&self) -> KeyRing {
        self.setup().keys.ring.lock().unwrap().clone()
    }

    pub fn active(&self) -> String {
        ring_at(&self.ring(), self.now()).active
    }

    pub fn newest(&self) -> RenewalKey {
        ring_keys(&self.ring())[0]
    }

    pub fn renewals(&self) -> usize {
        self.ring().renewals.len()
    }

    pub fn out(&self, b: u8) -> bool {
        is_excluded(&self.ring(), &peer(b).0)
    }

    /// The states in the file `renewals.todo`.
    pub fn todo(&self) -> Vec<KeyTodoState> {
        let t = load_key_todo(&self.dir.0).unwrap();
        t.peers.iter().map(|p| p.state).collect()
    }

    pub fn status(&self, name: &str) -> Value {
        get(&key_status(&self.k), name)
    }

    pub fn duty(&self) {
        key_duty(&self.k).unwrap();
    }

    pub fn lost(&self, b: u8, reported: bool) -> bool {
        device_lost(&self.k, &peer(b), reported).unwrap()
    }

    pub fn renew(&self, c: KeyRenewRequest) -> Option<u64> {
        request_renewal(&self.k, &c).unwrap().from
    }

    /// The other devices the answer names.
    pub fn also(&self, c: KeyRenewRequest) -> Vec<PeerId> {
        request_renewal(&self.k, &c).unwrap().also
    }

    pub fn refuses(&self, c: KeyRenewRequest, why: &str) {
        let e = request_renewal(&self.k, &c).unwrap_err();
        let m = e.message.unwrap_or_default();
        assert!(e.code == CODE_BAD_REQUEST && m.contains(why), "{m}");
    }

    /// Somebody has renewed with what this node knows, and nobody asks whether that counts.
    pub fn knows(&self, signer: &RenewalSigner, c: RenewalChange) {
        let mut ring = self.setup().keys.ring.lock().unwrap();
        let (e, key) = make_renewal(&ring, signer, self.now(), &c, None).unwrap();
        let trust = Some(Default::default());
        let got = take_renewal(&mut ring, &e, &[key], self.now(), |_, _| trust);
        assert_eq!(got, TakeResult::Ok);
    }

    /// Takes a renewal somebody has made, as if `from` had handed it over.
    pub fn take(&self, from: Option<u8>, e: &RenewalEntry, key: &str) -> TakeResult {
        let from = from.map(peer);
        take_trusted(
            &self.k.trust,
            from.as_ref(),
            e,
            &[],
            &[key.to_string()],
            self.now(),
        )
    }
}

/// All keys the ring has.
pub fn keys_of(r: &KeyRing) -> Vec<String> {
    r.keys.values().map(|k| k.key.clone()).collect()
}

/// Hands over what `from` knows, as `node.key.sync` does.
pub fn tell(from: &Bench, to: &Bench) -> Vec<TakeResult> {
    let by = &from.setup().identity.peer_id;
    let keys = keys_of(&from.ring());
    let take =
        |x: &KnownRenewal| take_trusted(&to.k.trust, Some(by), &x.entry, &x.by, &keys, to.now());
    offered_renewals(&from.k.trust).iter().map(take).collect()
}

pub fn get(v: &Value, k: &str) -> Value {
    let Value::Map(m) = v else {
        panic!("no map: {v:?}")
    };
    let field = m.iter().find(|(x, _)| *x == Value::Text(k.into()));
    field.unwrap_or_else(|| panic!("{k} missing")).1.clone()
}

pub fn n(x: u64) -> Value {
    Value::Int(x.into())
}

pub fn list(x: Vec<Value>) -> Value {
    Value::Array(x)
}

/// An entry of `out` or `waiting` in the status.
pub fn since(b: u8, time: u64) -> Value {
    Value::Map(vec![
        (Value::Text("peer".into()), Value::Bytes(peer(b).0)),
        (Value::Text("time".into()), n(time)),
    ])
}

pub fn out(of: &[u8]) -> KeyRenewRequest {
    KeyRenewRequest {
        out: of.iter().map(|b| peer(*b)).collect(),
        ..Default::default()
    }
}

pub fn later(c: KeyRenewRequest) -> KeyRenewRequest {
    KeyRenewRequest { later: true, ..c }
}

pub const DONE: KeyTodoState = KeyTodoState::Done;
pub const WAIT: KeyTodoState = KeyTodoState::Wait;
