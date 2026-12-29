//! Accesses in the audit log, `log.access` (SPEC 9.3, PLANUNG LF10 to LF13). Same cases as
//! js/src/audit-access.test.ts and go/audit_access_test.go.

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

/// 2027-01-01T12:00:00Z
const T0: i64 = 1_798_804_800_000;

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An empty folder that goes away after the test.
fn temp_dir(name: &str) -> Dir {
    let name = format!("alligator-audit-access-{name}-{}", std::process::id());
    let dir = std::env::temp_dir().join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    Dir(dir)
}

fn with_access(on: bool) -> Option<LogConfig> {
    Some(LogConfig {
        access: on,
        ..LogConfig::default()
    })
}

fn names(dir: PathBuf) -> Vec<String> {
    let files = std::fs::read_dir(dir).unwrap();
    let mut v: Vec<String> = files
        .map(|f| f.unwrap().file_name().into_string().unwrap())
        .collect();
    v.sort();
    v
}

fn details(entries: &[AuditEntry]) -> Vec<&str> {
    entries.iter().map(|e| e.detail.as_str()).collect()
}

#[test]
fn off_is_off() {
    let dir = temp_dir("off");
    let o = AuditOptions {
        dir: Some(dir.0.clone()),
        ..Default::default()
    };
    let mut l = create_audit_log(o, T0).unwrap();
    let peer = id(&S1).0;
    let ip = Some("192.0.2.7");
    assert_eq!(audit(&mut l, "open", Some(&peer), ip, "in", T0), "off");
    assert_eq!(audit(&mut l, "call", Some(&peer), None, "echo", T0), "off");
    assert_eq!(read_audit(&l, 0), vec![]);
    assert!(!dir.0.join("access").exists());
}

/// Own rate, own bytes per day (LF12).
#[test]
fn many_accesses_displace_nothing() {
    let dir = temp_dir("many");
    let o = AuditOptions {
        dir: Some(dir.0.clone()),
        log: with_access(true),
        rate: 5,
        day_bytes: 300,
        key: None,
    };
    let mut l = create_audit_log(o, T0).unwrap();
    let peer = id(&S1).0;
    let mut put =
        |kind: &str, at: i64| audit(&mut l, kind, Some(&peer), None, "contacts.put", T0 + at);
    // rate: the sixth of a second is too many, but only for accesses
    for i in 0..20 {
        assert_eq!(put("call", i), if i < 5 { "ok" } else { "dropped" }, "{i}");
    }
    assert_eq!(put("forbidden", 30), "ok");
    // day: accesses until nothing fits any more
    for s in 1..10 {
        put("call", s * 1000);
    }
    assert_eq!(put("call", 11_000), "dropped");
    assert_eq!(put("forbidden", 11_000), "ok");
    // the next day says how many accesses are missing, with its own text
    assert_eq!(put("call", DAY_MS), "ok");
    let all = read_audit(&l, 0);
    assert_eq!(all.iter().filter(|e| e.kind == "forbidden").count(), 2);
    let next = read_audit(&l, T0 + DAY_MS - 1);
    let kinds: Vec<&str> = next.iter().map(|e| e.kind.as_str()).collect();
    assert_eq!(
        kinds,
        ["dropped", "call"],
        "nothing dropped among the refused ones"
    );
    let (n, unit) = next[0].detail.split_once(' ').unwrap();
    assert!(n.parse::<u32>().unwrap() > 0 && unit == "access");
    assert_eq!(names(dir.0.join("access")), ["2027-01-01", "2027-01-02"]);
}

