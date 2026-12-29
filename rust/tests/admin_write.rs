//! Admin API, write part (step 3b.2), like js/src/admin-write.test.ts: node with
//! seed 2, root seed 7 (and 9 for adding), admin seed 1, further peers seed 3, 4, 5.

use alligator::*;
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
static S6: [u8; 32] = [6; 32];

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
        mandates: Vec::new(),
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

/// Entry like js/src/roots.ts, `until` = 0 (forever).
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
        Value::Bytes(b"alligator/2 revoke".to_vec()),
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

/// node.json with root 7; time limit raised because 5 ms is not always enough under load.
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
    admin: Arc<AdminState>,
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
            name: "contacts.put".into(),
            id: 9,
            handler: handler(|_c: Call| async move { Ok(Value::Null) }),
            describe: None,
        },
    ];
    methods.extend(admin_write_methods(&n, ADMIN_WRITE_IDS));
    let admin = create_admin(n.identity.peer_id.clone(), Profile::Classic, 0, None);
    methods.extend(admin_invite_methods(&n, &admin, ADMIN_INVITE_IDS, None));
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
        admin,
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
        net: None,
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
        _ => panic!("not a map"),
    }
}

async fn code(c: &RpcConn, m: &str, args: Vec<Value>) -> u64 {
    match tokio::time::timeout(Duration::from_secs(15), invoke_name(c, m, args))
        .await
        .expect("timeout")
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

const PROTECTED: [&str; 6] = [
    "admin.roots.ls",
    "admin.roots.add",
    "admin.roots.remove",
    "admin.roots.info",
    "admin.roots.scope",
    "admin.config.set",
];

#[tokio::test]
async fn protection_without_admin_remote() {
    let d = node_dir("off", "", None);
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
async fn protection_with_admin_remote() {
    let d = node_dir(
        "on",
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
async fn changes_take_effect_immediately_and_persist() {
    let d = node_dir("persist", r#", "adminRemote": true"#, None);
    let n = start(&d.0).await;
    let admin_token = token(
        &S1,
        r#"right_prefix("admin."); right("admin.roots.add"); right("admin.roots.ls"); right("admin.roots.remove"); right("admin.config.set");"#,
    );
    let admin = dial(&n, &S1, vec![admin_token]).await;

    let member = dial(&n, &S3, vec![token(&S3, r#"group("ops");"#)]).await;
    assert_eq!(code(&member, "contacts.put", vec![]).await, CODE_FORBIDDEN);
    must(
        &admin,
        "admin.groups.set",
        vec![t("ops"), arr(vec![t("echo")]), arr(vec![t("contacts.")])],
    )
    .await;
    assert_eq!(
        code(&member, "contacts.put", vec![]).await,
        0,
        "group does not take effect immediately"
    );
    let groups = arr(vec![arr(vec![
        t("ops"),
        arr(vec![t("echo")]),
        arr(vec![t("contacts.")]),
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
    let wrong = vec![b(root_id(&ROOT9)), b(vec![9; 1952])];
    assert_eq!(
        code(&admin, "admin.roots.add", wrong).await,
        CODE_BAD_REQUEST,
        "a key that is not that of the root"
    );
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
        code(&admin, "admin.tokens.put", vec![t("broken")]).await,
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
    for set in [
        map("seed", t("other.seed")),
        map("peers", Value::Map(vec![])),
        map("metadata", Value::Float(-0.0)),
    ] {
        assert_eq!(
            code(&admin, "admin.config.set", vec![set]).await,
            CODE_BAD_REQUEST
        );
    }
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
    // nat, portMapping and relay with their defaults (11.4, 4f.9)
    for k in ["observe", "dialback", "punch"] {
        assert_eq!(get(get(&cfg, "nat"), k), &Value::Bool(true), "{k}");
    }
    assert_eq!(get(&cfg, "portMapping"), &Value::Bool(false));
    assert_eq!(get(get(&cfg, "relay"), "serve"), &Value::Bool(false));
    assert_eq!(get(get(&cfg, "relay"), "use"), &arr(vec![]));
    // invite like limits: the given keys change, the others stay (PLANUNG BA8)
    let friends = arr(vec![t("friends")]);
    must(
        &admin,
        "admin.config.set",
        vec![map("invite", map("groups", friends.clone()))],
    )
    .await;
    must(
        &admin,
        "admin.config.set",
        vec![map("invite", map("confirm", Value::Bool(true)))],
    )
    .await;
    assert_eq!(
        code(
            &admin,
            "admin.config.set",
            vec![map("invite", map("groups", t("friends")))]
        )
        .await,
        CODE_BAD_REQUEST
    );
    let cfg = must(&admin, "admin.config.get", vec![]).await;
    assert_eq!(get(get(&cfg, "invite"), "groups"), &friends);
    assert_eq!(get(get(&cfg, "invite"), "confirm"), &Value::Bool(true));

    // Restart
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
    assert_eq!(r.tokens.len(), 1, "own tokens missing in the call layer");
    assert_eq!(r.tokens[0].token, own.token);
    let cfg = must(&a2, "admin.config.get", vec![]).await;
    assert_eq!(get(get(&cfg, "limits"), "admissionS"), &Value::Int(2));
    // Revocation persists: the token no longer admits the peer (closed mode)
    let cv = dial(&again, &S5, vec![victim]).await;
    assert_eq!(code(&cv, "echo", vec![t("c")]).await, CODE_CONNECTION_LOST);
    let m2 = dial(&again, &S3, vec![token(&S3, r#"group("ops");"#)]).await;
    assert_eq!(code(&m2, "contacts.put", vec![]).await, 0);
    must(&a2, "admin.tokens.remove", vec![b(token_ref(&own.token))]).await;
    assert_eq!(must(&a2, "admin.tokens.ls", vec![]).await, arr(vec![]));
    must(&a2, "admin.groups.remove", vec![t("ops")]).await;
    assert_eq!(std::fs::read(d.0.join("access.datalog")).unwrap(), b"");
}

/// PLANUNG LF3
#[tokio::test]
async fn the_log_settings_change_only_at_the_node_itself() {
    let d = node_dir("log", r#", "adminRemote": true"#, None);
    let n = start(&d.0).await;
    let file = || -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(d.0.join("node.json")).unwrap()).unwrap()
    };
    let log = |k: &str, days: i128| Value::Map(vec![(t(k), Value::Int(days))]);
    let set = |kv: Vec<(&str, Value)>| vec![map(kv)];
    let set_log = |k: &str, days: i128| set(vec![("log", log(k, days))]);
    let right = r#"right_prefix("admin."); right("admin.config.set");"#;
    let admin = dial(&n, &S1, vec![token(&S1, right)]).await;
    let both = set(vec![
        ("metadata", Value::Int(0)),
        ("log", log("keepDays", 1)),
    ]);
    let e = invoke_name(&admin, "admin.config.set", both).await;
    let text = "\"log\" can only be changed at the node itself";
    assert_eq!(e, Err(call_error(CODE_FORBIDDEN, Some(text))));
    let off = set(vec![("log", map(vec![("access", Value::Bool(false))]))]);
    let e = code(&admin, "admin.config.set", off).await;
    assert_eq!(e, CODE_FORBIDDEN);
    assert!(file().get("log").is_none() && file().get("metadata").is_none());
    let entries: Vec<(String, String)> = read_audit(&n.n.audit.lock().unwrap(), 0)
        .into_iter()
        .map(|e| (e.kind, e.detail))
        .collect();
    let refused = || ("forbidden".to_string(), "admin.config.set".to_string());
    assert_eq!(entries, [refused(), refused()]);
    let metadata = set(vec![("metadata", Value::Int(0))]);
    assert_eq!(code(&admin, "admin.config.set", metadata).await, 0);

    // over the local transport: the given keys change, the others stay
    let path = if cfg!(windows) {
        format!("{LOCAL_PIPE_PREFIX}test-log-{}", std::process::id())
    } else {
        d.0.join("log.sock").to_string_lossy().into_owned()
    };
    let n2 = n.n.clone();
    let cfg = NodeConfig {
        handshake: n.n.handshake,
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: n.n.limits,
        rpc: Arc::new(move || node_rpc_config(&n2)),
        on_conn: None,
    };
    let local = serve_local(&path, n.svc.clone(), cfg).unwrap();
    let hs = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: &S5,
        remote: Some(n.server),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let hello = Hello {
        manifest_hash: n.svc.manifest_hash.clone(),
        ..Hello::default()
    };
    let sc = connect_hello_local(&path, &hs, &hello).await.unwrap();
    let here = serve_rpc(sc, Some(n.svc.clone()), RpcConfig::default());
    must(&here, "admin.config.set", set_log("keepDays", 180)).await;
    must(&here, "admin.config.set", set_log("ipDays", 30)).await;
    let on = set(vec![("log", map(vec![("access", Value::Bool(true))]))]);
    must(&here, "admin.config.set", on).await;
    let want = serde_json::json!({"keepDays": 180, "ipDays": 30, "access": true});
    assert_eq!(file()["log"], want);
    let got = must(&here, "admin.config.get", vec![]).await;
    let want = map(vec![
        ("access", Value::Bool(true)),
        ("ipDays", Value::Int(30)),
        ("keepDays", Value::Int(180)),
    ]);
    assert_eq!(*get(&got, "log"), want);
    let e = invoke_name(&here, "admin.config.set", set_log("keepDays", 10)).await;
    let e = e.unwrap_err();
    assert_eq!(e.code, CODE_BAD_REQUEST);
    let text = e.message.unwrap_or_default();
    assert!(text.starts_with("log.ipDays: "), "{text}");
    let again = load_node_config(&d.0.join("node.json")).unwrap();
    let again = node_from_config(&again, now_ms()).unwrap();
    let periods = AuditPeriods {
        keep_ms: 180 * DAY_MS,
        ip_ms: 30 * DAY_MS,
    };
    let mut l = again.audit.lock().unwrap();
    assert_eq!(l.periods, periods);
    let r = audit(&mut l, "call", None, None, "echo", now_ms());
    assert_eq!(r, "ok", "after the restart");
    drop(l);
    close_rpc(&here);
    close_rpc(&admin);
    local.abort();
    n.task.abort();
}

fn scope(prefixes: &[&str], groups: &[&str]) -> Value {
    Value::Map(vec![
        (t("prefixes"), arr(prefixes.iter().map(|x| t(x)).collect())),
        (t("groups"), arr(groups.iter().map(|x| t(x)).collect())),
    ])
}

/// Scopes of roots over the admin API (PLANUNG BR10).
#[tokio::test]
async fn root_scopes() {
    let d = node_dir("scopes", r#", "adminRemote": true"#, None);
    let n = start(&d.0).await;
    let admin = dial(
        &n,
        &S1,
        vec![token(
            &S1,
            r#"right_prefix("admin."); right("admin.roots.add"); right("admin.roots.info"); right("admin.roots.scope");"#,
        )],
    )
    .await;
    let r9 = root_id(&ROOT9);
    must(
        &admin,
        "admin.roots.add",
        vec![b(r9.clone()), Value::Null, scope(&["echo"], &["ops"])],
    )
    .await;
    let Value::Array(info) = must(&admin, "admin.roots.info", vec![]).await else {
        panic!("not a list");
    };
    assert_eq!(info.len(), 2);
    for x in &info {
        let has = matches!(x, Value::Map(m) if m.iter().any(|(k, _)| *k == t("scope")));
        assert_eq!(*get(x, "id") == b(r9.clone()), has, "{info:?}");
    }
    let nine = dial(
        &n,
        &S4,
        vec![token_for(
            &ROOT9,
            &id(&S4).0,
            r#"right("echo"); right("contacts.put");"#,
        )],
    )
    .await;
    assert_eq!(code(&nine, "echo", vec![t("x")]).await, 0);
    assert_eq!(
        code(&nine, "contacts.put", vec![]).await,
        403,
        "outside the scope"
    );
    // a restricted root never reaches takeover methods (BR6)
    must(
        &admin,
        "admin.roots.scope",
        vec![b(r9.clone()), scope(&["admin.", "echo"], &[])],
    )
    .await;
    let boss = dial(
        &n,
        &S6,
        vec![token_for(
            &ROOT9,
            &id(&S6).0,
            r#"right("admin.roots.scope"); right("admin.groups.ls");"#,
        )],
    )
    .await;
    assert_eq!(code(&boss, "admin.groups.ls", vec![]).await, 0);
    assert_eq!(
        code(&boss, "admin.roots.scope", vec![b(r9.clone()), Value::Null]).await,
        403
    );
    must(
        &admin,
        "admin.roots.scope",
        vec![b(r9.clone()), Value::Null],
    )
    .await;
    assert_eq!(code(&nine, "contacts.put", vec![]).await, 0);
    must(
        &admin,
        "admin.roots.add",
        vec![b(r9.clone()), Value::Null, scope(&[], &[])],
    )
    .await;
    assert_eq!(
        code(&nine, "contacts.put", vec![]).await,
        0,
        "add keeps an existing root"
    );
    assert_eq!(
        code(
            &admin,
            "admin.roots.scope",
            vec![b(root_id(&[11; 32])), Value::Null]
        )
        .await,
        404
    );
    let wrong = Value::Map(vec![(t("prefixes"), arr(vec![t("a b")]))]);
    assert_eq!(
        code(&admin, "admin.roots.scope", vec![b(r9.clone()), wrong]).await,
        400
    );
    for bad in [("admit", Value::Bool(true)), ("maxDays", Value::Int(366))] {
        let scope = Value::Map(vec![(t("prefixes"), arr(vec![])), (t(bad.0), bad.1)]);
        let args = vec![b(r9.clone()), scope];
        assert_eq!(code(&admin, "admin.roots.scope", args).await, 400);
    }
    must(
        &admin,
        "admin.roots.scope",
        vec![
            b(r9.clone()),
            Value::Map(vec![
                (t("groups"), arr(vec![t("ops")])),
                (t("maxDays"), Value::Int(7)),
            ]),
        ],
    )
    .await;
    let cfg = load_node_config(&d.0.join("node.json")).unwrap();
    assert_eq!(
        cfg.config.roots[1],
        alligator::config::RootEntry {
            id: root_id_text(&r9),
            scope: Some(alligator::config::RootScope {
                prefixes: vec![],
                groups: vec!["ops".into()],
                max_days: Some(7),
            }),
        }
    );
    n.task.abort();
    let again = start(&d.0).await;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();
    let end = datalog_time(now.as_secs() as i64 + 5 * 86_400);
    let week = format!(r#"right("echo"); check if time($t), $t < {end};"#);
    let c9 = dial(&again, &S4, vec![token_for(&ROOT9, &id(&S4).0, &week)]).await;
    assert_eq!(
        code(&c9, "echo", vec![t("y")]).await,
        403,
        "no prefixes: no rights"
    );
}

/// Roots with only group rights (PLANUNG ZB1), like js/src/admin-write.test.ts: group rights for
/// every method except admin.*, no direct rights.
#[tokio::test]
async fn root_only_groups() {
    let d = node_dir("only-groups", r#", "adminRemote": true"#, None);
    let n = start(&d.0).await;
    let admin = dial(
        &n,
        &S1,
        vec![token(
            &S1,
            r#"right_prefix("admin."); right("admin.roots.add"); right("admin.roots.info"); right("admin.roots.scope"); right("admin.roots.remove");"#,
        )],
    )
    .await;
    for (name, methods, prefixes) in [
        ("ops", vec![t("echo")], vec![t("contacts.")]),
        ("adm", vec![], vec![t("admin.")]),
        ("other", vec![t("echo")], vec![]),
    ] {
        must(
            &admin,
            "admin.groups.set",
            vec![t(name), arr(methods), arr(prefixes)],
        )
        .await;
    }
    let r9 = || b(root_id(&ROOT9));
    let groups = |g: Vec<Value>| Value::Map(vec![(t("groups"), arr(g))]);
    for g in [
        groups(vec![t("ops"), t("ops")]),
        groups(vec![t("o ps")]),
        Value::Map(vec![(t("groups"), t("ops"))]),
    ] {
        assert_eq!(
            code(&admin, "admin.roots.add", vec![r9(), Value::Null, g]).await,
            CODE_BAD_REQUEST
        );
    }
    must(
        &admin,
        "admin.roots.add",
        vec![r9(), Value::Null, groups(vec![t("ops"), t("adm")])],
    )
    .await;
    must(&admin, "admin.roots.add", vec![r9()]).await; // without a scope the scope stays
    let scope_of_9 = |info: Value| {
        let Value::Array(info) = info else {
            panic!("not a list")
        };
        info.into_iter()
            .find(|x| *get(x, "id") == r9())
            .map(|x| get(&x, "scope").clone())
            .unwrap()
    };
    // as decoded: canonical CBOR puts "groups" before "prefixes"
    let decoded = |g: &[&str]| {
        Value::Map(vec![
            (t("groups"), arr(g.iter().map(|x| t(x)).collect())),
            (t("prefixes"), arr(vec![])),
        ])
    };
    assert_eq!(
        scope_of_9(must(&admin, "admin.roots.info", vec![]).await),
        decoded(&["ops", "adm"])
    );

    // ops grants echo and contacts.*; adm maps to admin., which group rights never reach
    let member = dial(
        &n,
        &S4,
        vec![token_for(
            &ROOT9,
            &id(&S4).0,
            r#"group("ops"); group("adm"); group("other"); right_prefix(""); right("echo");"#,
        )],
    )
    .await;
    assert_eq!(code(&member, "echo", vec![t("x")]).await, 0);
    assert_eq!(code(&member, "contacts.put", vec![]).await, 0);
    assert_eq!(
        code(&member, "admin.groups.ls", vec![]).await,
        CODE_FORBIDDEN
    );
    assert_eq!(
        code(&member, "admin.roots.info", vec![]).await,
        CODE_FORBIDDEN
    );
    // right and right_prefix grant nothing without prefixes in the scope
    let direct = dial(
        &n,
        &S5,
        vec![token_for(
            &ROOT9,
            &id(&S5).0,
            r#"right_prefix(""); right("echo");"#,
        )],
    )
    .await;
    assert_eq!(code(&direct, "echo", vec![t("y")]).await, CODE_FORBIDDEN);

    // A new scope replaces the old one at once
    must(
        &admin,
        "admin.roots.scope",
        vec![r9(), groups(vec![t("other")])],
    )
    .await;
    assert_eq!(code(&member, "contacts.put", vec![]).await, CODE_FORBIDDEN);
    assert_eq!(code(&member, "echo", vec![t("z")]).await, 0);
    let cfg = load_node_config(&d.0.join("node.json")).unwrap();
    assert_eq!(
        cfg.config.roots[1],
        alligator::config::RootEntry {
            id: root_id_text(&root_id(&ROOT9)),
            scope: Some(alligator::config::RootScope {
                prefixes: vec![],
                groups: vec!["other".into()],
                max_days: None,
            }),
        }
    );

    // Restart: the scope is still there
    n.task.abort();
    let again = start(&d.0).await;
    let a2 = dial(
        &again,
        &S1,
        vec![token(
            &S1,
            r#"right("admin.roots.info"); right("admin.roots.ls"); right("admin.roots.remove");"#,
        )],
    )
    .await;
    assert_eq!(
        scope_of_9(must(&a2, "admin.roots.info", vec![]).await),
        decoded(&["other"])
    );
    let m2 = dial(
        &again,
        &S4,
        vec![token_for(
            &ROOT9,
            &id(&S4).0,
            r#"group("ops"); group("other");"#,
        )],
    )
    .await;
    assert_eq!(code(&m2, "contacts.put", vec![]).await, CODE_FORBIDDEN);
    assert_eq!(code(&m2, "echo", vec![t("w")]).await, 0);
    must(&a2, "admin.roots.remove", vec![r9()]).await;
    assert_eq!(
        must(&a2, "admin.roots.ls", vec![]).await,
        arr(vec![b(root_id(&ROOT))])
    );
    assert_eq!(code(&m2, "echo", vec![t("v")]).await, CODE_FORBIDDEN);
}

fn map(kv: Vec<(&str, Value)>) -> Value {
    Value::Map(kv.into_iter().map(|(k, v)| (t(k), v)).collect())
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// Invitations at A (EL2, EL5, EL13, EL18, EL21), like js/src/admin-write.test.ts.
#[tokio::test]
async fn invites_at_a() {
    let dir = node_dir(
        "invites",
        r#", "adminRemote": true, "invite": {"groups": ["chat", "files"], "confirm": true}"#,
        None,
    );
    let n = start(&dir.0).await;
    *n.admin.reach.lock().unwrap() = (
        "public",
        vec![parse_multiaddr("/ip4/203.0.113.5/tcp/4001").unwrap()],
    );
    let admin = dial(
        &n,
        &S1,
        vec![token(
            &S1,
            r#"right_prefix("admin."); right("admin.roots.ls");"#,
        )],
    )
    .await;

    let root = must(&admin, "admin.invites.root", vec![]).await;
    let invite_root = n.n.invite_root.as_ref().unwrap().root_id.clone();
    assert_eq!(root, arr(vec![b(invite_root.clone())]));
    let seed_text = std::fs::read_to_string(dir.0.join("invites").join("root.seed")).unwrap();
    assert_eq!(seed_text.len(), 65);
    let Value::Array(roots) = must(&admin, "admin.roots.ls", vec![]).await else {
        panic!()
    };
    assert_eq!(
        roots.len(),
        1,
        "the invitation root is not in admin.roots.ls"
    );

    let chat = || arr(vec![t("chat")]);
    for bad in [
        map(vec![]),
        map(vec![("groups", arr(vec![]))]),
        map(vec![("groups", arr(vec![t("other")]))]),
        map(vec![("groups", arr(vec![t("chat"), t("chat")]))]),
        map(vec![("groups", chat()), ("uses", Value::Int(101))]),
        map(vec![("groups", chat()), ("expiresS", Value::Int(59))]),
        map(vec![("groups", chat()), ("validS", Value::Int(100))]),
        map(vec![("groups", chat()), ("label", t(&"x".repeat(65)))]),
        map(vec![("groups", chat()), ("x", Value::Bool(true))]),
        map(vec![(
            "groups",
            arr(["a", "b", "c", "d", "e"].map(t).to_vec()),
        )]),
    ] {
        assert_eq!(
            code(&admin, "admin.invites.create", vec![bad.clone()]).await,
            CODE_BAD_REQUEST,
            "{bad:?}"
        );
    }
    let res = must(
        &admin,
        "admin.invites.create",
        vec![map(vec![
            ("groups", chat()),
            ("uses", Value::Int(3)),
            ("label", t("Anna")),
        ])],
    )
    .await;
    let Value::Text(text) = get(&res, "text") else {
        panic!()
    };
    let Value::Text(id) = get(&res, "id").clone() else {
        panic!()
    };
    let inv = parse_invite(text).unwrap();
    assert_eq!(&inv.peer_id, n.server);
    assert_eq!(inv.flags, INVITE_CONFIRM);
    assert_eq!(inv.net, None);
    assert_eq!(inv.addrs.len(), 1);
    assert_eq!(invite_id(&inv.code), id);
    assert_eq!(get(&res, "expires"), &Value::Int(inv.expires as i128));
    assert_eq!(omitted(&res), None, "every address is in it");
    // The record contains no code, only its hash
    let rec = std::fs::read(dir.0.join("invites").join(&id)).unwrap();
    assert!(!contains(&rec, &inv.code) && contains(&rec, &invite_code_hash(&inv.code)));
    let dev = must(
        &admin,
        "admin.invites.create",
        vec![map(vec![
            ("groups", arr(vec![t("files"), t("chat")])),
            ("device", Value::Bool(true)),
            ("confirm", Value::Bool(false)),
            ("anywhere", Value::Bool(true)),
        ])],
    )
    .await;
    let Value::Text(dtext) = get(&dev, "text") else {
        panic!()
    };
    let dinv = parse_invite(dtext).unwrap();
    assert_eq!(dinv.flags, INVITE_MUTUAL | INVITE_DEVICE);
    assert_eq!(dinv.net.as_deref(), Some("test"));

    let Value::Array(ls) = must(&admin, "admin.invites.ls", vec![]).await else {
        panic!()
    };
    assert_eq!(ls.len(), 2);
    let anna = ls.iter().find(|e| get(e, "id") == &t(&id)).unwrap();
    assert_eq!(get(anna, "uses"), &Value::Int(3));
    assert_eq!(get(anna, "label"), &t("Anna"));
    assert_eq!(get(anna, "anywhere"), &Value::Bool(false));
    assert_eq!(get(anna, "valid-s"), &Value::Int(90 * 86_400));
    assert!(
        ls.iter()
            .all(|e| matches!(e, Value::Map(m) if !m.iter().any(|(k, _)| *k == t("code"))))
    );

    // Restart: invitations and root stay
    n.task.abort();
    let again = start(&dir.0).await;
    assert_eq!(again.n.invite_root.as_ref().unwrap().root_id, invite_root);
    let a2 = dial(&again, &S1, vec![token(&S1, r#"right_prefix("admin.");"#)]).await;
    let Value::Array(ls) = must(&a2, "admin.invites.ls", vec![]).await else {
        panic!()
    };
    assert_eq!(ls.len(), 2);
    assert_eq!(
        code(&a2, "admin.invites.remove", vec![t("0000000000000000")]).await,
        CODE_NOT_FOUND
    );
    assert_eq!(
        code(&a2, "admin.invites.remove", vec![t("XYZ")]).await,
        CODE_BAD_REQUEST
    );
    must(&a2, "admin.invites.remove", vec![t(&id)]).await;
    let Value::Array(ls) = must(&a2, "admin.invites.ls", vec![]).await else {
        panic!()
    };
    assert_eq!(ls.len(), 1);

    // Tokens of the invitation root are valid in the scope of invite.groups only (EL3)
    must(
        &a2,
        "admin.groups.set",
        vec![t("chat"), arr(vec![t("echo")]), arr(vec![])],
    )
    .await;
    must(
        &a2,
        "admin.groups.set",
        vec![t("other"), arr(vec![]), arr(vec![t("contacts.")])],
    )
    .await;
    let now = (now_ms() / 1000) as u64;
    let ir = again.n.invite_root.as_ref().unwrap();
    let tb = issue_invite_token(
        ir,
        &InviteGrant {
            holder: id_of(&S4),
            groups: vec!["chat".into(), "other".into()],
            node: Some(again.server.0.clone()),
            valid_s: 3600,
            via: vec![],
        },
        now,
    )
    .unwrap();
    let bc = dial(&again, &S4, vec![tb.clone()]).await;
    assert_eq!(code(&bc, "echo", vec![t("x")]).await, 0);
    assert_eq!(code(&bc, "contacts.put", vec![]).await, CODE_FORBIDDEN);
    // Node check: a token for another node grants nothing here
    let other = issue_invite_token(
        ir,
        &InviteGrant {
            holder: id_of(&S5),
            groups: vec!["chat".into()],
            node: Some(id_of(&[9; 32])),
            valid_s: 3600,
            via: vec![],
        },
        now,
    )
    .unwrap();
    let oc = dial(&again, &S5, vec![other]).await;
    assert_eq!(code(&oc, "echo", vec![t("y")]).await, CODE_FORBIDDEN);
    // A revocation of the invitation root is accepted by the node
    let pk = biscuit_auth::PublicKey::from_bytes(&ir.ed25519_public, Algorithm::Ed25519).unwrap();
    let rev0 = Biscuit::from(&tb.token, pk)
        .unwrap()
        .revocation_identifiers()[0]
        .clone();
    let entry = alligator::issue::sign_revocation(ir, 1, &rev0, 0).unwrap();
    must(&a2, "admin.revocations.put", vec![b(entry)]).await;
    assert_eq!(code(&bc, "echo", vec![t("z")]).await, CODE_FORBIDDEN);
    again.task.abort();
}

fn id_of(seed: &[u8; 32]) -> Vec<u8> {
    id(seed).0
}

#[tokio::test]
async fn invites_off() {
    let dir = node_dir("invites-off", "", None);
    let n = start(&dir.0).await;
    let admin = dial(&n, &S1, vec![token(&S1, r#"right_prefix("admin.");"#)]).await;
    assert_eq!(
        code(
            &admin,
            "admin.invites.create",
            vec![map(vec![("groups", arr(vec![t("chat")]))])]
        )
        .await,
        CODE_BAD_REQUEST
    );
    assert_eq!(
        code(&admin, "admin.invites.root", vec![]).await,
        CODE_BAD_REQUEST
    );
    assert_eq!(must(&admin, "admin.invites.ls", vec![]).await, arr(vec![]));
    assert!(!dir.0.join("invites").exists());
    n.task.abort();
}

/// The `omitted` of `admin.invites.create`, if it is there.
fn omitted(res: &Value) -> Option<Vec<String>> {
    let Value::Map(m) = res else { panic!() };
    let v = m.iter().find(|(k, _)| *k == t("omitted"))?;
    let Value::Array(a) = &v.1 else { panic!() };
    Some(a.iter().map(|x| text_of(x).to_string()).collect())
}

fn text_of(v: &Value) -> &str {
    match v {
        Value::Text(s) => s,
        _ => panic!("not a text"),
    }
}

/// An invitation names the addresses that do not fit (RF19). The methods belong to a node of
/// the profile; the connection to them is a plain one without access.
#[tokio::test]
async fn invite_names_omitted_addresses() {
    let direct = "/ip4/203.0.113.5/tcp/4001";
    for (name, profile) in [("classic", Profile::Classic), ("pq", Profile::Pq)] {
        let dir = node_dir(&format!("omitted-{name}"), "", None);
        std::fs::write(
            dir.0.join("node.json"),
            format!(
                r#"{{"v": 1, "seed": "node.seed", "appKey": "alligator-test", "profile": "{name}", "invite": {{"groups": ["chat"]}}}}"#
            ),
        )
        .unwrap();
        let cfg = load_node_config(&dir.0.join("node.json")).unwrap();
        let n = Arc::new(node_from_config(&cfg, now_ms()).unwrap());
        let admin = create_admin(n.identity.peer_id.clone(), profile, 0, None);
        let relay = format!(
            "/ip4/203.0.113.10/tcp/4100/alg-relay/{}",
            peer_id_text(&create_identity(&[8; 32], profile).unwrap().peer_id)
        );
        let ma = |a: &str| parse_multiaddr(a).unwrap();
        *admin.relays.lock().unwrap() = vec![(relay.clone(), true)];
        *admin.reach.lock().unwrap() = ("private", vec![ma(direct), ma(&relay)]);

        let svc = create_service(admin_invite_methods(&n, &admin, ADMIN_INVITE_IDS, None)).unwrap();
        let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = ln.local_addr().unwrap().to_string();
        let hs = |seed: &'static [u8; 32], remote: Option<&'static PeerId>| HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            seed,
            remote,
            ephemeral: None,
            keys: None,
            kem_random: None,
            net: None,
        };
        let cfg = NodeConfig {
            handshake: hs(&S5, None),
            accept: AcceptOptions {
                timeout: Duration::from_secs(10),
                failure_delay: Duration::ZERO,
            },
            hello: Hello::default(),
            limits: n.limits,
            rpc: Arc::new(RpcConfig::default),
            on_conn: None,
        };
        let task = tokio::spawn(serve_listener(ln, svc.clone(), cfg));
        let server: &'static PeerId = Box::leak(Box::new(id(&S5)));
        let sc = connect_hello(&addr, &hs(&S1, Some(server)), &Hello::default())
            .await
            .unwrap();
        let c = serve_rpc(sc, None, RpcConfig::default());
        let made = async |option: Option<&str>| {
            let mut arg = vec![("groups", arr(vec![t("chat")]))];
            arg.extend(option.map(|o| (o, Value::Bool(true))));
            let res = must(&c, "admin.invites.create", vec![map(arg)]).await;
            let inv = parse_invite(text_of(get(&res, "text"))).unwrap();
            let addrs: Vec<String> = inv
                .addrs
                .iter()
                .map(|a| multiaddr_text(a).unwrap())
                .collect();
            (addrs, omitted(&res))
        };
        let v = |a: &[&str]| a.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        if profile == Profile::Pq {
            // without the app key only the relay, with it both (up to 400 characters)
            assert_eq!(made(None).await, (v(&[&relay]), Some(v(&[direct]))));
            for option in ["net", "device"] {
                let want = (v(&[&relay, direct]), None);
                assert_eq!(made(Some(option)).await, want, "{option}");
            }
            // a relay with a very long name does not fit
            let (name, id) = ("a".repeat(60), relay.rsplit('/').next().unwrap());
            let far = format!("/dns/{name}.example/tcp/4100/alg-relay/{id}");
            *admin.relays.lock().unwrap() = vec![(far.clone(), true)];
            *admin.reach.lock().unwrap() = ("private", vec![ma(direct)]);
            let want = (v(&[direct]), Some(v(&[&far])));
            assert_eq!(made(Some("device")).await, want);
        } else {
            for option in [None, Some("net"), Some("device")] {
                assert_eq!(made(option).await, (v(&[&relay, direct]), None));
            }
        }
        admin.relays.lock().unwrap().clear();
        *admin.reach.lock().unwrap() = ("public", vec![ma(direct)]);
        assert_eq!(made(Some("net")).await, (v(&[direct]), None));
        task.abort();
    }
}
