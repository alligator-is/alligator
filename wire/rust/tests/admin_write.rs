//! Admin-API, schreibender Teil (Schritt 3b.2), wie js/src/admin-write.test.ts: Knoten mit
//! Seed 2, Root Seed 7 (und 9 zum Hinzufügen), Admin Seed 1, weitere Peers Seed 3, 4, 5.

use alligator_wire::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::{Signer, SigningKey};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

static S1: [u8; 32] = [1; 32];
static S3: [u8; 32] = [3; 32];
static S4: [u8; 32] = [4; 32];
static S5: [u8; 32] = [5; 32];
static ROOT: [u8; 32] = [7; 32];
static ROOT9: [u8; 32] = [9; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn root_id(seed: &[u8; 32]) -> Vec<u8> {
    let mut r = vec![0xed, 0x01];
    r.extend(SigningKey::from_bytes(seed).verifying_key().as_bytes());
    r
}

fn token_for(root: &[u8; 32], holder: &[u8], code: &str) -> TokenBundle {
    let h: String = holder.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(root, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); {code}").as_str())
        .unwrap()
        .build(&key)
        .unwrap();
    TokenBundle {
        token: b.to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
    }
}

fn token(holder: &[u8; 32], code: &str) -> TokenBundle {
    token_for(&ROOT, &id(holder).0, code)
}

fn revocation_id(t: &TokenBundle) -> Vec<u8> {
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    Biscuit::from(&t.token, key.public())
        .unwrap()
        .revocation_identifiers()[0]
        .clone()
}

/// Eintrag wie js/src/roots.ts, `bis` = 0 (für immer).
fn sign_revocation(seq: u64, rev_id: &[u8]) -> Vec<u8> {
    let prot = vec![0xa1, 0x01, 0x27];
    let payload = encode_value(&Value::Array(vec![
        Value::Bytes(root_id(&ROOT)),
        Value::Int(seq as i128),
        Value::Bytes(rev_id.to_vec()),
        Value::Int(0),
    ]))
    .unwrap();
    let tbs = encode_value(&Value::Array(vec![
        Value::Text("Signature1".into()),
        Value::Bytes(prot.clone()),
        Value::Bytes(b"alligator-wire/2 revoke".to_vec()),
        Value::Bytes(payload.clone()),
    ]))
    .unwrap();
    let sig = SigningKey::from_bytes(&ROOT).sign(&tbs);
    encode_value(&Value::Array(vec![
        Value::Bytes(prot),
        Value::Map(vec![]),
        Value::Bytes(payload),
        Value::Bytes(sig.to_bytes().to_vec()),
    ]))
    .unwrap()
}

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// node.json mit Root 7; Zeitgrenze hoch, weil 5 ms unter Last nicht immer reichen.
fn node_dir(name: &str, extra: &str, access: Option<&str>) -> Dir {
    let dir = std::env::temp_dir().join(format!("alligator-write-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), "02".repeat(32) + "\n").unwrap();
    let mut a = String::new();
    if let Some(text) = access {
        std::fs::write(dir.join("access.datalog"), text).unwrap();
        a = r#", "access": "access.datalog""#.into();
    }
    let json = format!(
        r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "roots": ["{}"], "limits": {{"datalogTimeMs": 1000}}{a}{extra}}}"#,
        root_id_text(&root_id(&ROOT))
    );
    std::fs::write(dir.join("node.json"), json).unwrap();
    Dir(dir)
}

struct Node {
    addr: String,
    server: &'static PeerId,
    svc: Arc<Service>,
    n: Arc<NodeSetup>,
    task: tokio::task::JoinHandle<()>,
}

async fn start(dir: &Path) -> Node {
    let cfg = load_node_config(&dir.join("node.json")).unwrap();
    let n = Arc::new(node_from_config(&cfg, now_ms()).unwrap());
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
            name: "kontakte.put".into(),
            id: 9,
            handler: handler(|_c: Call| async move { Ok(Value::Null) }),
            describe: None,
        },
    ];
    methods.extend(admin_write_methods(&n, ADMIN_WRITE_IDS));
    let svc = create_service(methods).unwrap();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let server: &'static PeerId = Box::leak(Box::new(n.identity.peer_id.clone()));
    let n2 = n.clone();
    let cfg = NodeConfig {
        handshake: n.handshake,
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: n.limits,
        rpc: Arc::new(move || node_rpc_config(&n2)),
        on_conn: None,
    };
    let task = tokio::spawn(serve_listener(ln, svc.clone(), cfg));
    Node {
        addr,
        server,
        svc,
        n,
        task,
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
    };
    let sc = connect_hello(&n.addr, &hs, &hello).await.unwrap();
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

