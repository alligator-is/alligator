//! Reachability help (step 4b.1, PLANUNG N1–N5): `node.nat.observed` and `node.nat.dialback`
//! for every admitted peer without a right, only the own IP, once per minute.

use alligator::run::{RunOptions, RunningNode, close_node, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

static ROOT: [u8; 32] = [7; 32];

fn id(seed: &[u8; 32]) -> PeerId {
    create_identity(seed, Profile::Classic).unwrap().peer_id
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
    }
}

async fn node(name: &str, extra: &str) -> (RunningNode, PathBuf) {
    node_seed(name, extra, 2).await
}

async fn node_seed(name: &str, extra: &str, seed: u8) -> (RunningNode, PathBuf) {
    let dir = std::env::temp_dir().join(format!("alligator-nat-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("node.seed"),
        format!("{}\n", format!("{seed:02x}").repeat(32)),
    )
    .unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["{}"], "limits": {{"datalogTimeMs": 1000}}{extra}}}"#,
            root_id_text(&root)
        ),
    )
    .unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods: vec![echo],
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    (n, dir)
}

async fn dial(n: &RunningNode, seed: &'static [u8; 32], code: &str) -> RpcConn {
    let tokens = if code.is_empty() {
        vec![]
    } else {
        vec![token(seed, code)]
    };
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let remote: &'static PeerId = Box::leak(Box::new(n.peer_id.clone()));
    let hs = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote: Some(remote),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    };
    let sc = connect_hello(n.addresses[0].as_str(), &hs, &hello)
        .await
        .unwrap();
    serve_rpc(
        sc,
        None,
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    )
}

async fn code(c: &RpcConn, m: &str, args: Vec<Value>) -> u64 {
    match invoke_name(c, m, args).await {
        Ok(_) => 0,
        Err(e) => e.code,
    }
}

static S3: [u8; 32] = [3; 32];
static S4: [u8; 32] = [4; 32];

/// A plain node with the identity of `seed` that accepts handshakes (the target of a dialback).
async fn listener(seed: &'static [u8; 32], heard: Option<Arc<ReachHeard>>) -> std::net::SocketAddr {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap();
    let cfg = NodeConfig {
        handshake: HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            seed,
            remote: None,
            ephemeral: None,
            keys: None,
            kem_random: None,
            net: None,
        },
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || {
            let heard = heard.clone();
            RpcConfig {
                heard: heard
                    .map(|h| Arc::new(move |p: &PeerId, quic: bool| reach_heard(&h, p, quic)) as _),
                ..RpcConfig::default()
            }
        }),
        on_conn: None,
    };
    tokio::spawn(serve_listener(ln, create_service(vec![]).unwrap(), cfg));
    addr
}

fn ma(s: &str) -> Value {
    Value::Bytes(parse_multiaddr(s).unwrap())
}

