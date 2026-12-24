//! The Mainline DHT in a running node, in a small network on 127.0.0.1 (SPEC 2.5, 11.4, PLANUNG
//! DH21, DH24). Same cases as js/src/mainline-run.test.ts and go/mainline_run_test.go.

mod mainline_net;

use std::sync::Arc;
use std::time::{Duration, Instant};

use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_dht_lookup, run_node,
    stop_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use mainline_net::*;
use serde_json::{Value as J, json};
use tokio::net::UdpSocket;

const ROOT: [u8; 32] = [7; 32];

/// A TCP port on 127.0.0.1 that is free.
fn free_port() -> u16 {
    let l = std::net::TcpListener::bind((LOOP, 0)).unwrap();
    l.local_addr().unwrap().port()
}

struct Node {
    n: RunningNode,
    at: String,
    dir: Dir,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
    }
}

/// The files of a node on 127.0.0.1 that publishes its address; everybody has the right for "echo".
fn files(n: u8, extra: J) -> (Dir, String) {
    let dir = temp_dir();
    let path = dir.0.join("node.json");
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let holder = hex::encode(&peer(n).0);
    let code = format!("holder(hex:{holder}); right(\"echo\"); right_prefix(\"admin.\");");
    let token = Biscuit::builder().code(code.as_str()).unwrap();
    let token = TokenBundle {
        token: token.build(&key).unwrap().to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
    };
    save_held(&held_dir(&path), &token).unwrap();
    std::fs::write(dir.0.join("node.seed"), hex::encode([n; 32]) + "\n").unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let at = format!("/ip4/127.0.0.1/tcp/{}", free_port());
    let mut cfg = json!({ "v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": [at], "announce": [at], "mdns": false, "local": false, "adminRemote": true,
        "roots": [root_id_text(&root)], "connect": { "lookup": false },
        "limits": { "datalogTimeMs": 1000 } });
    for (k, v) in extra.as_object().unwrap() {
        cfg[k] = v.clone();
    }
    std::fs::write(&path, cfg.to_string()).unwrap();
    (dir, at)
}

/// `held` lives as long as the methods of the node.
async fn start(dir: &Dir, held: Arc<()>) -> Result<RunningNode, String> {
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(move |c: Call| {
            let _ = &held;
            async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) }
        }),
    };
    let opts = RunOptions {
        methods: vec![echo],
        dial_loopback: true,
        mainline_test: MainlineTest {
            tick: Some(TICK),
            timeout: Some(TIMEOUT),
            clock: None,
        },
        ..Default::default()
    };
    run_node(&dir.0.join("node.json"), opts).await
}

async fn try_node(n: u8, extra: J) -> Result<Node, String> {
    let (dir, at) = files(n, extra);
    let n = start(&dir, Arc::default()).await?;
    Ok(Node { n, at, dir })
}

async fn node(n: u8, extra: J) -> Node {
    try_node(n, extra).await.unwrap()
}

fn status(n: &Node) -> MainlineStatus {
    node_mainline_status(&n.n).unwrap()
}

async fn call(from: &Node, to: &Node, name: &str, args: Vec<Value>) -> Value {
    let r = node_call(&from.n, &to.n.peer_id, name, args, &Default::default()).await;
    r.unwrap()
}

fn field(v: &Value, name: &str) -> Value {
    let Value::Map(m) = v else {
        panic!("not a map: {v:?}")
    };
    let of = m.iter().find(|(k, _)| *k == Value::Text(name.into()));
    of.unwrap().1.clone()
}

#[tokio::test]
async fn nodes_connect_only_with_the_peer_id_and_off_means_off() {
    let net = network(10).await;
    let mainline = json!({ "bootstrap": net.bootstrap });
    let one = node(1, json!({ "mainline": mainline })).await;
    let two = node(2, json!({ "mainline": mainline, "announce": [] })).await;
    until("one is published", || status(&one).run.published == 8).await;
    until("two is ready", || status(&two).run.state == DHT_READY).await;
    let who = &one.n.peer_id;
    let found = node_mainline_lookup(&two.n, who).await.unwrap().unwrap();
    assert_eq!(texts(&found), [one.at.as_str()]);
    let hello = Value::Text("hello".into());
    assert_eq!(call(&two, &one, "echo", vec![hello.clone()]).await, hello);
    let s = field(&call(&two, &one, "admin.status", vec![]).await, "mainline");
    assert_eq!(field(&s, "state"), Value::Text("ready".into()));
    assert_eq!(field(&s, "published"), Value::Int(8));
    assert_eq!(field(&s, "weak-key"), Value::Bool(true));
    assert_eq!(field(&s, "too-large"), Value::Bool(false));
    assert!(matches!(field(&s, "contacts"), Value::Int(n) if n > 0));
    let c = field(
        &call(&two, &one, "admin.config.get", vec![]).await,
        "mainline",
    );
    let boot = Value::Array(vec![Value::Text(net.bootstrap[0].clone())]);
    assert_eq!(field(&c, "on"), Value::Bool(true));
    assert_eq!(field(&c, "bootstrap"), boot);
    assert_eq!(field(&c, "port"), Value::Null);

    let off = node(3, json!({})).await;
    assert!(node_mainline_status(&off.n).is_none());
    assert!(!off.n.discovery.contains(&"mainline".into()));
    assert!(one.n.discovery.contains(&"mainline".into()));
    assert!(node_mainline_lookup(&off.n, who).await.is_err());
    let connect = json!({ "lookup": false, "pkarr": false });
    let quiet = json!({ "mainline": mainline, "announce": [], "connect": connect });
    let quiet = node(4, quiet).await;
    until("ready", || status(&quiet).run.state == DHT_READY).await;
    let before = net.count("get");
    let o = ConnectOptions::default();
    assert!(node_connect(&off.n, who, &o).await.is_err());
    let r = node_connect(&quiet.n, who, &o).await;
    assert!(r.is_err(), "connect.pkarr counts for Mainline too");
    assert_eq!(net.count("get"), before);
    [&off, &one].iter().for_each(|n| close_node(&n.n));
    let cached = |n: &Node| n.dir.0.join(MAINLINE_CACHE_FILE).exists();
    assert_eq!((cached(&one), cached(&off)), (true, false));
}

