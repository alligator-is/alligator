//! Own tokens of a running node: read again from `held/`, reported before they end (PLANUNG SA2),
//! and named as the reason when a peer refuses the node (SA3). Same as js/src/held-watch.test.ts.

use alligator::connmgr::ConnectOptions;
use alligator::issue::{Grant, create_root, issue_token};
use alligator::run::{RunOptions, RunningNode, close_node, node_call, node_conns, run_node};
use alligator::*;
use serde_json::json;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ROOT: [u8; 32] = [7; 32];
const DAY: i64 = 86_400;

fn now_s() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

/// A token of the root for the node with this seed byte that ends then.
fn token(own: u8, rights: &[&str], until: i64) -> TokenBundle {
    let root = create_root(&ROOT, Profile::Classic).unwrap();
    let peer = create_identity(&[own; 32], Profile::Classic)
        .unwrap()
        .peer_id;
    let g = Grant {
        holder: peer.0,
        rights: rights.iter().map(|r| r.to_string()).collect(),
        expires: Some(until),
        ..Default::default()
    };
    let t = issue_token(&root, &g).unwrap();
    TokenBundle {
        token: t.token,
        seal: t.seal,
        root_pq_key: t.root_pq_key,
        mandates: Vec::new(),
    }
}

struct Node {
    n: RunningNode,
    dir: PathBuf,
    at: ConnectOptions,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn node(name: &str, own: u8, opts: RunOptions, tokens: &[TokenBundle]) -> Node {
    let dir = std::env::temp_dir().join(format!("alg-held-{name}-{own}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("node.json");
    for t in tokens {
        save_held(&held_dir(&path), t).unwrap();
    }
    let seed = format!("{}\n", format!("{own:02x}").repeat(32));
    std::fs::write(dir.join("node.seed"), seed).unwrap();
    let root = create_root(&ROOT, Profile::Classic).unwrap();
    let cfg = json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "connect": false,
        "roots": [root_id_text(&root.root_id)],
        "limits": {"datalogTimeMs": 1000, "admissionS": 1}});
    std::fs::write(&path, cfg.to_string()).unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let opts = RunOptions {
        methods: vec![echo],
        key_tick: Some(Duration::from_millis(20)),
        ..opts
    };
    let n = run_node(&path, opts).await.unwrap();
    let port = n.addresses[0].rsplit(':').next().unwrap();
    let at = ConnectOptions {
        addrs: vec![parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()],
        timeout: None,
    };
    Node { n, dir, at }
}

fn put(x: &Node, t: &TokenBundle) {
    save_held(&held_dir(&x.dir.join("node.json")), t).unwrap();
}

/// The own tokens of `b`, asked by `a`.
async fn refs(a: &Node, b: &Node) -> Vec<Value> {
    let r = node_call(&a.n, &b.n.peer_id, "admin.tokens.ls", vec![], &b.at).await;
    let Ok(Value::Array(v)) = r else {
        panic!("{r:?}")
    };
    v
}

async fn echo(a: &Node, b: &Node) -> Result<Value, CallError> {
    node_call(&a.n, &b.n.peer_id, "echo", vec![Value::Int(1)], &b.at).await
}

async fn pause(end: Instant, what: &str) {
    assert!(Instant::now() < end, "{what}");
    tokio::time::sleep(Duration::from_millis(10)).await;
}

fn soon() -> Instant {
    Instant::now() + Duration::from_secs(5)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_token_put_into_held_counts_at_once() {
    let end = now_s() + 30 * DAY;
    // the token of another instance of the service is in the same folder: b does not take it (SA5)
    let other = token(9, &["x"], end);
    let b = node("put", 3, RunOptions::default(), &[other]).await;
    let first = token(2, &["admin.tokens.ls"], end);
    let a = node("put", 2, RunOptions::default(), &[first]).await;
    assert!(refs(&a, &b).await.is_empty());
    let conns = node_conns(&a.n, &b.n.peer_id).len();
    assert_eq!(echo(&a, &b).await.unwrap_err().code, CODE_FORBIDDEN);
    put(&a, &token(2, &["echo"], end));
    let late = soon();
    while echo(&a, &b).await.is_err() {
        pause(late, "the second token counts").await;
    }
    assert_eq!((conns, node_conns(&a.n, &b.n.peer_id).len()), (1, 1));
    // gone from the folder: not shown any more
    let own = token(3, &["x"], end);
    put(&b, &own);
    while refs(&a, &b).await.is_empty() {
        pause(late, "b reads its own").await;
    }
    let want = Value::Bytes(token_ref(&own.token));
    assert_eq!(refs(&a, &b).await, vec![want]);
    let name: String = (token_ref(&own.token).iter())
        .map(|x| format!("{x:02x}"))
        .collect();
    std::fs::remove_file(held_dir(&b.dir.join("node.json")).join(name)).unwrap();
    while !refs(&a, &b).await.is_empty() {
        pause(late, "b forgets it").await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_token_that_ends_is_reported() {
    let start = now_s();
    let now = Arc::new(Mutex::new(start as u64 * 1000));
    let told: Arc<Mutex<Vec<TokenEnd>>> = Arc::default();
    let (clock, tell) = (now.clone(), told.clone());
    let opts = RunOptions {
        now: Some(Arc::new(move || *clock.lock().unwrap())),
        on_token_ends: Some(Arc::new(move |t: &TokenEnd| {
            tell.lock().unwrap().push(t.clone())
        })),
        ..Default::default()
    };
    let until = start + 20 * DAY;
    let short = token(2, &["echo"], until);
    let a = node(
        "ends",
        2,
        opts,
        &[token(2, &["echo"], start + 80 * DAY), short.clone()],
    )
    .await;
    let may_ask = token(3, &["admin.status"], start + 80 * DAY);
    let b = node("ends", 3, RunOptions::default(), &[may_ask]).await;
    let status = || async {
        let r = node_call(&b.n, &a.n.peer_id, "admin.status", vec![], &a.at).await;
        let Ok(Value::Map(m)) = r else {
            panic!("{r:?}")
        };
        let key = Value::Text("tokens-end".into());
        m.into_iter().find(|(k, _)| *k == key).unwrap().1
    };
    assert_eq!(status().await, Value::Array(vec![]));
    let ahead = TOKEN_ENDS_SOON.as_secs();
    *now.lock().unwrap() += (20 * DAY as u64 - ahead) * 1000;
    let late = soon();
    while told.lock().unwrap().is_empty() {
        pause(late, "reported").await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let want = TokenEnd {
        token_ref: token_ref(&short.token),
        until: until as u64,
        peer: None,
    };
    assert_eq!(*told.lock().unwrap(), std::slice::from_ref(&want));
    let line = TokenEnd {
        token_ref: vec![],
        until: 1_800_000_000,
        peer: Some(b.n.peer_id.clone()),
    };
    let text = format!(
        "a token of this node for {} is valid until 2027-01-15T08:00:00Z",
        b.n.peer
    );
    assert_eq!(line.to_string(), text);
    let shown = Value::Map(vec![
        (Value::Text("ref".into()), Value::Bytes(want.token_ref)),
        (Value::Text("until".into()), Value::Int(until.into())),
    ]);
    assert_eq!(status().await, Value::Array(vec![shown]));
    *now.lock().unwrap() += ahead * 1000;
    while told.lock().unwrap().len() < 2 {
        pause(late, "ended").await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_token_is_the_reason() {
    let b = node("why", 3, RunOptions::default(), &[]).await;
    let old = token(4, &["echo"], now_s() - DAY);
    for (own, tokens, code, why) in [
        (
            2,
            vec![],
            CODE_CONNECTION_LOST,
            "this node has no token for this peer",
        ),
        (
            4,
            vec![old],
            CODE_CONNECTION_LOST,
            "the token of this node for this peer has ended",
        ),
    ] {
        let a = node("why", own, RunOptions::default(), &tokens).await;
        assert_eq!(echo(&a, &b).await, Err(call_error(code, Some(why))));
    }
}