#[tokio::test]
async fn observed_and_dialback() {
    let (n, dir) = node("help", "").await;
    // admitted, but without a right for any application method
    let c = dial(&n, &S3, r#"right("admin.status");"#).await;
    assert_eq!(code(&c, "echo", vec![Value::Text("x".into())]).await, 403);

    let v = invoke_name(&c, "node.nat.observed", vec![]).await.unwrap();
    let Value::Bytes(b) = &v else { panic!("{v:?}") };
    let text = multiaddr_text(b).unwrap();
    assert!(text.starts_with("/ip4/127.0.0.1/tcp/"), "{text}");
    assert_eq!(code(&c, "node.nat.observed", vec![Value::Null]).await, 400);

    // checks before dialing: they use up nothing
    assert_eq!(code(&c, "node.nat.dialback", vec![]).await, 400);
    assert_eq!(
        code(&c, "node.nat.dialback", vec![ma("/dns/localhost/tcp/1")]).await,
        400
    );
    assert_eq!(
        code(&c, "node.nat.dialback", vec![ma("/ip4/10.1.2.3/tcp/1")]).await,
        403
    );

    let own = listener(&S3, None).await;
    let target = ma(&format!("/ip4/127.0.0.1/tcp/{}", own.port()));
    assert_eq!(
        invoke_name(&c, "node.nat.dialback", vec![target.clone()])
            .await
            .unwrap(),
        Value::Bool(true)
    );
    // once per minute and caller
    assert_eq!(code(&c, "node.nat.dialback", vec![target]).await, 429);

    // another caller: a port where nobody with its identity listens → false
    let c4 = dial(&n, &S4, r#"right("admin.status");"#).await;
    let wrong = ma(&format!("/ip4/127.0.0.1/tcp/{}", own.port())); // S3 listens there, not S4
    assert_eq!(
        invoke_name(&c4, "node.nat.dialback", vec![wrong])
            .await
            .unwrap(),
        Value::Bool(false)
    );
    // eight addresses in a minute (9.2)
    for _ in 0..7 {
        let at = ma(&format!(
            "/ip4/127.0.0.1/tcp/{}",
            listener(&S3, None).await.port()
        ));
        let v = invoke_name(&c, "node.nat.dialback", vec![at]).await;
        assert_eq!(v.unwrap(), Value::Bool(true));
    }
    let ninth = ma("/ip4/127.0.0.1/tcp/1");
    assert_eq!(code(&c, "node.nat.dialback", vec![ninth]).await, 429);
    for x in [&c, &c4] {
        close_rpc(x);
    }
    close_node(&n);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn nat_false_removes_the_methods() {
    let (n, dir) = node("off", r#", "nat": false"#).await;
    let c = dial(&n, &S3, r#"right("admin.status");"#).await;
    assert_eq!(code(&c, "node.nat.observed", vec![]).await, 404);
    assert_eq!(code(&c, "node.nat.dialback", vec![]).await, 404);
    assert_eq!(code(&c, "node.nat.punch", vec![]).await, 404);
    close_rpc(&c);
    close_node(&n);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn nat_parts_on_their_own() {
    // only observed (PLANUNG Y1, Y2)
    let (n, dir) = node("parts", r#", "nat": {"dialback": false, "punch": false}"#).await;
    let c = dial(&n, &S3, r#"right("admin.status");"#).await;
    assert_eq!(code(&c, "node.nat.observed", vec![]).await, 0);
    assert_eq!(code(&c, "node.nat.dialback", vec![]).await, 404);
    assert_eq!(code(&c, "node.nat.punch", vec![]).await, 404);
    close_rpc(&c);
    close_node(&n);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn socket_multiaddr_maps_ipv4_in_ipv6() {
    let a: std::net::SocketAddr = "[::ffff:192.0.2.7]:4001".parse().unwrap();
    assert_eq!(
        multiaddr_text(&socket_multiaddr(&a)).unwrap(),
        "/ip4/192.0.2.7/tcp/4001"
    );
    let b: std::net::SocketAddr = "[2001:db8::1]:4001".parse().unwrap();
    assert_eq!(
        multiaddr_text(&socket_multiaddr(&b)).unwrap(),
        "/ip6/2001:db8::1/tcp/4001"
    );
}

async fn free_port() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    l.local_addr().unwrap().port()
}

#[tokio::test]
async fn reachability_by_majority() {
    let mut nodes = Vec::new();
    let mut conns = Vec::new();
    for (i, seed) in [0x21u8, 0x22, 0x23].into_iter().enumerate() {
        let (n, dir) = node_seed(&format!("helper{i}"), "", seed).await;
        conns.push(dial(&n, &S3, r#"right("admin.status");"#).await);
        nodes.push((n, dir));
    }
    let helpers = nat_helpers(&conns).await;
    assert_eq!(helpers.len(), 3);
    // loopback is no candidate (E2)
    let observed = observed_addrs(&helpers).await;
    assert_eq!(observed.len(), 3);
    assert!(reach_candidates(&[], &observed, &["0.0.0.0:4001".parse().unwrap()], &[]).is_empty());

    let heard = Arc::new(ReachHeard::default());
    let own = listener(&S3, Some(heard.clone())).await;
    let a = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{}", own.port())).unwrap();
    let b = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{}", free_port().await)).unwrap();
    let r = check_reach(&helpers, &observed, &[a.clone(), b.clone()], &heard).await;
    assert_eq!(r.state, REACH_PUBLIC);
    assert_eq!(r.reachable, vec![a.clone()]);
    assert_eq!(r.unreachable, vec![b.clone()]);

    let c = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{}", free_port().await)).unwrap();
    let r = check_reach(&helpers, &observed, std::slice::from_ref(&c), &heard).await;
    assert_eq!(r.state, REACH_PRIVATE);
    // the same address again within a minute: 429 from every helper, so open (E6)
    let r = check_reach(&helpers, &observed, std::slice::from_ref(&c), &heard).await;
    assert_eq!(r.state, REACH_UNKNOWN);
    // fewer than three helpers: nothing is checked
    let r = check_reach(&helpers[..2], &observed, &[a], &heard).await;
    assert_eq!(r.state, REACH_UNKNOWN);
    assert!(r.reachable.is_empty() && r.unreachable.is_empty());
    // the helpers say that they reach it, but nobody has come: the word alone does not count
    let deaf = listener(&S3, None).await;
    let d = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{}", deaf.port())).unwrap();
    let r = check_reach(&helpers, &observed, &[d], &heard).await;
    assert_eq!(r.state, REACH_UNKNOWN);
    assert!(r.reachable.is_empty() && r.unreachable.is_empty());

    for c in &conns {
        close_rpc(c);
    }
    for (n, dir) in nodes {
        close_node(&n);
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[test]
fn candidates_and_record() {
    let m = |s: &str| parse_multiaddr(s).unwrap();
    let record = vec![
        m("/ip4/203.0.113.5/tcp/4001"),
        m("/ip4/192.168.1.9/tcp/4001"),
    ];
    let observed = vec![
        Some(m("/ip4/198.51.100.7/tcp/53311")),
        Some(m("/ip4/198.51.100.7/tcp/53999")),
        Some(m("/ip4/10.0.0.2/tcp/1234")),
    ];
    let listen: Vec<std::net::SocketAddr> = ["0.0.0.0:4001", "0.0.0.0:4002", "[::]:4003"]
        .iter()
        .map(|a| a.parse().unwrap())
        .collect();
    // IPv6 only with the IPv6 ports (PLANUNG J6)
    assert_eq!(
        reach_candidates(
            &[],
            &[Some(m("/ip6/2001:db8:2::10/tcp/50000")), None],
            &listen,
            &[]
        ),
        vec![m("/ip6/2001:db8:2::10/tcp/4003")]
    );
    // public record addresses, then every observed public IP with every own port
    assert_eq!(
        reach_candidates(&record, &observed, &listen, &[]),
        vec![
            m("/ip4/203.0.113.5/tcp/4001"),
            m("/ip4/198.51.100.7/tcp/4001"),
            m("/ip4/198.51.100.7/tcp/4002"),
        ]
    );
    let r = Reach {
        state: REACH_PUBLIC,
        reachable: vec![m("/ip4/198.51.100.7/tcp/4001")],
        unreachable: vec![m("/ip4/203.0.113.5/tcp/4001")],
    };
    assert_eq!(
        reach_record(&record, &r),
        vec![
            m("/ip4/192.168.1.9/tcp/4001"),
            m("/ip4/198.51.100.7/tcp/4001")
        ]
    );
}

#[tokio::test]
async fn admin_status_shows_reach() {
    let (n, dir) = node_seed("status", "", 0x24).await;
    let c = dial(&n, &S4, r#"right("admin.status");"#).await;
    let v = invoke_name(&c, "admin.status", vec![]).await.unwrap();
    let Value::Map(m) = v else { panic!() };
    let get = |k: &str| {
        m.iter()
            .find(|(x, _)| *x == Value::Text(k.into()))
            .map(|(_, v)| v.clone())
    };
    assert_eq!(get("reach"), Some(Value::Text("unknown".into())));
    assert!(matches!(get("addresses"), Some(Value::Array(_))));
    close_rpc(&c);
    close_node(&n);
    let _ = std::fs::remove_dir_all(dir);
}

/// A candidate is checked only by helpers that see the node from its IP, at most 3; the
/// others would answer 403 (PLANUNG J5).
#[test]
fn helpers_by_observed_ip() {
    let m = |s: &str| Some(parse_multiaddr(s).unwrap());
    let observed = vec![
        m("/ip4/198.51.100.7/tcp/1"),
        m("/ip6/2001:db8:2::10/tcp/2"),
        None,
        m("/ip6/2001:db8:2::10/tcp/3"),
        m("/ip4/198.51.100.7/tcp/4"),
    ];
    let c = |s: &str| parse_multiaddr(s).unwrap();
    assert_eq!(
        helpers_for(&observed, &c("/ip6/2001:db8:2::10/tcp/4100")),
        vec![1, 3]
    );
    assert_eq!(
        helpers_for(&observed, &c("/ip4/198.51.100.7/tcp/4100")),
        vec![0, 4]
    );
    assert!(helpers_for(&observed, &c("/ip4/203.0.113.9/tcp/4100")).is_empty());
}