fn b(x: Vec<u8>) -> Value {
    Value::Bytes(x)
}

fn arr(x: Vec<Value>) -> Value {
    Value::Array(x)
}

fn get<'a>(v: &'a Value, k: &str) -> &'a Value {
    match v {
        Value::Map(m) => m.iter().find(|(x, _)| *x == t(k)).map(|(_, v)| v).unwrap(),
        _ => panic!("keine Map"),
    }
}

async fn code(c: &RpcConn, m: &str, args: Vec<Value>) -> u64 {
    match tokio::time::timeout(Duration::from_secs(15), invoke_name(c, m, args))
        .await
        .expect("Zeit")
    {
        Ok(_) => 0,
        Err(e) => e.code,
    }
}

async fn must(c: &RpcConn, m: &str, args: Vec<Value>) -> Value {
    invoke_name(c, m, args)
        .await
        .unwrap_or_else(|e| panic!("{m}: {e:?}"))
}

const PROTECTED: [&str; 4] = [
    "admin.roots.ls",
    "admin.roots.add",
    "admin.roots.remove",
    "admin.config.set",
];

#[tokio::test]
async fn schutz_ohne_admin_remote() {
    let d = node_dir("aus", "", None);
    let n = start(&d.0).await;
    let exact = dial(
        &n,
        &S1,
        vec![token(
            &S1,
            r#"right("admin.roots.ls"); right("admin.roots.add"); right("admin.roots.remove"); right("admin.config.set"); right("admin.groups.ls");"#,
        )],
    )
    .await;
    for m in PROTECTED {
        assert_eq!(code(&exact, m, vec![]).await, CODE_FORBIDDEN, "{m}");
    }
    assert_eq!(code(&exact, "admin.groups.ls", vec![]).await, 0);
    let prefix = dial(&n, &S3, vec![token(&S3, r#"right_prefix("admin.");"#)]).await;
    for m in PROTECTED {
        assert_eq!(code(&prefix, m, vec![]).await, CODE_FORBIDDEN, "{m}");
    }
    for m in ["admin.groups.ls", "admin.tokens.ls", "admin.config.get"] {
        assert_eq!(code(&prefix, m, vec![]).await, 0, "{m}");
    }
}

#[tokio::test]
async fn schutz_mit_admin_remote() {
    let d = node_dir(
        "an",
        r#", "adminRemote": true"#,
        Some("group_prefix(\"admins\", \"admin.\");\n"),
    );
    let n = start(&d.0).await;
    let exact = dial(&n, &S1, vec![token(&S1, r#"right("admin.roots.ls");"#)]).await;
    assert_eq!(code(&exact, "admin.roots.ls", vec![]).await, 0);
    assert_eq!(
        code(&exact, "admin.roots.add", vec![b(root_id(&ROOT9))]).await,
        CODE_FORBIDDEN
    );
    let prefix = dial(&n, &S3, vec![token(&S3, r#"right_prefix("admin.");"#)]).await;
    assert_eq!(
        code(&prefix, "admin.roots.ls", vec![]).await,
        CODE_FORBIDDEN
    );
    let group = dial(&n, &S4, vec![token(&S4, r#"group("admins");"#)]).await;
    assert_eq!(code(&group, "admin.roots.ls", vec![]).await, CODE_FORBIDDEN);
    assert_eq!(code(&group, "admin.groups.ls", vec![]).await, 0);
}

#[tokio::test]
async fn aenderungen_wirken_sofort_und_bleiben() {
    let d = node_dir("bleiben", r#", "adminRemote": true"#, None);
    let n = start(&d.0).await;
    let admin_token = token(
        &S1,
        r#"right_prefix("admin."); right("admin.roots.add"); right("admin.roots.ls"); right("admin.roots.remove"); right("admin.config.set");"#,
    );
    let admin = dial(&n, &S1, vec![admin_token]).await;

    let member = dial(&n, &S3, vec![token(&S3, r#"group("ops");"#)]).await;
    assert_eq!(code(&member, "kontakte.put", vec![]).await, CODE_FORBIDDEN);
    must(
        &admin,
        "admin.groups.set",
        vec![t("ops"), arr(vec![t("echo")]), arr(vec![t("kontakte.")])],
    )
    .await;
    assert_eq!(
        code(&member, "kontakte.put", vec![]).await,
        0,
        "Gruppe wirkt nicht sofort"
    );
    let groups = arr(vec![arr(vec![
        t("ops"),
        arr(vec![t("echo")]),
        arr(vec![t("kontakte.")]),
    ])]);
    assert_eq!(must(&admin, "admin.groups.ls", vec![]).await, groups);
    assert_eq!(
        code(
            &admin,
            "admin.groups.set",
            vec![t("ops"), arr(vec![]), arr(vec![])]
        )
        .await,
        CODE_BAD_REQUEST
    );
    assert_eq!(
        code(
            &admin,
            "admin.groups.set",
            vec![t("o\"ps"), arr(vec![t("echo")]), arr(vec![])]
        )
        .await,
        CODE_BAD_REQUEST
    );

    let nine = token_for(&ROOT9, &id(&S4).0, r#"right("echo");"#);
    must(&admin, "admin.roots.add", vec![b(root_id(&ROOT9))]).await;
    must(&admin, "admin.roots.add", vec![b(root_id(&ROOT9))]).await;
    assert_eq!(
        must(&admin, "admin.roots.ls", vec![]).await,
        arr(vec![b(root_id(&ROOT)), b(root_id(&ROOT9))])
    );
    let c9 = dial(&n, &S4, vec![nine]).await;
    assert_eq!(code(&c9, "echo", vec![t("y")]).await, 0);
    must(&admin, "admin.roots.remove", vec![b(root_id(&ROOT9))]).await;
    assert_eq!(code(&c9, "echo", vec![t("z")]).await, CODE_FORBIDDEN);
    assert_eq!(
        code(&admin, "admin.roots.remove", vec![b(root_id(&ROOT9))]).await,
        CODE_NOT_FOUND
    );
    must(&admin, "admin.roots.add", vec![b(root_id(&ROOT9))]).await;

    let own = token_for(&ROOT, &n.server.0, r#"right("echo");"#);
    assert_eq!(
        must(&admin, "admin.tokens.put", vec![t(&token_text(&own))]).await,
        b(token_ref(&own.token))
    );
    assert_eq!(
        code(
            &admin,
            "admin.tokens.put",
            vec![t(&token_text(&token(&S1, r#"right("echo");"#)))]
        )
        .await,
        CODE_BAD_REQUEST
    );
    assert_eq!(
        code(&admin, "admin.tokens.put", vec![t("kaputt")]).await,
        CODE_BAD_REQUEST
    );
    assert_eq!(
        must(&admin, "admin.tokens.ls", vec![]).await,
        arr(vec![b(token_ref(&own.token))])
    );

    let victim = token(&S5, r#"right("echo");"#);
    let cv = dial(&n, &S5, vec![victim.clone()]).await;
    assert_eq!(code(&cv, "echo", vec![t("a")]).await, 0);
    let entry = sign_revocation(1, &revocation_id(&victim));
    must(&admin, "admin.revocations.put", vec![b(entry.clone())]).await;
    must(&admin, "admin.revocations.put", vec![b(entry)]).await;
    assert_eq!(code(&cv, "echo", vec![t("b")]).await, CODE_FORBIDDEN);
    assert_eq!(
        code(&admin, "admin.revocations.put", vec![b(vec![1, 2, 3])]).await,
        CODE_BAD_REQUEST
    );

    let map = |k: &str, v: Value| Value::Map(vec![(t(k), v)]);
    must(
        &admin,
        "admin.config.set",
        vec![Value::Map(vec![
            (t("limits"), map("admissionS", Value::Int(2))),
            (t("mode"), t("closed")),
        ])],
    )
    .await;
    assert_eq!(
        code(
            &admin,
            "admin.config.set",
            vec![map("limits", map("admissionS", Value::Int(99)))]
        )
        .await,
        CODE_BAD_REQUEST
    );
    assert_eq!(
        code(
            &admin,
            "admin.config.set",
            vec![map("seed", t("anders.seed"))]
        )
        .await,
        CODE_BAD_REQUEST
    );
    let cfg = must(&admin, "admin.config.get", vec![]).await;
    assert_eq!(get(get(&cfg, "limits"), "admissionS"), &Value::Int(2));
    assert_eq!(get(get(&cfg, "limits"), "connections"), &Value::Int(1024));
    assert_eq!(get(&cfg, "access"), &t("access.datalog"));
    assert_eq!(get(&cfg, "adminRemote"), &Value::Bool(true));
    assert_eq!(
        get(&cfg, "roots"),
        &arr(vec![
            t(&root_id_text(&root_id(&ROOT))),
            t(&root_id_text(&root_id(&ROOT9)))
        ])
    );

    // Neustart
    n.task.abort();
    let again = start(&d.0).await;
    let a2 = dial(
        &again,
        &S1,
        vec![token(
            &S1,
            r#"right_prefix("admin."); right("admin.roots.ls");"#,
        )],
    )
    .await;
    assert_eq!(must(&a2, "admin.groups.ls", vec![]).await, groups);
    assert_eq!(
        must(&a2, "admin.roots.ls", vec![]).await,
        arr(vec![b(root_id(&ROOT)), b(root_id(&ROOT9))])
    );
    assert_eq!(
        must(&a2, "admin.tokens.ls", vec![]).await,
        arr(vec![b(token_ref(&own.token))])
    );
    let r = node_rpc_config(&again.n);
    assert_eq!(
        r.tokens.len(),
        1,
        "eigene Tokens fehlen in der Aufrufschicht"
    );
    assert_eq!(r.tokens[0].token, own.token);
    let cfg = must(&a2, "admin.config.get", vec![]).await;
    assert_eq!(get(get(&cfg, "limits"), "admissionS"), &Value::Int(2));
    // Widerruf bleibt: das Token lässt den Peer nicht mehr zu (geschlossener Modus)
    let cv = dial(&again, &S5, vec![victim]).await;
    assert_eq!(code(&cv, "echo", vec![t("c")]).await, CODE_CONNECTION_LOST);
    let m2 = dial(&again, &S3, vec![token(&S3, r#"group("ops");"#)]).await;
    assert_eq!(code(&m2, "kontakte.put", vec![]).await, 0);
    must(&a2, "admin.tokens.remove", vec![b(token_ref(&own.token))]).await;
    assert_eq!(must(&a2, "admin.tokens.ls", vec![]).await, arr(vec![]));
    must(&a2, "admin.groups.remove", vec![t("ops")]).await;
    assert_eq!(std::fs::read(d.0.join("access.datalog")).unwrap(), b"");
}
