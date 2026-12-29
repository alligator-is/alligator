//! Admin API, read part (step 3b.1), like js/src/admin.test.ts: node with seed 2,
//! root seed 7, admin seed 1, other peer seed 3.

use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

static S1: [u8; 32] = [1; 32];
static S3: [u8; 32] = [3; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn root_id() -> Vec<u8> {
    let mut r = vec![0xed, 0x01];
    r.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    r
}

fn token(holder: &[u8; 32], code: &str) -> TokenBundle {
    let h: String = id(holder).0.iter().map(|b| format!("{b:02x}")).collect();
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
    addr: String,
    server: &'static PeerId,
    svc: Arc<Service>,
    admin: Arc<AdminState>,
    dir: PathBuf,
}

impl Drop for Node {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn start(name: &str) -> Node {
    let dir = std::env::temp_dir().join(format!("alligator-admin-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), "02".repeat(32) + "\n").unwrap();
    let json = format!(
        r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "roots": ["{}"]}}"#,
        root_id_text(&root_id())
    );
    std::fs::write(dir.join("node.json"), json).unwrap();
    let n = load_node_config(&dir.join("node.json")).unwrap();
    let n = Arc::new(node_from_config(&n, now_ms()).unwrap());
    let admin = create_admin(
        n.identity.peer_id.clone(),
        Profile::Classic,
        0,
        Some(n.audit.clone()),
    );
    let mut methods = vec![
        ServiceMethod {
            name: "echo".into(),
            id: 8,
            handler: handler(|c: Call| async move {
                Ok(c.args.into_iter().next().unwrap_or(Value::Null))
            }),
            describe: None,
        },
        ServiceMethod {
            name: "secret".into(),
            id: 10,
            handler: handler(|_c: Call| async move { Ok(Value::Text("secret".into())) }),
            describe: None,
        },
    ];
    methods.extend(admin_methods(&admin, ADMIN_IDS));
    let svc = create_service(methods).unwrap();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let server: &'static PeerId = Box::leak(Box::new(n.identity.peer_id.clone()));
    let (n2, a2) = (n.clone(), admin.clone());
    let cfg = NodeConfig {
        handshake: n.handshake,
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: n.limits,
        rpc: Arc::new(move || node_rpc_config(&n2)),
        on_conn: Some(Arc::new(move |c| track_conn(&a2, &c, "in"))),
    };
    tokio::spawn(serve_listener(ln, svc.clone(), cfg));
    Node {
        addr,
        server,
        svc,
        admin,
        dir,
    }
}

async fn dial(n: &Node, seed: &'static [u8; 32], tokens: Vec<TokenBundle>) -> RpcConn {
    let hello = Hello {
        manifest_hash: n.svc.manifest_hash.clone(),
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let hs = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote: Some(n.server),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let mut sc = connect_hello(&n.addr, &hs, &hello).await.unwrap();
    // it counts at the other side from its first message on
    let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
    send(&mut sc, &pad).await.unwrap();
    serve_rpc(
        sc,
        Some(n.svc.clone()),
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

fn get<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    match v {
        Value::Map(m) => m.iter().find(|(x, _)| *x == t(k)).map(|(_, v)| v),
        _ => None,
    }
}

async fn next(s: &Stream) -> Value {
    tokio::time::timeout(Duration::from_secs(3), stream_recv(s))
        .await
        .expect("timeout")
        .unwrap()
        .expect("stream ended too early")
}

async fn wait_for(what: &str, ok: impl Fn() -> bool) {
    for _ in 0..100 {
        if ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("{what}");
}

#[tokio::test]
async fn status_peers_and_log() {
    let n = start("read").await;
    let c = dial(&n, &S1, vec![token(&S1, r#"right_prefix("admin.");"#)]).await;
    let st = invoke_name(&c, "admin.status", vec![]).await.unwrap();
    let Value::Map(m) = &st else { panic!() };
    let mut keys: Vec<String> = m
        .iter()
        .map(|(k, _)| match k {
            Value::Text(s) => s.clone(),
            _ => panic!(),
        })
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "addresses",
            "connections",
            "metadata-level",
            "peer-id",
            "profile",
            "reach",
            "uptime-s",
            "version"
        ]
    );
    assert_eq!(get(&st, "version"), Some(&t("alligator/2")));
    assert_eq!(get(&st, "profile"), Some(&t("classic")));
    assert_eq!(get(&st, "peer-id"), Some(&Value::Bytes(n.server.0.clone())));
    assert_eq!(get(&st, "connections"), Some(&Value::Int(1)));

    let peers = open_stream_name(&c, "admin.peers", vec![Value::Bool(false)])
        .await
        .unwrap();
    let p = next(&peers).await;
    assert_eq!(get(&p, "peer-id"), Some(&Value::Bytes(id(&S1).0)));
    assert_eq!(get(&p, "direction"), Some(&t("in")));
    assert_eq!(get(&p, "open-calls"), Some(&Value::Int(1)));
    let Some(Value::Text(a)) = get(&p, "address") else {
        panic!()
    };
    assert!(a.starts_with("127.0.0.1:"), "{a}");
    assert_eq!(stream_result(&peers).await, Ok(Value::Int(1)));

    let r = invoke_name(&c, "secret", vec![]).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_FORBIDDEN));
    let log = open_stream_name(&c, "admin.log", vec![Value::Int(0), Value::Bool(false)])
        .await
        .unwrap();
    let Value::Array(e) = next(&log).await else {
        panic!()
    };
    assert_eq!((&e[1], &e[4]), (&t("forbidden"), &t("secret")));
    assert_eq!(stream_result(&log).await, Ok(Value::Int(1)));
    // negative, and a float instead of a uint (SPEC 5.4)
    for since in [Value::Int(-1), Value::Float(-0.0)] {
        let bad = open_stream_name(&c, "admin.log", vec![since, Value::Bool(false)])
            .await
            .unwrap();
        assert_eq!(
            stream_result(&bad).await.err().map(|e| e.code),
            Some(CODE_BAD_REQUEST)
        );
    }
    let other = dial(&n, &S3, vec![token(&S3, r#"right("echo");"#)]).await;
    let r = invoke_name(&other, "admin.status", vec![]).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_FORBIDDEN));
    close_rpc(&c);
    close_rpc(&other);
}

#[tokio::test]
async fn peers_live() {
    let n = start("peers").await;
    let c = dial(&n, &S1, vec![token(&S1, r#"right_prefix("admin.");"#)]).await;
    let peers = open_stream_name(&c, "admin.peers", vec![Value::Bool(true)])
        .await
        .unwrap();
    assert_eq!(get(&next(&peers).await, "end"), None);
    let other = dial(&n, &S3, vec![]).await;
    let new = next(&peers).await;
    assert_eq!(get(&new, "peer-id"), Some(&Value::Bytes(id(&S3).0)));
    assert_eq!(get(&new, "end"), None);
    close_rpc(&other);
    let end = next(&peers).await;
    assert_eq!(get(&end, "peer-id"), Some(&Value::Bytes(id(&S3).0)));
    assert!(matches!(get(&end, "end"), Some(Value::Int(_))));
    stream_cancel(&peers);
    assert!(stream_result(&peers).await.is_err());
    wait_for("no watcher", || admin_watchers(&n.admin) == 0).await;
    close_rpc(&c);
}

#[tokio::test]
async fn log_live() {
    let n = start("log").await;
    let c = dial(&n, &S1, vec![token(&S1, r#"right_prefix("admin.");"#)]).await;
    let log = open_stream_name(
        &c,
        "admin.log",
        vec![Value::Int(now_ms() as i128), Value::Bool(true)],
    )
    .await
    .unwrap();
    let r = invoke_name(&c, "secret", vec![t("x")]).await;
    assert_eq!(r.err().map(|e| e.code), Some(CODE_FORBIDDEN));
    let Value::Array(e) = next(&log).await else {
        panic!()
    };
    assert_eq!((&e[1], &e[4]), (&t("forbidden"), &t("secret")));
    stream_cancel(&log);
    assert!(stream_result(&log).await.is_err());
    let audit = n.admin.audit.clone().unwrap();
    wait_for("no listener", || {
        audit_listeners(&audit.lock().unwrap()) == 0
    })
    .await;
    close_rpc(&c);
}

#[test]
fn read_audit_broken_end() {
    let dir = std::env::temp_dir().join(format!("alligator-audit-read-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let day = 1_797_768_000_000; // 2026-12-20 12:00 UTC
    let mut l = create_audit_log(
        AuditOptions {
            dir: Some(dir.clone()),
            ..Default::default()
        },
        day,
    )
    .unwrap();
    audit(&mut l, "token", None, None, "a", day);
    audit(&mut l, "token", None, None, "b", day + 1);
    audit(&mut l, "token", None, None, "c", day + 86_400_000);
    let broken = encode_value(&audit_entry_value(&AuditEntry {
        time: day + 2,
        kind: "token".into(),
        peer: None,
        ip: None,
        detail: "d".into(),
    }))
    .unwrap();
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .open(dir.join("2026-12-20"))
        .unwrap()
        .write_all(&broken[..5])
        .unwrap();
    let d = |es: Vec<AuditEntry>| es.into_iter().map(|e| e.detail).collect::<String>();
    assert_eq!(d(read_audit(&l, 0)), "abc");
    assert_eq!(d(read_audit(&l, day + 1)), "bc");
    assert_eq!(d(read_audit(&l, day + 86_400_000)), "c");
    let mut m = create_audit_log(AuditOptions::default(), day).unwrap();
    audit(&mut m, "token", None, None, "m", day);
    assert_eq!(d(read_audit(&m, 0)), "m");
    let _ = std::fs::remove_dir_all(&dir);
}
