//! Load reports (step 4e.2) like js/src/load.test.ts: `node.load.get` and `node.load.watch` only with
//! `"load": true`, rights as in 12.5 (PLANUNG L10), measuring (L12) and when watch sends (L13).

use alligator::run::{RunOptions, RunningNode, close_node, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::Arc;

static ROOT: [u8; 32] = [7; 32];
/// The counter of sent bytes is per process: the tests of this file run one after another.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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
    let dir = std::env::temp_dir().join(format!("alligator-load-{name}-{}", std::process::id()));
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
    let slow = ServiceMethod {
        name: "slow".into(),
        id: 9,
        describe: None,
        handler: handler(|_c: Call| async move {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            Ok(Value::Null)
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

async fn code(c: &RpcConn, m: &str, args: Vec<Value>) -> u64 {
    match invoke_name(c, m, args).await {
        Ok(_) => 0,
        Err(e) => e.code,
    }
}

static S3: [u8; 32] = [3; 32];
static S4: [u8; 32] = [4; 32];
static S5: [u8; 32] = [5; 32];

#[tokio::test]
async fn load_get_and_watch_rights() {
    let _serial = SERIAL.lock().await;
    let (n, dir) = node(
        "rights",
        r#", "load": true, "hw": {"cpu": {"cores": 8, "score": 200}, "ram": 32768, "net": {"up": 10000, "down": 50000}}"#,
    )
    .await;
    let app = dial(&n, &S3, r#"right("echo"); right("slow");"#).await;
    let v = invoke_name(&app, "node.load.get", vec![]).await.unwrap();
    let (l, hw) = parse_load(&v).unwrap();
    assert_eq!(l.max, 64, "max = limits.inboundCalls");
    assert_eq!(l.open, 0, "the asking call does not count (BA7)");
    let want = parse_hw(&json_value(&serde_json::json!({"cpu": {"cores": 8, "score": 200}, "ram": 32768, "net": {"up": 10000, "down": 50000}}))).unwrap();
    assert_eq!(hw, Some(want), "hw from node.json");
    assert!(
        l.ram.is_none_or(|r| r % 64 == 0),
        "RAM rounded down to 64 MB"
    );
    assert!(
        l.net.is_some_and(|x| x % 1000 == 0 && x <= 10000),
        "net in steps of 10 % of hw.net.up"
    );
    assert_eq!(l.gpu, None, "GPU is not measured");

    let admin_only = dial(&n, &S4, r#"right("admin.status");"#).await;
    assert_eq!(code(&admin_only, "node.load.get", vec![]).await, 403);
    let load_only = dial(&n, &S5, r#"right("node.load.get");"#).await;
    assert_eq!(code(&load_only, "node.load.get", vec![]).await, 0);
    assert_eq!(
        code(&load_only, "echo", vec![Value::Text("x".into())]).await,
        403
    );

    let s = open_stream_name(&app, "node.load.watch", vec![])
        .await
        .unwrap();
    let first = stream_recv(&s).await.unwrap().unwrap();
    assert!(map_get(&first, "hw").is_some(), "first item with hw");
    assert_eq!(
        parse_load(&first).unwrap().0.open,
        0,
        "the watch does not count (BA7)"
    );
    let during = invoke_name(&load_only, "node.load.get", vec![])
        .await
        .unwrap();
    assert_eq!(
        parse_load(&during).unwrap().0.open,
        0,
        "nor the watch of another connection"
    );
    let slow = tokio::spawn({
        let app = app.clone();
        async move { invoke_name(&app, "slow", vec![]).await }
    });
    let mut busy = 0;
    for _ in 0..30 {
        let v = invoke_name(&load_only, "node.load.get", vec![])
            .await
            .unwrap();
        busy = parse_load(&v).unwrap().0.open;
        if busy > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(busy, 1, "a running call of the application counts");
    slow.await.unwrap().unwrap();
    let s2 = open_stream_name(&app, "node.load.watch", vec![])
        .await
        .unwrap();
    assert_eq!(stream_recv(&s2).await.err().map(|e| e.code), Some(429));
    stream_cancel(&s);
    let r3 = match open_stream_name(&load_only, "node.load.watch", vec![]).await {
        Ok(s3) => stream_recv(&s3).await.err().map(|e| e.code),
        Err(e) => Some(e.code),
    };
    assert_eq!(
        r3,
        Some(403),
        "node.load.watch needs its own right or an application method"
    );
    for c in [&app, &admin_only, &load_only] {
        close_rpc(c);
    }
    close_node(&n);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn without_load_true_the_methods_are_missing() {
    let _serial = SERIAL.lock().await;
    let (n, dir) = node("missing", "").await;
    let c = dial(&n, &S3, r#"right("echo");"#).await;
    assert_eq!(code(&c, "node.load.get", vec![]).await, 404);
    close_rpc(&c);
    close_node(&n);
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
async fn own_methods_must_not_use_node_prefixes() {
    let _serial = SERIAL.lock().await;
    let (n, dir) = node("prefixes", "").await;
    close_node(&n);
    let m = |name: &str| ServiceMethod {
        name: name.into(),
        id: 8,
        describe: None,
        handler: handler(|_c: Call| async move { Ok(Value::Null) }),
    };
    for name in ["node.load.get", "node.x", "admin.x"] {
        let r = run_node(
            &dir.join("node.json"),
            RunOptions {
                methods: vec![m(name)],
                ..RunOptions::default()
            },
        )
        .await;
        assert!(
            r.err().is_some_and(|e| e.contains("belongs to the node")),
            "{name}"
        );
    }
    let mut ok = vec![m("load"), m("load.x")];
    ok[1].id = 9;
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods: ok,
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    close_node(&n);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn measure_net_from_hw_minus_sent() {
    let _serial = SERIAL.blocking_lock();
    let now = Arc::new(std::sync::Mutex::new(1_000_000.0));
    let clock = now.clone();
    let hw = Hw {
        net: Some(HwNet {
            up: 1000,
            down: 1000,
        }),
        ..Hw::default()
    };
    let m = LoadMeter::with_clock(Some(hw), 8, || 3, move || *clock.lock().unwrap());
    count_sent(300 * 1024); // 300 KB within the last second
    *now.lock().unwrap() += 1000.0;
    let l = measure_load(&m);
    assert_eq!((l.net, l.open, l.max), (Some(700), 3, 8));
    assert_eq!(
        m.state.lock().unwrap().base.at_ms,
        1_001_000.0,
        "new base after 1 s"
    );
    assert_eq!(
        measure_load(&LoadMeter::new(None, 8, || 0)).net,
        None,
        "without hw.net no net"
    );
}

#[test]
fn watch_sends_on_noticeable_change() {
    let base = Load {
        cpu: Some(50),
        ram: Some(1000),
        net: Some(500),
        open: 0,
        max: 64,
        ..Load::default()
    };
    let with = |f: &dyn Fn(&mut Load)| {
        let mut b = base.clone();
        f(&mut b);
        load_changed(&base, &b)
    };
    assert!(!with(&|_| {}));
    assert!(with(&|l| l.cpu = Some(60)), "10 points");
    assert!(!with(&|l| l.cpu = Some(59)));
    assert!(with(&|l| l.ram = Some(1100)), "10 %");
    assert!(!with(&|l| l.ram = Some(1099)));
    assert!(with(&|l| l.open = 7), "10 % of max");
    assert!(!with(&|l| l.open = 6));
    assert!(with(&|l| l.max = 65));
    assert!(with(&|l| l.cpu = None), "a value disappears");
}