/// Both parts are read together by time and follow the same periods (LF13).
#[test]
fn both_parts_together() {
    let dir = temp_dir("both");
    let open = |access: bool, now: i64| {
        let o = AuditOptions {
            dir: Some(dir.0.clone()),
            log: Some(LogConfig {
                keep_days: 10,
                ip_days: 2,
                access,
            }),
            ..Default::default()
        };
        create_audit_log(o, now).unwrap()
    };
    let peer = id(&S1).0;
    let mut l = open(true, T0);
    for (kind, ip, detail, at) in [
        ("forbidden", None, "a", 0),
        ("open", Some("192.0.2.7"), "in", 0),
        ("call", None, "b", 2),
        ("forbidden", None, "c", 1),
        ("call", None, "d", DAY_MS),
    ] {
        assert_eq!(audit(&mut l, kind, Some(&peer), ip, detail, T0 + at), "ok");
    }
    assert_eq!(details(&read_audit(&l, 0)), ["a", "in", "c", "b", "d"]);
    assert_eq!(details(&audit_entries(&l, 0)), ["a", "in", "c", "b", "d"]);
    assert_eq!(audit_days(&l, 0), ["2027-01-01", "2027-01-02"]);
    assert_eq!(details(&read_audit_day(&l, "2027-01-02", 0)), ["d"]);
    // switched off: what is there stays readable and goes when it is due
    let now = T0 + 3 * DAY_MS;
    let mut l = open(false, now);
    assert_eq!(audit(&mut l, "call", None, None, "e", now), "off");
    let left = read_audit(&l, 0);
    let opened = left.iter().find(|e| e.kind == "open").unwrap();
    assert_eq!(opened.ip.as_deref(), Some("192.0.2.0/24"));
    prune_audit(&mut l, T0 + 12 * DAY_MS);
    assert_eq!(read_audit(&l, 0), vec![]);
    assert_eq!(names(dir.0.join("access")), ["truncated"]);
}

// ---- From real connections ----

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn hs(seed: &'static [u8; 32], remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn token(rights: &[&str]) -> TokenBundle {
    let holder = hex::encode(id(&S1).0);
    let rights = rights.iter().map(|r| format!(" right(\"{r}\");"));
    let code = format!("holder(hex:{holder});{}", rights.collect::<String>());
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder().code(code.as_str()).unwrap();
    TokenBundle {
        token: b.build(&key).unwrap().to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

fn service() -> Arc<Service> {
    let echo = |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) };
    let ok = |_c: Call| async move { Ok(Value::Text("ok".into())) };
    let args = serde_json::json!({"args": {"t": "tuple", "elems": [{"t": "str"}]}});
    let method = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    create_service(vec![
        ServiceMethod {
            describe: Some(admin_client::json_to_value(&args)),
            ..method("echo", 8, handler(echo))
        },
        method("secret", 9, handler(ok)),
        method("notice", 10, notify_handler(ok)),
        method("admin.status", 40, handler(ok)),
        method("node.nat.observed", 60, handler(ok)),
    ])
    .unwrap()
}

fn access(open: bool) -> Arc<Access> {
    let limits = AuthorizerLimits {
        time_ms: 1000,
        ..DEFAULT_AUTHORIZER_LIMITS
    };
    let mut az = new_authorizer(Profile::Classic, &id(&S2).0, &[], &[], limits, &[]).unwrap();
    add_own_root(&mut az, &ROOT).unwrap();
    let store = create_token_store(None, 10).unwrap();
    create_access(az, open, store, Duration::from_secs(5))
}

type Log = Arc<Mutex<AuditLog>>;

fn new_log(dir: Option<PathBuf>) -> Log {
    let o = AuditOptions {
        dir,
        log: with_access(true),
        ..Default::default()
    };
    Arc::new(Mutex::new(create_audit_log(o, now_ms()).unwrap()))
}

