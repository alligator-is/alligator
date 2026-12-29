//! Relay (step 4b.3, PLANUNG R1–R9): a caller reaches a target through a relay node; inside
//! runs a complete connection over the items of two duplex calls.

use alligator::run::{RunOptions, RunningNode, close_node, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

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
        mandates: Vec::new(),
    }
}

async fn node(name: &str, extra: &str) -> (RunningNode, PathBuf) {
    node_seed(name, extra, 2).await
}

async fn node_seed(name: &str, extra: &str, seed: u8) -> (RunningNode, PathBuf) {
    node_held(name, extra, seed, &[]).await
}

/// A node with own tokens in `held/` (for the relay, PLANUNG U4).
async fn node_held(
    name: &str,
    extra: &str,
    seed: u8,
    held: &[TokenBundle],
) -> (RunningNode, PathBuf) {
    let dir = std::env::temp_dir().join(format!("alligator-relay-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for b in held {
        save_held(&held_dir(&dir.join("node.json")), b).unwrap();
    }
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
    let slow = ServiceMethod {
        name: "slow".into(),
        id: 9,
        describe: None,
        handler: handler(|_: Call| async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            Ok(Value::Text("done".into()))
        }),
    };
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods: vec![echo, slow],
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

static SA: [u8; 32] = [0x32; 32];
static SB: [u8; 32] = [0x31; 32];
static SC: [u8; 32] = [0x33; 32];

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

/// The target B: a node without IP of its own that only serves `echo`.
fn target() -> (NodeShared, Arc<Service>) {
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let svc = create_service(vec![echo]).unwrap();
    let node = start_node(
        svc.clone(),
        NodeConfig {
            handshake: hs(&SB, None),
            accept: AcceptOptions {
                timeout: Duration::from_secs(10),
                failure_delay: Duration::ZERO,
            },
            hello: Hello::default(),
            limits: DEFAULT_LIMITS,
            rpc: Arc::new(RpcConfig::default),
            on_conn: None,
        },
    );
    (node, svc)
}

fn leak(p: PeerId) -> &'static PeerId {
    Box::leak(Box::new(p))
}

async fn wait_reserved(relay: &RpcConn, target: &PeerId) {
    // the reservation is there as soon as connect no longer answers 503 at once
    for _ in 0..100 {
        let s = open_stream_name(
            relay,
            "node.relay.connect",
            vec![Value::Bytes(target.0.clone())],
        )
        .await
        .unwrap();
        match tokio::time::timeout(Duration::from_millis(50), stream_recv(&s)).await {
            Ok(Err(e)) if e.code == 503 => tokio::time::sleep(Duration::from_millis(20)).await,
            _ => {
                stream_cancel(&s);
                return;
            }
        }
    }
    panic!("no reservation");
}

/// Handshake configuration in profile pq with an empty key cache of its own.
fn hs_pq(seed: &'static [u8; 32], remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Pq,
        keys: Some(Box::leak(Box::new(create_key_cache(0)))),
        ..hs(seed, remote)
    }
}

/// The first connection in profile pq only fetches the static key: its end must not overtake
/// HELLO_R with the key (4.1; found in 4c.9 in Go).
#[tokio::test]
async fn first_contact_in_pq_through_the_relay() {
    static RELAY: [u8; 32] = [0x30; 32];
    let pq_id = |seed: &[u8; 32]| leak(create_identity(seed, Profile::Pq).unwrap().peer_id);
    let config = |seed: &'static [u8; 32]| NodeConfig {
        handshake: hs_pq(seed, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
        on_conn: None,
    };
    // the relay, without checking rights
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let methods = create_service(relay_methods()).unwrap();
    let relay = tokio::spawn(serve_listener(ln, methods, config(&RELAY)));
    let dial = async |seed: &'static [u8; 32]| {
        let hs = hs_pq(seed, Some(pq_id(&RELAY)));
        let sc = connect_hello(addr.as_str(), &hs, &Hello::default())
            .await
            .unwrap();
        serve_rpc(sc, None, RpcConfig::default())
    };
    let reserved = Arc::new(tokio::sync::Notify::new());
    let on_reserved = reserved.clone();
    let listen = relay_listen(
        dial(&SB).await,
        start_node(create_service(vec![]).unwrap(), config(&SB)),
        Some(Box::new(move || on_reserved.notify_one())),
    );
    reserved.notified().await;
    let a_rel = dial(&SA).await;
    for i in 0..5 {
        // each time with an empty key cache
        let hs = hs_pq(&SA, Some(pq_id(&SB)));
        if let Err(e) = relay_connect(&a_rel, &hs, &Hello::default()).await {
            panic!("first contact {i}: {e:?}");
        }
    }
    listen.abort();
    relay.abort();
}

