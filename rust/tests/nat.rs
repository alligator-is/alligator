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
    let dir = std::env::temp_dir().join(format!("alligator-nat-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), format!("{}\n", "02".repeat(32))).unwrap();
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
async fn listener(seed: &'static [u8; 32]) -> std::net::SocketAddr {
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
        },
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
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

    let own = listener(&S3).await;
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