async fn start(log: &Log, access: Option<Arc<Access>>) -> String {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let log = log.clone();
    let cfg = NodeConfig {
        handshake: hs(&S2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            access: access.clone(),
            audit: Some(log.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, service(), cfg));
    addr
}

async fn dial(addr: &str, rpc: RpcConfig) -> RpcConn {
    let svc = service();
    let hello = Hello {
        manifest_hash: svc.manifest_hash.clone(),
        token_refs: token_refs_of(&rpc.tokens),
        ..Hello::default()
    };
    let server: &'static PeerId = Box::leak(Box::new(id(&S2)));
    let mut sc = connect_hello(addr, &hs(&S1, Some(server)), &hello)
        .await
        .unwrap();
    // it counts at the other side from its first message on
    let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
    send(&mut sc, &pad).await.unwrap();
    serve_rpc(sc, Some(svc), rpc)
}

fn with_tokens(tokens: Vec<TokenBundle>) -> RpcConfig {
    RpcConfig {
        tokens,
        ..RpcConfig::default()
    }
}

fn shown(log: &Log) -> Vec<(String, Option<String>, String)> {
    let entries = audit_entries(&log.lock().unwrap(), 0).into_iter();
    entries.map(|e| (e.kind, e.ip, e.detail)).collect()
}

/// An expected entry; `open` has the IP address, the others do not.
fn entry(kind: &str, detail: &str) -> (String, Option<String>, String) {
    let ip = (kind == "open").then(|| "127.0.0.1".to_string());
    (kind.into(), ip, detail.into())
}

/// Waits up to 5 s for this many entries.
async fn wait_for(log: &Log, n: usize) {
    for _ in 0..250 {
        if shown(log).len() >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn code(r: Result<Value, CallError>) -> Option<u64> {
    r.err().map(|e| e.code)
}

/// One entry per admitted connection and accepted call, never an argument (LF11).
#[tokio::test]
async fn closed_mode() {
    let dir = temp_dir("closed");
    let log = new_log(Some(dir.0.clone()));
    let addr = start(&log, Some(access(false))).await;
    let c = dial(
        &addr,
        with_tokens(vec![token(&["echo", "notice", "admin.status"])]),
    )
    .await;
    let echo = invoke_name(&c, "echo", vec![text("a private text")]).await;
    assert_eq!(echo, Ok(text("a private text")));
    let wrong = invoke_name(&c, "echo", vec![Value::Int(5)]).await;
    assert_eq!(code(wrong), Some(CODE_BAD_REQUEST));
    // a later millisecond than echo: at the same time the other entries come before the accesses (9.3)
    tokio::time::sleep(Duration::from_millis(20)).await;
    let secret = invoke_name(&c, "secret", vec![text("another secret")]).await;
    assert_eq!(code(secret), Some(CODE_FORBIDDEN));
    notify_id(&c, 10, vec![text("quiet words")]).await.unwrap();
    for name in ["admin.status", "node.nat.observed"] {
        assert_eq!(invoke_name(&c, name, vec![]).await, Ok(text("ok")));
    }
    let want = [
        entry("open", "in"),
        entry("call", "echo"),
        entry("forbidden", "secret"),
        entry("call", "notice"),
        entry("call", "admin.status"),
    ];
    assert_eq!(shown(&log), want);
    let l = log.lock().unwrap();
    let pseudonym = audit_pseudonym(&l.keys.last().unwrap().1, &id(&S1).0);
    let mut entries = audit_entries(&l, 0).into_iter();
    assert!(entries.all(|e| e.peer.as_ref() == Some(&pseudonym)));
    // not in the files either: no argument, no result, no peer ID
    let files: Vec<Vec<u8>> = [dir.0.clone(), dir.0.join("access")]
        .iter()
        .flat_map(|d| std::fs::read_dir(d).unwrap())
        .filter_map(|f| std::fs::read(f.unwrap().path()).ok())
        .collect();
    assert!(files.len() >= 3);
    let peer = id(&S1).0;
    for secret in [
        &b"a private text"[..],
        b"another secret",
        b"quiet words",
        &peer,
    ] {
        let found = |f: &Vec<u8>| f.windows(secret.len()).any(|w| w == secret);
        assert!(!files.iter().any(found));
    }
}

#[tokio::test]
async fn no_entry_before_admission() {
    let log = new_log(None);
    let addr = start(&log, Some(access(false))).await;
    let c = dial(&addr, RpcConfig::default()).await;
    let c2 = c.clone();
    let answer = tokio::spawn(async move { invoke_name(&c2, "echo", vec![text("x")]).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(shown(&log), []);
    present_tokens(&c, &[token(&["echo"])]).await.unwrap();
    assert_eq!(answer.await.unwrap(), Ok(text("x")));
    assert_eq!(shown(&log), [entry("open", "in"), entry("call", "echo")]);
}

#[tokio::test]
async fn open_mode_own_connections_and_the_local_transport() {
    let (log, own, local) = (new_log(None), new_log(None), new_log(None));
    let addr = start(&log, Some(access(true))).await;
    let rpc = RpcConfig {
        access: Some(access(true)),
        audit: Some(own.clone()),
        ..RpcConfig::default()
    };
    let _c = dial(&addr, rpc).await;
    // without access checks, as over the local transport (11.1)
    let l = dial(&start(&local, None).await, RpcConfig::default()).await;
    assert_eq!(
        invoke_name(&l, "admin.status", vec![]).await,
        Ok(text("ok"))
    );
    wait_for(&log, 1).await;
    wait_for(&own, 1).await;
    assert_eq!(shown(&log), [entry("open", "in")]);
    let of = |log: &Log| -> Vec<(String, String)> {
        shown(log).into_iter().map(|(k, _, d)| (k, d)).collect()
    };
    let pair = |k: &str, d: &str| (k.to_string(), d.to_string());
    assert_eq!(of(&own), [pair("open", "out")]);
    assert_eq!(
        of(&local),
        [pair("open", "local"), pair("call", "admin.status")]
    );
}
