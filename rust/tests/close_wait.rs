//! Ending a node: `limits.closeWaitS` (SPEC 6.6, 11.4, PLANUNG KP3).

use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_conns, run_node, stop_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::json;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

static ROOT: [u8; 32] = [7; 32];

fn token(holder: u8) -> TokenBundle {
    let peer = create_identity(&[holder; 32], Profile::Classic)
        .unwrap()
        .peer_id;
    let h: String = peer.0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let rights = r#"right("echo"); right("slow"); right("chain");"#;
    let b = Biscuit::builder()
        .code(format!("holder(hex:{h}); {rights}").as_str())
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
    n: Arc<RunningNode>,
    dir: PathBuf,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn echo() -> ServiceMethod {
    method(
        "echo",
        handler(|c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) }),
    )
}

fn method(name: &str, handler: Handler) -> ServiceMethod {
    ServiceMethod {
        name: name.into(),
        id: 8,
        describe: None,
        handler,
    }
}

async fn node(name: &str, own: u8, close_wait_s: u32, method: ServiceMethod) -> Node {
    let dir = std::env::temp_dir().join(format!("alg-close-{name}-{own}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    save_held(&held_dir(&dir.join("node.json")), &token(own)).unwrap();
    let seed = format!("{}\n", format!("{own:02x}").repeat(32));
    std::fs::write(dir.join("node.seed"), seed).unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let cfg = json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "roots": [root_id_text(&root)],
        "limits": {"datalogTimeMs": 1000, "closeWaitS": close_wait_s}});
    std::fs::write(dir.join("node.json"), cfg.to_string()).unwrap();
    let opts = RunOptions {
        methods: vec![method],
        ..Default::default()
    };
    let n = run_node(&dir.join("node.json"), opts).await.unwrap();
    Node {
        n: Arc::new(n),
        dir,
    }
}

fn at(n: &RunningNode) -> ConnectOptions {
    let port = n.addresses[0].rsplit(':').next().unwrap();
    ConnectOptions {
        addrs: vec![parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()],
        ..Default::default()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_waits_for_a_running_call_that_dials_another_node() {
    let c = node("wait", 4, 2, echo()).await;
    let b = node("wait", 3, 2, echo()).await;
    let started = Arc::new(Notify::new());
    let own: Arc<OnceLock<Arc<RunningNode>>> = Arc::default();
    let (s, o, cn) = (started.clone(), own.clone(), c.n.clone());
    let chain = handler(move |_: Call| {
        let (s, o, cn) = (s.clone(), o.clone(), cn.clone());
        async move {
            s.notify_one();
            tokio::time::sleep(Duration::from_secs(3)).await; // longer than the default of 2 s
            // the node already ends, and it has no connection to c yet
            let args = vec![Value::Text("done".into())];
            node_call(o.get().unwrap(), &cn.peer_id, "echo", args, &at(&cn))
                .await
                .map_err(|e| call_error(500, Some(&e.to_string())))
        }
    });
    let a = node("wait", 2, 20, method("chain", chain)).await;
    own.set(a.n.clone()).ok().unwrap();
    let (an, bn) = (a.n.clone(), b.n.clone());
    let got =
        tokio::spawn(async move { node_call(&bn, &an.peer_id, "chain", vec![], &at(&an)).await });
    started.notified().await;
    let start = Instant::now();
    close_node(&a.n); // as the app does: returns at once, stop_node waits
    assert!(start.elapsed() < Duration::from_millis(500));
    stop_node(&a.n).await;
    let took = start.elapsed();
    assert_eq!(got.await.unwrap().unwrap(), Value::Text("done".into()));
    assert!(
        took > Duration::from_millis(2500) && took < Duration::from_secs(8),
        "closed after {took:?}, not when the call was done"
    );
    let o = ConnectOptions {
        timeout: Some(Duration::from_secs(1)),
        ..at(&a.n)
    };
    assert!(node_connect(&b.n, &a.n.peer_id, &o).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_longer_than_close_wait_is_cut_off() {
    let started = Arc::new(Notify::new());
    let s = started.clone();
    let slow = handler(move |_: Call| {
        let s = s.clone();
        async move {
            s.notify_one();
            std::future::pending::<()>().await;
            Ok(Value::Null)
        }
    });
    let a = node("cut", 2, 1, method("slow", slow)).await;
    let b = node("cut", 3, 2, echo()).await;
    let (an, bn) = (a.n.clone(), b.n.clone());
    let got =
        tokio::spawn(async move { node_call(&bn, &an.peer_id, "slow", vec![], &at(&an)).await });
    started.notified().await;
    let start = Instant::now();
    stop_node(&a.n).await;
    let took = start.elapsed();
    assert!(
        took > Duration::from_millis(900) && took < Duration::from_secs(6),
        "closed after {took:?} instead of about 1 s"
    );
    let e = got.await.unwrap().unwrap_err();
    assert_eq!(e.code, 502, "{e:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_is_quick_without_calls_of_the_application() {
    let a = node("quick", 2, 3600, echo()).await;
    let b = node("quick", 3, 2, echo()).await;
    let c = node_connect(&b.n, &a.n.peer_id, &at(&a.n)).await.unwrap();
    let _h = open_hold(&c); // a call of the node itself
    let end = Instant::now() + Duration::from_secs(5);
    while !(node_conns(&a.n, &b.n.peer_id).iter()).any(|c| quiet_calls(c) > 0) {
        assert!(Instant::now() < end, "held");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let start = Instant::now();
    stop_node(&a.n).await;
    assert!(start.elapsed() < Duration::from_secs(4));
}