/// It asks these start contacts and publishes a private address only if it knows that it is on
/// loopback.
#[tokio::test]
async fn a_node_with_nothing_but_websocket_on_loopback_stays_there() {
    let net = network(10).await;
    let mainline = json!({ "bootstrap": net.bootstrap });
    let listen = ["/ip4/127.0.0.1/tcp/0/ws"];
    let one = node(1, json!({ "mainline": mainline, "listen": listen })).await;
    until("published", || status(&one).run.published == 8).await;
}

/// The same for the own DHT (ML13): only on loopback it asks a contact there.
#[tokio::test]
async fn with_nothing_but_websocket_on_loopback_the_own_dht_stays_there_too() {
    let one = node(1, json!({ "dht": { "mode": "server" } })).await;
    let start = [format!("/ip4/127.0.0.1/udp/{}", one.n.dht_port.unwrap())];
    let dht = json!({ "mode": "client", "bootstrap": start });
    let two = json!({ "dht": dht, "listen": ["/ip4/127.0.0.1/tcp/0/ws"] });
    let two = node(2, two).await;
    let end = Instant::now() + Duration::from_secs(20);
    while (node_dht_lookup(&one.n, &two.n.peer_id).await.unwrap()).is_none() {
        assert!(Instant::now() < end, "not published");
        sleep(50).await;
    }
}

/// The app stops and starts nodes in its own process: after `stop_node` all ports are free at once,
/// and later nothing of the stopped nodes is left (ML14).
#[tokio::test]
async fn the_same_node_starts_again_with_the_same_ports() {
    let net = network(10).await;
    let free = async || {
        let s = UdpSocket::bind((LOOP, 0)).await.unwrap();
        s.local_addr().unwrap().port()
    };
    let (port, own, ws) = (free().await, free().await, free_port());
    let tcp = format!("/ip4/127.0.0.1/tcp/{}", free_port());
    let (dir, _) = files(
        1,
        json!({
            "mainline": { "bootstrap": net.bootstrap, "port": port },
            "dht": { "mode": "server", "port": own },
            "listen": [tcp, format!("/ip4/127.0.0.1/tcp/{ws}/ws")],
            "nat": { "punch": false },
        }),
    );
    let mut left = Vec::new();
    for round in 0..4 {
        let held = Arc::new(());
        left.push(Arc::downgrade(&held));
        let n = start(&dir, held).await;
        let n = n.unwrap_or_else(|e| panic!("start {round}: {e}"));
        let ready = || node_mainline_status(&n).unwrap().run.state == DHT_READY;
        until("ready", ready).await;
        stop_node(&n).await;
    }
    let gone = || left.iter().all(|x| x.strong_count() == 0);
    until("nothing is left", gone).await;
}

#[tokio::test]
async fn nobody_there_and_the_node_runs_as_usual() {
    let silent = UdpSocket::bind((LOOP, 0)).await.unwrap();
    let port = silent.local_addr().unwrap().port();
    let bootstrap = [
        format!("127.0.0.1:{port}"),
        "does-not-exist.example.org:1".into(),
    ];
    let one = node(1, json!({ "mainline": { "bootstrap": bootstrap } })).await;
    until("alone", || status(&one).run.state == DHT_ALONE).await;
    let two = node(2, json!({})).await;
    let o = ConnectOptions {
        addrs: addrs(&[&one.at]),
        ..Default::default()
    };
    node_connect(&two.n, &one.n.peer_id, &o).await.unwrap();
    let v = call(&two, &one, "echo", vec![Value::Int(1)]).await;
    assert_eq!(v, Value::Int(1));
    let taken = json!({ "mainline": { "bootstrap": [], "port": port } });
    let e = try_node(3, taken).await.err().unwrap();
    assert!(e.contains("is not available"), "{e}");
}

#[test]
fn test_drivers_never_start_with_a_public_start_contact() {
    let dir = temp_dir();
    let path = dir.0.join("node.json");
    for (mainline, ok) in [
        (json!(true), false),
        (json!({}), false),
        (json!({"port": 1}), false),
        (
            json!({"bootstrap": ["127.0.0.1:1", MAINLINE_BOOTSTRAP[2]]}),
            false,
        ),
        (json!(false), true),
        (json!({"bootstrap": []}), true),
        (json!({"bootstrap": ["127.0.0.1:1"]}), true),
    ] {
        // without the seed: the node creates it when it starts
        let config = json!({"v": 1, "seed": "node.seed", "appKey": "test", "mainline": mainline});
        std::fs::write(&path, config.to_string()).unwrap();
        assert_eq!(mainline_test_only(&path).is_ok(), ok, "{mainline}");
    }
}
