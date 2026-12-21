//! Lokaler Transport (Schritt 3b.3), wie js/src/local.test.ts: frischer Knoten mit Seed 2
//! (ohne Roots), Root Seed 7, lokaler Client Seed 5, Peers über das Netz Seed 1 und 3.

use alligator_wire::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
static S3: [u8; 32] = [3; 32];
static S5: [u8; 32] = [5; 32];
static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
}

fn root_id(seed: &[u8; 32]) -> Vec<u8> {
    let mut r = vec![0xed, 0x01];
    r.extend(SigningKey::from_bytes(seed).verifying_key().as_bytes());
    r
}

fn token(root: &[u8; 32], holder: &[u8; 32], code: &str) -> TokenBundle {
    let h: String = id(holder).0.iter().map(|b| format!("{b:02x}")).collect();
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

struct Node {
    addr: String,
    path: String,
    server: &'static PeerId,
    svc: Arc<Service>,
    dir: PathBuf,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for Node {
    fn drop(&mut self) {
        for t in &self.tasks {
            t.abort();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn node_config(n: &Arc<NodeSetup>, admin: &Arc<AdminState>) -> NodeConfig {
    let (n2, a2) = (n.clone(), admin.clone());
    NodeConfig {
        handshake: n.handshake,
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: n.limits,
        rpc: Arc::new(move || node_rpc_config(&n2)),
        on_conn: Some(Arc::new(move |c| track_conn(&a2, &c, "ein"))),
    }
}

/// Frischer Knoten: keine Roots, kein adminRemote; TCP und lokal.
async fn start(name: &str) -> Node {
    let dir = std::env::temp_dir().join(format!("alligator-local-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), "02".repeat(32) + "\n").unwrap();
    std::fs::write(
        dir.join("node.json"),
        r#"{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "limits": {"datalogTimeMs": 1000}}"#,
    )
    .unwrap();
    let n = load_node_config(&dir.join("node.json")).unwrap();
    let n = Arc::new(node_from_config(&n, now_ms()).unwrap());
    let admin = create_admin(
        n.identity.peer_id.clone(),
        Profile::Classic,
        0,
        Some(n.audit.clone()),
    );
    let mut methods = vec![ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
        describe: None,
    }];
    methods.extend(admin_methods(&admin, ADMIN_IDS));
    methods.extend(admin_write_methods(&n, ADMIN_WRITE_IDS));
    let svc = create_service(methods).unwrap();
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let tcp = tokio::spawn(serve_listener(ln, svc.clone(), node_config(&n, &admin)));
    // Eigene Adresse pro Test, damit parallele Tests sich nicht stören.
    let path = if cfg!(windows) {
        format!("{LOCAL_PIPE_PREFIX}test-{name}-{}", std::process::id())
    } else {
        dir.join("node.sock").to_string_lossy().into_owned()
    };
    let local = serve_local(&path, svc.clone(), node_config(&n, &admin)).unwrap();
    Node {
        addr,
        path,
        server: Box::leak(Box::new(n.identity.peer_id.clone())),
        svc,
        dir,
        tasks: vec![tcp, local],
    }
}

fn hs(seed: &'static [u8; 32], remote: &'static PeerId) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote: Some(remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}

async fn dial(n: &Node, seed: &'static [u8; 32], tokens: Vec<TokenBundle>) -> RpcConn {
    let hello = Hello {
        manifest_hash: n.svc.manifest_hash.clone(),
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let sc = connect_hello(&n.addr, &hs(seed, n.server), &hello)
        .await
        .unwrap();
    serve_rpc(
        sc,
        Some(n.svc.clone()),
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

async fn dial_local(
    n: &Node,
    seed: &'static [u8; 32],
    remote: &'static PeerId,
) -> Result<RpcConn, TransportError> {
    let hello = Hello {
        manifest_hash: n.svc.manifest_hash.clone(),
        ..Hello::default()
    };
    let sc = connect_hello_local(&n.path, &hs(seed, remote), &hello).await?;
    Ok(serve_rpc(sc, Some(n.svc.clone()), RpcConfig::default()))
}

async fn code(c: &RpcConn, m: &str, args: Vec<Value>) -> u64 {
    match invoke_name(c, m, args).await {
        Ok(_) => 0,
        Err(e) => e.code,
    }
}

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

#[tokio::test]
async fn erste_roots_nur_lokal() {
    let n = start("roots").await;
    // Über das Netz: Token des eigenen Roots, des einzigen, den ein frischer Knoten kennt
    let remote = dial(
        &n,
        &S1,
        vec![token(
            &S2,
            &S1,
            r#"right("admin.roots.add"); right("admin.roots.ls"); right("admin.config.set");"#,
        )],
    )
    .await;
    let r7 = Value::Bytes(root_id(&ROOT));
    assert_eq!(
        code(&remote, "admin.roots.add", vec![r7.clone()]).await,
        CODE_FORBIDDEN
    );
    let open = Value::Map(vec![(t("mode"), t("open"))]);
    assert_eq!(
        code(&remote, "admin.config.set", vec![open]).await,
        CODE_FORBIDDEN
    );
    // Lokal ohne Token, mit beliebigem Schlüssel
    let local = dial_local(&n, &S5, n.server).await.unwrap();
    let ls = invoke_name(&local, "admin.roots.ls", vec![]).await.unwrap();
    assert_eq!(ls, Value::Array(vec![]));
    invoke_name(&local, "admin.roots.add", vec![r7.clone()])
        .await
        .unwrap();
    let limits = Value::Map(vec![(
        t("limits"),
        Value::Map(vec![(t("admissionS"), Value::Int(2))]),
    )]);
    invoke_name(&local, "admin.config.set", vec![limits])
        .await
        .unwrap();
    let ls = invoke_name(&local, "admin.roots.ls", vec![]).await.unwrap();
    assert_eq!(ls, Value::Array(vec![r7]));
    let e = invoke_name(&local, "echo", vec![t("lokal")]).await.unwrap();
    assert_eq!(e, t("lokal"));
    // Der neue Root gilt sofort über das Netz
    let user = dial(&n, &S3, vec![token(&ROOT, &S3, r#"right("echo");"#)]).await;
    let e = invoke_name(&user, "echo", vec![t("netz")]).await.unwrap();
    assert_eq!(e, t("netz"));
    // admin.peers zeigt die lokale Verbindung ohne Adresse
    let s = open_stream_name(&local, "admin.peers", vec![Value::Bool(false)])
        .await
        .unwrap();
    let mut found = false;
    while let Ok(Some(v)) = stream_recv(&s).await {
        if let Value::Map(m) = v {
            found |= m
                .iter()
                .any(|(k, v)| *k == t("adresse") && *v == t("lokal"));
        }
    }
    assert!(found, "keine lokale Verbindung in admin.peers");
}

#[tokio::test]
async fn falscher_knoten_und_belegte_adresse() {
    let n = start("belegt").await;
    let other: &'static PeerId = Box::leak(Box::new(id(&S3)));
    assert!(
        dial_local(&n, &S5, other).await.is_err(),
        "Client erwartet einen anderen Knoten"
    );
    let cfg = load_node_config(&n.dir.join("node.json")).unwrap();
    let setup = Arc::new(node_from_config(&cfg, now_ms()).unwrap());
    let admin = create_admin(setup.identity.peer_id.clone(), Profile::Classic, 0, None);
    assert!(
        serve_local(&n.path, n.svc.clone(), node_config(&setup, &admin)).is_err(),
        "zweiter Knoten auf derselben Adresse"
    );
    let c = dial_local(&n, &S5, n.server).await.unwrap();
    let e = invoke_name(&c, "echo", vec![Value::Int(1)]).await.unwrap();
    assert_eq!(e, Value::Int(1));
}

#[test]
fn standardadresse() {
    let p = local_path(&id(&S2), std::path::Path::new("x"));
    if cfg!(windows) {
        assert_eq!(
            p,
            format!(r"\\.\pipe\alligator-wire-{}", peer_id_text(&id(&S2)))
        );
    } else {
        assert_eq!(
            p,
            std::path::Path::new("x")
                .join("node.sock")
                .to_string_lossy()
        );
    }
}

/// Schritt 3b.4: über das Netz 403 auch mit falschen Argumenten; lokal 400 mit Pfad.
#[tokio::test]
async fn argumente_nach_der_berechtigung() {
    let n = start("schema").await;
    let remote = dial(
        &n,
        &S1,
        vec![token(&S2, &S1, r#"right("admin.roots.remove");"#)],
    )
    .await;
    assert_eq!(
        code(&remote, "admin.roots.remove", vec![t("x")]).await,
        CODE_FORBIDDEN
    );
    let local = dial_local(&n, &S5, n.server).await.unwrap();
    let msg = async |m: &str, args: Vec<Value>| match invoke_name(&local, m, args).await {
        Ok(_) => "ok".to_string(),
        Err(e) => format!("{} {}", e.code, e.message.unwrap_or_default()),
    };
    assert_eq!(
        msg("admin.roots.remove", vec![t("x")]).await,
        "400 args[0]: type"
    );
    assert_eq!(
        msg("admin.roots.remove", vec![]).await,
        "400 args[0]: missing"
    );
    let seed = Value::Map(vec![(t("seed"), t("x"))]);
    assert_eq!(
        msg("admin.config.set", vec![seed]).await,
        "400 args[0].seed: unknown"
    );
    assert_eq!(
        msg("admin.status", vec![Value::Int(1)]).await,
        "400 args[0]: unknown"
    );
    let d = describe(&local).await.unwrap();
    let Value::Map(d) = d else { panic!() };
    let set = d.iter().find(|(k, _)| *k == t("admin.config.set")).unwrap();
    assert_eq!(
        encode_value(&set.1).unwrap(),
        encode_value(&admin_describe("admin.config.set").unwrap()).unwrap()
    );
}

/// 20 lokale Verbindungen auf einmal, über `handshakeRate` (10/s) und `connectionsPerIp`
/// (16): Für den lokalen Transport gelten diese Grenzen nicht (9.2, 11.1).
#[tokio::test(flavor = "multi_thread")]
async fn lokal_keine_grenzen_pro_ip() {
    let n = start("viele").await;
    let seeds: Vec<&'static [u8; 32]> = (0..20u8)
        .map(|i| &*Box::leak(Box::new([10 + i; 32])))
        .collect();
    let mut conns = Vec::new();
    for r in futures_join(seeds.iter().map(|s| dial_local(&n, s, n.server))).await {
        conns.push(r.expect("lokale Verbindung"));
    }
    for (i, c) in conns.iter().enumerate() {
        let e = invoke_name(c, "echo", vec![Value::Int(i as i128)])
            .await
            .unwrap();
        assert_eq!(e, Value::Int(i as i128));
    }
}

/// Wartet auf alle Futures gleichzeitig (ohne zusätzliches Paket).
async fn futures_join<F: std::future::Future>(fs: impl Iterator<Item = F>) -> Vec<F::Output> {
    let mut fs: Vec<std::pin::Pin<Box<F>>> = fs.map(Box::pin).collect();
    let mut out: Vec<Option<F::Output>> = (0..fs.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (i, f) in fs.iter_mut().enumerate() {
            if out[i].is_none() {
                match f.as_mut().poll(cx) {
                    std::task::Poll::Ready(v) => out[i] = Some(v),
                    std::task::Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(())
        }
    })
    .await;
    out.into_iter().map(Option::unwrap).collect()
}

#[test]
fn schluessel_local() {
    let dir = std::path::Path::new("x");
    let peer = id(&S2);
    assert_eq!(
        config_local_path(&None, &peer, dir).unwrap(),
        Some(local_path(&peer, dir))
    );
    assert_eq!(config_local_path(&Some(None), &peer, dir).unwrap(), None);
    let pipe = r"\\.\pipe\mein-knoten".to_string();
    if cfg!(windows) {
        assert_eq!(
            config_local_path(&Some(Some(pipe.clone())), &peer, dir).unwrap(),
            Some(pipe)
        );
        assert!(config_local_path(&Some(Some("admin.sock".into())), &peer, dir).is_err());
    } else {
        assert_eq!(
            config_local_path(&Some(Some("admin.sock".into())), &peer, dir).unwrap(),
            Some(dir.join("admin.sock").to_string_lossy().into_owned())
        );
    }
}
