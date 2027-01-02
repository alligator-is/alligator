//! A token that comes while a connection to its peer is being made, or while there is another one than the
//! one it came over (PLANUNG CI45). Same cases as go/late_token_test.go and js/src/late-token.test.ts.

use alligator::run::{
    RunOptions, RunningNode, accept_invite, close_node, node_conns, node_dial, run_node,
};
use alligator::*;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};

fn t(s: &str) -> Value {
    Value::Text(s.into())
}

/// A node folder with `invite`; the group visitors may call echo.
fn node_dir(name: &str, b: u8) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("alligator-late-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let seed = format!("{b:02x}").repeat(32) + "\n";
    std::fs::write(dir.join("node.seed"), seed).unwrap();
    let rights = "group_right(\"visitors\", \"echo\");\n";
    std::fs::write(dir.join("access.datalog"), rights).unwrap();
    let json = r#"{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "access": "access.datalog",
        "limits": {"datalogTimeMs": 1000}, "invite": {"groups": ["visitors"]}}"#;
    std::fs::write(dir.join("node.json"), json).unwrap();
    dir
}

async fn start(dir: &Path, opts: RunOptions) -> Arc<RunningNode> {
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
        describe: None,
    };
    let opts = RunOptions {
        methods: vec![echo],
        ..opts
    };
    Arc::new(run_node(&dir.join("node.json"), opts).await.unwrap())
}

fn at(port: u16) -> Vec<u8> {
    parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()
}

fn port_of(n: &RunningNode) -> u16 {
    n.addresses[0].rsplit(':').next().unwrap().parse().unwrap()
}

fn invite(dir: &Path, a: &RunningNode, c: InviteCreate) -> String {
    let cfg = InviteConfig {
        groups: vec!["visitors".into()],
        confirm: false,
    };
    let host = InviteHost {
        dir,
        config: Some(&cfg),
        peer_id: &a.peer_id.0,
        app_key: "test",
    };
    let c = InviteCreate {
        groups: vec!["visitors".into()],
        ..c
    };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    create_invite(&host, &[at(port_of(a))], &c, now.unwrap().as_secs(), None)
        .unwrap()
        .1
}

/// Calls echo and fails if the answer takes as long as an admission that nothing ends early (8.10).
async fn soon(what: &str, c: &RpcConn) {
    let call = invoke_name(c, "echo", vec![t("hi")]);
    let got = tokio::time::timeout(Duration::from_secs(8), call).await;
    assert_eq!(got.expect(what), Ok(t("hi")), "{what}");
}

fn open(n: &RunningNode, peer: &PeerId) -> Vec<RpcConn> {
    let mut all = node_conns(n, peer);
    all.retain(|c| !rpc_closed(c));
    all
}

/// B dials A, and meanwhile an invitation of A gives it a token over another connection, which then
/// ends. The HELLO of the new one does not name the token, and A has forgotten it with the last
/// connection.
#[tokio::test]
async fn token_while_dialing() {
    let (a_dir, b_dir) = (node_dir("da", 1), node_dir("db", 2));
    let a = start(&a_dir, RunOptions::default()).await;
    let b = start(&b_dir, RunOptions::default()).await;
    // passes one connection on, but only once it may
    let way = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let to = at(way.local_addr().unwrap().port());
    let (came, here) = tokio::sync::oneshot::channel();
    let (go_on, may) = tokio::sync::oneshot::channel::<()>();
    let port = port_of(&a);
    tokio::spawn(async move {
        let (mut c, _) = way.accept().await.unwrap();
        came.send(()).unwrap();
        may.await.unwrap();
        let mut up = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let _ = tokio::io::copy_bidirectional(&mut c, &mut up).await;
    });
    let (b2, peer) = (b.clone(), a.peer_id.clone());
    let dialed = tokio::spawn(async move { node_dial(&b2, &peer, &[to]).await });
    here.await.unwrap(); // its HELLO is made
    let text = invite(&a_dir, &a, InviteCreate::default());
    let acc = accept_invite(&b, &text, None).await.unwrap();
    close_rpc(&acc.conn);
    for left in (0..500).rev() {
        if open(&a, &b.peer_id).is_empty() {
            break;
        }
        assert!(left > 0, "A still has the first connection");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    go_on.send(()).unwrap();
    let conn = dialed.await.unwrap().unwrap();
    soon("over the new connection", &conn).await;
    close_node(&a);
    close_node(&b);
}

/// Accepting an invitation counts on every open connection between the two, in both directions, not
/// only on the one it went over: here B dials A once more while A still confirms.
#[tokio::test]
async fn invite_counts_on_other_connections() {
    let (a_dir, b_dir) = (node_dir("oa", 1), node_dir("ob", 2));
    type Both = (Arc<RunningNode>, PeerId, Vec<u8>);
    let both: Arc<OnceLock<Both>> = Arc::default();
    let other: Arc<Mutex<Option<RpcConn>>> = Arc::default();
    let (both2, other2) = (both.clone(), other.clone());
    let opts = RunOptions {
        on_invite: Some(Arc::new(move |_| {
            let (both, other) = (both2.clone(), other2.clone());
            Box::pin(async move {
                let (b, a, to) = both.get().unwrap();
                let c = node_dial(b, a, std::slice::from_ref(to)).await.unwrap();
                *other.lock().unwrap() = Some(c);
                true
            })
        })),
        ..RunOptions::default()
    };
    let a = start(&a_dir, opts).await;
    let b = start(&b_dir, RunOptions::default()).await;
    let _ = both.set((b.clone(), a.peer_id.clone(), at(port_of(&a))));
    let c = InviteCreate {
        confirm: Some(true),
        mutual: true,
        ..InviteCreate::default()
    };
    let text = invite(&a_dir, &a, c);
    let acc = accept_invite(&b, &text, Some(vec!["visitors".into()]))
        .await
        .unwrap();
    let other = other.lock().unwrap().clone().unwrap();
    assert!(!Arc::ptr_eq(&other, &acc.conn), "no second connection");
    soon("B at A", &other).await;
    let back = open(&a, &b.peer_id);
    let back: Vec<_> = back.into_iter().filter(|c| !going_away(c)).collect();
    assert!(!back.is_empty(), "no connection at A");
    for c in &back {
        soon("A at B", c).await;
    }
    close_node(&a);
    close_node(&b);
}
