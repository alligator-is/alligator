//! Local transport (step 3b.3), like js/src/local.test.ts: fresh node with seed 2
//! (no roots), root seed 7, local client seed 5, peers over the network seed 1 and 3.

use alligator::*;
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
        mandates: Vec::new(),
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
        on_conn: Some(Arc::new(move |c| track_conn(&a2, &c, "in"))),
    }
}

/// Fresh node: no roots, no adminRemote; TCP and local.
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
    // Own address per test so parallel tests do not interfere.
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
        net: None,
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
async fn first_roots_only_local() {
    let n = start("roots").await;
    // Over the network: token of the own root, the only one a fresh node knows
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
    // Local without token, with any key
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
    let e = invoke_name(&local, "echo", vec![t("local")]).await.unwrap();
    assert_eq!(e, t("local"));
    // The new root takes effect immediately over the network
    let user = dial(&n, &S3, vec![token(&ROOT, &S3, r#"right("echo");"#)]).await;
    let e = invoke_name(&user, "echo", vec![t("net")]).await.unwrap();
    assert_eq!(e, t("net"));
    // admin.peers shows the local connection without address
    let s = open_stream_name(&local, "admin.peers", vec![Value::Bool(false)])
        .await
        .unwrap();
    let mut found = false;
    while let Ok(Some(v)) = stream_recv(&s).await {
        if let Value::Map(m) = v {
            found |= m
                .iter()
                .any(|(k, v)| *k == t("address") && *v == t("local"));
        }
    }
    assert!(found, "no local connection in admin.peers");
}

#[tokio::test]
async fn wrong_node_and_address_in_use() {
    let n = start("in-use").await;
    let other: &'static PeerId = Box::leak(Box::new(id(&S3)));
    assert!(
        dial_local(&n, &S5, other).await.is_err(),
        "client expects a different node"
    );
    let cfg = load_node_config(&n.dir.join("node.json")).unwrap();
    let setup = Arc::new(node_from_config(&cfg, now_ms()).unwrap());
    let admin = create_admin(setup.identity.peer_id.clone(), Profile::Classic, 0, None);
    assert!(
        serve_local(&n.path, n.svc.clone(), node_config(&setup, &admin)).is_err(),
        "second node on the same address"
    );
    let c = dial_local(&n, &S5, n.server).await.unwrap();
    let e = invoke_name(&c, "echo", vec![Value::Int(1)]).await.unwrap();
    assert_eq!(e, Value::Int(1));
}

/// A file that is not a socket stays (11.1, PLANUNG RA13); the leftover of an ended node goes. From
/// the first moment the socket is only for this user.
#[cfg(unix)]
#[tokio::test]
async fn files_stay_and_leftovers_go() {
    use std::os::unix::fs::PermissionsExt;
    let n = start("local-files").await;
    let cfg = load_node_config(&n.dir.join("node.json")).unwrap();
    let setup = Arc::new(node_from_config(&cfg, now_ms()).unwrap());
    let admin = create_admin(setup.identity.peer_id.clone(), Profile::Classic, 0, None);
    let serve = |p: &std::path::Path| {
        serve_local(
            &p.to_string_lossy(),
            n.svc.clone(),
            node_config(&setup, &admin),
        )
    };

    let file = n.dir.join("notes.txt");
    std::fs::write(&file, "mine").unwrap();
    let e = serve(&file).unwrap_err();
    assert!(e.to_string().contains("not a socket"), "{e}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "mine");

    let old = n.dir.join("old.sock");
    drop(std::os::unix::net::UnixListener::bind(&old).unwrap());
    let task = serve(&old).unwrap();
    let mode = std::fs::metadata(&old).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    task.abort();
}

/// A path that is too long says so to a caller, too, and a second start over such a path leaves the
/// socket of the running node alone (PLANUNG CI24).
#[cfg(unix)]
#[tokio::test]
async fn a_long_path_says_so_and_costs_no_socket() {
    let n = start("local-long").await;
    let cfg = load_node_config(&n.dir.join("node.json")).unwrap();
    let setup = Arc::new(node_from_config(&cfg, now_ms()).unwrap());
    let admin = create_admin(setup.identity.peer_id.clone(), Profile::Classic, 0, None);
    let serve = |p: &str| serve_local(p, n.svc.clone(), node_config(&setup, &admin));
    let long = n.dir.join("n".repeat(110));
    std::fs::create_dir(&long).unwrap();
    std::os::unix::fs::symlink(&long, n.dir.join("s")).unwrap();
    let short = n.dir.join("s/node.sock").to_string_lossy().into_owned();
    let long = long.join("node.sock").to_string_lossy().into_owned();

    let task = serve(&short).unwrap();
    let e = serve(&long).unwrap_err().to_string();
    assert!(e.contains("the path is too long"), "{e}");
    let sc = connect_hello_local(&short, &hs(&S5, n.server), &Hello::default()).await;
    assert!(sc.is_ok(), "the socket is gone");
    let e = connect_hello_local(&long, &hs(&S5, n.server), &Hello::default()).await;
    let e = e.err().unwrap();
    assert!(
        matches!(e, TransportError::LocalPathLong { length, .. } if length == long.len()),
        "{e}"
    );
    assert!(e.to_string().contains("the path is too long"), "{e}");
    task.abort();
}

#[test]
fn default_address() {
    let p = local_path(&id(&S2), std::path::Path::new("x"));
    if cfg!(windows) {
        assert_eq!(p, format!(r"\\.\pipe\alligator-{}", peer_id_text(&id(&S2))));
    } else {
        assert_eq!(
            p,
            std::path::Path::new("x")
                .join("node.sock")
                .to_string_lossy()
        );
    }
}

/// Step 3b.4: over the network 403 even with wrong arguments; local 400 with path.
#[tokio::test]
async fn arguments_after_authorization() {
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

/// 20 local connections at once, above `handshakeRate` (10/s) and `connectionsPerIp`
/// (16): these limits do not apply to the local transport (9.2, 11.1).
#[tokio::test(flavor = "multi_thread")]
async fn local_no_limits_per_ip() {
    let n = start("many").await;
    let seeds: Vec<&'static [u8; 32]> = (0..20u8)
        .map(|i| &*Box::leak(Box::new([10 + i; 32])))
        .collect();
    let mut conns = Vec::new();
    for r in futures_join(seeds.iter().map(|s| dial_local(&n, s, n.server))).await {
        conns.push(r.expect("local connection"));
    }
    for (i, c) in conns.iter().enumerate() {
        let e = invoke_name(c, "echo", vec![Value::Int(i as i128)])
            .await
            .unwrap();
        assert_eq!(e, Value::Int(i as i128));
    }
}

/// Waits for all futures at once (without an extra package).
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
fn key_local() {
    let dir = std::path::Path::new("x");
    let peer = id(&S2);
    assert_eq!(
        config_local_path(&None, &peer, dir).unwrap(),
        Some(local_path(&peer, dir))
    );
    assert_eq!(config_local_path(&Some(None), &peer, dir).unwrap(), None);
    let pipe = r"\\.\pipe\my-node".to_string();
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