#[tokio::test]
async fn call_through_the_relay() {
    let (r, dir) = node("serve", r#", "relay": {"serve": true}"#).await;
    let (b_node, b_svc) = target();
    let b_rel = dial(
        &r,
        &SB,
        r#"right("node.relay.reserve"); right("node.relay.accept");"#,
    )
    .await;
    let listen = relay_listen(b_rel.clone(), b_node.clone(), None);
    let a_rel = dial(&r, &SA, r#"right("node.relay.connect");"#).await;
    let b_id = leak(id(&SB));
    wait_reserved(&a_rel, b_id).await;

    let hello = Hello {
        manifest_hash: b_svc.manifest_hash.clone(),
        ..Hello::default()
    };
    let sc = relay_connect(&a_rel, &hs(&SA, Some(b_id)), &hello)
        .await
        .unwrap();
    assert!(sc.remote_addr.is_none(), "no IP inside (R8)");
    let inner = serve_rpc(sc, None, RpcConfig::default());
    // 40 KB there and back (a call holds at most 64 KiB): several items of at most 16 KiB
    let big = Value::Bytes((0..40_000u32).map(|i| i as u8).collect());
    assert_eq!(
        invoke_name(&inner, "echo", vec![big.clone()])
            .await
            .unwrap(),
        big
    );
    // graceful close works over the relay (empty item = end of a direction, R7)
    close_rpc_gracefully(&inner, Duration::from_secs(2)).await;

    // errors (R2, R4, R5)
    let c_id = id(&SC);
    let s = open_stream_name(
        &a_rel,
        "node.relay.connect",
        vec![Value::Bytes(c_id.0.clone())],
    )
    .await
    .unwrap();
    assert_eq!(
        stream_recv(&s).await.unwrap_err().code,
        503,
        "no reservation"
    );
    let s = open_stream_name(&a_rel, "node.relay.connect", vec![Value::Bytes(id(&SA).0)])
        .await
        .unwrap();
    assert_eq!(
        stream_recv(&s).await.unwrap_err().code,
        400,
        "not to oneself"
    );
    let s = open_stream_name(&b_rel, "node.relay.accept", vec![Value::Int(999)])
        .await
        .unwrap();
    assert_eq!(
        stream_recv(&s).await.unwrap_err().code,
        404,
        "unknown conn-id"
    );
    let c_rel = dial(&r, &SC, r#"right("admin.status");"#).await;
    let s = open_stream_name(
        &c_rel,
        "node.relay.connect",
        vec![Value::Bytes(b_id.0.clone())],
    )
    .await
    .unwrap();
    assert_eq!(
        stream_recv(&s).await.unwrap_err().code,
        403,
        "needs a right"
    );

    // a second reservation replaces the first, which ends normally (R3)
    let again = relay_listen(b_rel.clone(), b_node.clone(), None);
    assert!(
        tokio::time::timeout(Duration::from_secs(5), listen)
            .await
            .unwrap()
            .unwrap()
            .is_ok()
    );
    again.abort();
    for c in [&a_rel, &b_rel, &c_rel] {
        close_rpc(c);
    }
    close_node(&r);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn without_serve_the_methods_are_missing() {
    let (r, dir) = node("off", "").await;
    let c = dial(&r, &SB, r#"right("node.relay.reserve");"#).await;
    let s = open_stream_name(&c, "node.relay.reserve", vec![]).await;
    let code = match s {
        Err(e) => e.code,
        Ok(s) => stream_recv(&s).await.unwrap_err().code,
    };
    assert_eq!(code, 404);
    close_rpc(&c);
    close_node(&r);
    let _ = std::fs::remove_dir_all(dir);
}

fn map_get<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    match v {
        Value::Map(m) => m
            .iter()
            .find(|(x, _)| *x == Value::Text(k.into()))
            .map(|(_, v)| v),
        _ => None,
    }
}

#[tokio::test]
async fn node_reachable_only_through_its_relay() {
    let (r, rdir) = node("use-r", r#", "relay": {"serve": true}"#).await;
    let port = r.addresses[0].rsplit(':').next().unwrap();
    let relay_addr = format!("/ip4/127.0.0.1/tcp/{port}/alg-relay/{}", r.peer);
    // B (seed 0x31) holds a reservation; its token for the relay lies in held/ (U4)
    let held = token(
        &SB,
        r#"right("node.relay.reserve"); right("node.relay.accept");"#,
    );
    let (b, bdir) = node_held(
        "use-b",
        &format!(r#", "relay": {{"use": ["{relay_addr}"]}}"#),
        0x31,
        &[held],
    )
    .await;
    // A dials only the relay address; its token is good at the relay and at B
    let tokens = vec![token(
        &SA,
        r#"right("node.relay.connect"); right("echo"); right("admin.status"); right("admin.peers");"#,
    )];
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let b_id = leak(b.peer_id.clone());
    let opts = DialOptions {
        tokens: tokens.clone(),
        ..DialOptions::default()
    };
    let addrs = vec![parse_multiaddr(&relay_addr).unwrap()];
    let mut sc = None;
    for _ in 0..100 {
        // until the reservation holds
        if let Ok(x) = connect_addrs_with(&addrs, &hs(&SA, Some(b_id)), &hello, &opts).await {
            sc = Some(x);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let inner = serve_rpc(
        sc.expect("over the relay"),
        None,
        RpcConfig {
            tokens,
            ..RpcConfig::default()
        },
    );
    assert_eq!(
        invoke_name(&inner, "echo", vec![Value::Text("hi".into())])
            .await
            .unwrap(),
        Value::Text("hi".into())
    );
    // admin.status: the relay is reserved, its address is in the record (U6, U8)
    let st = invoke_name(&inner, "admin.status", vec![]).await.unwrap();
    let relays = map_get(&st, "relays").unwrap();
    let Value::Array(relays) = relays else {
        panic!("relays")
    };
    assert_eq!(
        map_get(&relays[0], "address"),
        Some(&Value::Text(relay_addr.clone()))
    );
    assert_eq!(map_get(&relays[0], "reserved"), Some(&Value::Bool(true)));
    let Some(Value::Array(addresses)) = map_get(&st, "addresses") else {
        panic!("addresses")
    };
    assert!(addresses.contains(&Value::Text(relay_addr.clone())));
    // admin.peers: A came in over the relay (U5), B's own connection to the relay goes out
    let peers = open_stream_name(&inner, "admin.peers", vec![Value::Bool(false)])
        .await
        .unwrap();
    let mut seen = Vec::new();
    while let Some(p) = tokio::time::timeout(Duration::from_secs(5), stream_recv(&peers))
        .await
        .unwrap()
        .unwrap()
    {
        seen.push((
            map_get(&p, "direction").cloned().unwrap(),
            map_get(&p, "address").cloned().unwrap(),
        ));
    }
    assert!(seen.contains(&(Value::Text("in".into()), Value::Text("relay".into()))));
    assert!(seen.iter().any(|(d, _)| *d == Value::Text("out".into())));
    close_rpc_gracefully(&inner, Duration::from_secs(2)).await;
    close_node(&b);
    close_node(&r);
    let _ = std::fs::remove_dir_all(bdir);
    let _ = std::fs::remove_dir_all(rdir);
}

#[test]
fn relay_addresses_are_dialed_last() {
    let relay = id(&SB);
    let ra = parse_multiaddr(&format!(
        "/dns4/relay.example.org/tcp/443/alg-relay/{}",
        peer_id_text(&relay)
    ))
    .unwrap();
    let Ok(DialTarget::Relay { via, relay: r }) = dial_target(&ra) else {
        panic!("relay address")
    };
    assert_eq!(r, relay);
    assert!(matches!(*via, DialTarget::Tcp { port: 443, .. }));
    let (base, r2) = relay_base(&ra).unwrap();
    assert_eq!(
        multiaddr_text(&base).unwrap(),
        "/dns4/relay.example.org/tcp/443"
    );
    assert_eq!(r2, relay);
    // a relay address without tcp is not dialable
    let bad = parse_multiaddr(&format!("/ip4/1.2.3.4/alg-relay/{}", peer_id_text(&relay))).unwrap();
    assert!(dial_target(&bad).is_err());
}

/// Hole punching (12.4, PLANUNG P1–P9): A and B know each other only over the relay; after
/// `node_hole_punch` A has a direct TCP connection to B and the relayed one closes.
#[tokio::test]
async fn hole_punch_gives_a_direct_connection() {
    let (r, rdir) = node("punch-r", r#", "relay": {"serve": true}"#).await;
    let port = r.addresses[0].rsplit(':').next().unwrap();
    let relay_addr = format!("/ip4/127.0.0.1/tcp/{port}/alg-relay/{}", r.peer);
    let held = token(
        &SB,
        r#"right("node.relay.reserve"); right("node.relay.accept");"#,
    );
    let (b, bdir) = node_held(
        "punch-b",
        &format!(r#", "relay": {{"use": ["{relay_addr}"]}}"#),
        0x31,
        &[held],
    )
    .await;
    // A is a running node itself (seed 0x32 = SA); its tokens: relay and echo at B
    let a_tok = token(
        &SA,
        r#"right("node.relay.connect"); right("echo"); right("slow");"#,
    );
    // hole punching by hand here (node_hole_punch), not by the manager (VM7)
    let (a, adir) = node_held(
        "punch-a",
        r#", "connect": {"punch": false}"#,
        0x32,
        &[a_tok],
    )
    .await;
    // A dials as a node, with its own tokens from held/ (D4)
    let addrs = vec![parse_multiaddr(&relay_addr).unwrap()];
    let mut relayed = None;
    for _ in 0..100 {
        if let Ok(x) = alligator::run::node_dial(&a, &b.peer_id, &addrs).await {
            relayed = Some(x);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let relayed = relayed.expect("over the relay");
    assert_eq!(remote_addr(&relayed), None);
    assert_eq!(
        invoke_name(&relayed, "echo", vec![Value::Text("relayed".into())])
            .await
            .unwrap(),
        Value::Text("relayed".into())
    );
    // node.nat.sync without a right: B dials the candidate it got (finding in 4b.6)
    let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let probe_addr = format!("/ip4/127.0.0.1/tcp/{}", probe.local_addr().unwrap().port());
    invoke_name(
        &relayed,
        "node.nat.punch",
        vec![Value::Array(vec![Value::Bytes(
            parse_multiaddr(&probe_addr).unwrap(),
        )])],
    )
    .await
    .unwrap();
    notify(&relayed, "node.nat.sync", vec![]).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), probe.accept())
        .await
        .expect("B dials after node.nat.sync")
        .unwrap();
    // a call that runs over the relay meanwhile still gets its answer (12.4; finding of 4c.9)
    let slow = tokio::spawn({
        let relayed = relayed.clone();
        async move { invoke_name(&relayed, "slow", vec![]).await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let direct = alligator::run::node_hole_punch(&a, &relayed)
        .await
        .expect("direct connection");
    assert!(remote_addr(&direct).is_some(), "direct over TCP");
    assert_eq!(direct.peer.as_ref(), Some(&b.peer_id));
    assert_eq!(
        invoke_name(&direct, "echo", vec![Value::Text("direct".into())])
            .await
            .unwrap(),
        Value::Text("direct".into())
    );
    assert_eq!(slow.await.unwrap().unwrap(), Value::Text("done".into()));
    // the relayed connection is closed gently (P7)
    for _ in 0..100 {
        if rpc_closed(&relayed) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(rpc_closed(&relayed));
    close_rpc(&direct);
    close_node(&a);
    close_node(&b);
    close_node(&r);
    for d in [adir, bdir, rdir] {
        let _ = std::fs::remove_dir_all(d);
    }
}

/// `node.nat.punch` only over a relay (P1), with checked candidates (P3).
#[tokio::test]
async fn hole_punch_rules() {
    let (b, bdir) = node("punch-tcp", "").await;
    let c = dial(&b, &SC, r#"right("echo");"#).await;
    let arg = Value::Array(vec![Value::Bytes(
        parse_multiaddr("/ip4/127.0.0.1/tcp/4100").unwrap(),
    )]);
    let e = invoke_name(&c, "node.nat.punch", vec![arg])
        .await
        .unwrap_err();
    assert_eq!(e.code, 403);
    close_rpc(&c);
    close_node(&b);
    let _ = std::fs::remove_dir_all(bdir);

    let lo: std::net::SocketAddr = "127.0.0.1:4100".parse().unwrap();
    let any: std::net::SocketAddr = "0.0.0.0:4100".parse().unwrap();
    let pub_ip: std::net::IpAddr = "203.0.113.7".parse().unwrap();
    // loopback only when the node itself listens only on loopback
    assert_eq!(
        punch_candidates(&[lo], &[pub_ip]),
        vec![lo, "203.0.113.7:4100".parse().unwrap()]
    );
    let ma = |t: &str| Value::Bytes(parse_multiaddr(t).unwrap());
    let list = |v: Vec<Value>| Value::Array(v);
    let punch_targets = |v: &Value, at: std::net::SocketAddr| {
        let (tcp, quic) = (vec![at], vec![]);
        alligator::punch_targets(v, &PunchAddrs { tcp, quic }, false).map(|t| t.tcp)
    };
    assert_eq!(
        punch_targets(&list(vec![ma("/ip4/127.0.0.1/tcp/1")]), any),
        Some(vec![])
    );
    assert_eq!(
        punch_targets(&list(vec![ma("/ip4/127.0.0.1/tcp/1")]), lo),
        Some(vec!["127.0.0.1:1".parse().unwrap()])
    );
    // multicast, link-local, port 0 are left out; dns, unix and an empty list are wrong
    assert_eq!(
        punch_targets(
            &list(vec![
                ma("/ip4/224.0.0.1/tcp/1"),
                ma("/ip6/fe80::1/tcp/1"),
                ma("/ip4/203.0.113.7/tcp/0")
            ]),
            any
        ),
        Some(vec![])
    );
    assert_eq!(
        punch_targets(&list(vec![ma("/dns4/example.org/tcp/1")]), any),
        None
    );
    assert_eq!(punch_targets(&list(vec![]), any), None);
    assert_eq!(
        punch_targets(&list(vec![ma("/ip4/1.2.3.4/tcp/1"); 9]), any),
        None
    );
}
