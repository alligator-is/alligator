//! Other nodes by name: `peers` in node.json (SPEC 11.4, PLANUNG PF5) and `named_peer`. Same
//! as js/src/peers.test.ts.

use alligator::connmgr::{ConnectError, ConnectOptions};
use alligator::node::{HeldFrom, load_held};
use alligator::peers::named_peer;
use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_conns, renew_invites,
    run_node,
};
use alligator::ticket::{Ticket, ticket_text};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};
use std::path::PathBuf;
use std::time::{Duration, Instant};

static ROOT: [u8; 32] = [7; 32];
const DEAD: &str = "/ip4/127.0.0.1/tcp/1";

fn peer_of(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

/// A token for `echo` and `admin.config.get` at every node of the root.
fn token(holder: u8) -> TokenBundle {
    let hex: String = (peer_of(holder).0.iter())
        .map(|b| format!("{b:02x}"))
        .collect();
    let code =
        format!("holder(hex:{hex}); right(\"echo\"); right(\"ask\"); right(\"admin.config.get\");");
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let b = Biscuit::builder().code(code.as_str()).unwrap();
    TokenBundle {
        token: b.build(&key).unwrap().to_vec().unwrap(),
        seal: None,
        root_pq_key: None,
        mandates: Vec::new(),
    }
}

struct Node {
    n: RunningNode,
    dir: PathBuf,
}

impl Drop for Node {
    fn drop(&mut self) {
        close_node(&self.n);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A node with seed byte `own`; `json` adds keys to node.json, `bound_to`: its token is only
/// for this peer (`.from` in held/).
async fn start(name: &str, own: u8, json: J, bound_to: Option<u8>) -> Result<Node, String> {
    let dir = std::env::temp_dir().join(format!("alg-peers-{name}-{own}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("node.json");
    let t = token(own);
    save_held(&held_dir(&path), &t).unwrap();
    if let Some(s) = bound_to {
        let from = HeldFrom {
            peer: peer_of(s),
            at: 1,
            devices: vec![],
            lost: vec![],
            key: false,
            guest: false,
            settled: false,
            inviter: None,
            back: None,
        };
        save_held_from(&path, &token_ref(&t.token), &from).unwrap();
    }
    let seed = format!("{}\n", format!("{own:02x}").repeat(32));
    std::fs::write(dir.join("node.seed"), seed).unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let mut cfg = json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "roots": [root_id_text(&root)], "limits": {"datalogTimeMs": 1000}});
    for (k, v) in json.as_object().unwrap() {
        cfg[k] = v.clone();
    }
    std::fs::write(&path, cfg.to_string()).unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    // calls `echo` at the peer with this name
    let ask = ServiceMethod {
        name: "ask".into(),
        id: 9,
        describe: None,
        handler: handler(|c: Call| async move {
            let Value::Text(name) = &c.args[0] else {
                return Err(call_error(1000, None));
            };
            let peer = named_peer(&c.node, name)?;
            node_call(
                &c.node,
                &peer,
                "echo",
                vec![text("asked")],
                &Default::default(),
            )
            .await
        }),
    };
    let opts = RunOptions {
        methods: vec![echo, ask],
        ..Default::default()
    };
    match run_node(&path, opts).await {
        Ok(n) => Ok(Node { n, dir }),
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            Err(e.to_string())
        }
    }
}

async fn node(name: &str, own: u8, json: J) -> Node {
    start(name, own, json, None).await.unwrap()
}

fn ticket(peer: PeerId, addrs: &[&str]) -> String {
    let addrs = addrs.iter().map(|a| parse_multiaddr(a).unwrap()).collect();
    ticket_text(&Ticket {
        peer_id: peer,
        addrs,
        static_ek: None,
    })
    .unwrap()
}

fn ticket_of(n: &RunningNode) -> String {
    let port = n.addresses[0].rsplit(':').next().unwrap();
    ticket(n.peer_id.clone(), &[&format!("/ip4/127.0.0.1/tcp/{port}")])
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_leads_to_the_peer_with_the_addresses_of_its_ticket() {
    let b = node("name", 3, json!({})).await;
    let (images, later) = (ticket_of(&b.n), peer_id_text(&peer_of(9)));
    // "connect": false searches nothing: only hints lead there
    let json = json!({"connect": false, "peers": {"images": images, "later": later}});
    let a = node("name", 2, json).await;
    let o = ConnectOptions::default();
    let peer = named_peer(&a.n, "images").unwrap();
    assert_eq!(peer, b.n.peer_id);
    let r = node_call(&a.n, &peer, "echo", vec![text("hi")], &o).await;
    assert_eq!(r.unwrap(), text("hi"));
    // a peer ID without addresses is a name, nothing more
    let gone = named_peer(&a.n, "later").unwrap();
    assert_eq!(gone, peer_of(9));
    let e = node_connect(&a.n, &gone, &o).await.err();
    assert!(matches!(e, Some(ConnectError::NoAddress)), "{e:?}");
    for name in ["video", ""] {
        let e = named_peer(&a.n, name).unwrap_err();
        assert_eq!(e.code, CODE_UNREACHABLE);
        assert!(e.message.unwrap().contains(&format!("\"{name}\"")));
    }
    // shown by admin.config.get
    let cfg = node_call(&b.n, &a.n.peer_id, "admin.config.get", vec![], &o).await;
    let Ok(Value::Map(m)) = cfg else {
        panic!("{cfg:?}")
    };
    let shown = &m.iter().find(|(k, _)| *k == text("peers")).unwrap().1;
    let Value::Map(shown) = shown else {
        panic!("{shown:?}")
    };
    assert_eq!(shown.len(), 2);
    assert!(shown.contains(&(text("images"), text(&images))));
    assert!(shown.contains(&(text("later"), text(&later))));
}

/// A handler calls another service with the node of its call (PLANUNG SA1).
#[tokio::test(flavor = "multi_thread")]
async fn a_handler_calls_with_its_node() {
    let b = node("handler", 3, json!({})).await;
    let peers = json!({"images": ticket_of(&b.n)});
    let a = node("handler", 2, json!({"connect": false, "peers": peers})).await;
    let port = a.n.addresses[0].rsplit(':').next().unwrap();
    let o = ConnectOptions {
        addrs: vec![parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()],
        timeout: None,
    };
    let r = node_call(&b.n, &a.n.peer_id, "ask", vec![text("images")], &o).await;
    assert_eq!(r.unwrap(), text("asked"));
    let e = node_call(&b.n, &a.n.peer_id, "ask", vec![text("video")], &o).await;
    assert_eq!(e.unwrap_err().code, CODE_UNREACHABLE);
    // a service that runs without run_node
    let none = NodeRef::default();
    let e = named_peer(&none, "images").err().unwrap();
    assert_eq!(e.code, CODE_UNREACHABLE);
    let e = node_call(&none, &b.n.peer_id, "echo", vec![], &o).await;
    assert_eq!(e.unwrap_err().code, CODE_UNREACHABLE);
    assert!(node_conns(&none, &b.n.peer_id).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn given_addresses_come_first_the_stored_ones_after_them() {
    let b = node("hints", 3, json!({})).await;
    let peers = json!({"images": ticket_of(&b.n), "gone": ticket(peer_of(9), &[DEAD])});
    let a = node("hints", 2, json!({"connect": false, "peers": peers})).await;
    let dead = ConnectOptions {
        addrs: vec![parse_multiaddr(DEAD).unwrap()],
        timeout: None,
    };
    node_connect(&a.n, &b.n.peer_id, &dead).await.unwrap();
    let (gone, none) = (peer_of(9), ConnectOptions::default());
    assert!(node_connect(&a.n, &gone, &none).await.is_err());
    // both count for the waiting time: no new address, no new attempt
    for o in [&none, &dead] {
        let e = node_connect(&a.n, &gone, o).await.err();
        assert!(matches!(e, Some(ConnectError::Backoff(..))), "{e:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn two_names_for_one_peer_and_a_kept_peer() {
    let b = node("two", 3, json!({})).await;
    let peers = json!({"x": ticket(b.n.peer_id.clone(), &[DEAD]), "y": ticket_of(&b.n)});
    let connect = json!({"keep": [b.n.peer], "pkarr": false, "lookup": false});
    let a = node("two", 2, json!({"connect": connect, "peers": peers})).await;
    let end = Instant::now() + Duration::from_secs(8);
    while node_conns(&a.n, &b.n.peer_id).is_empty() {
        assert!(Instant::now() < end, "kept over an address from peers");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(named_peer(&a.n, "x"), named_peer(&a.n, "y"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_own_peer_id_is_an_error_at_the_start() {
    let peers = json!({"b": peer_id_text(&peer_of(3)), "me": peer_id_text(&peer_of(2))});
    let e = start("own", 2, json!({"peers": peers}), None).await.err();
    let e = e.expect("an error");
    assert!(e.starts_with("peers.me: the own peer ID"), "{e}");
}

/// A token bound with `.from` but without `.root` goes only to that peer and is not renewed
/// (11.4).
#[tokio::test(flavor = "multi_thread")]
async fn a_token_bound_to_a_peer_goes_only_there() {
    let b = node("bound", 3, json!({})).await;
    let limits = json!({"datalogTimeMs": 1000, "admissionS": 1});
    let c = node("bound", 4, json!({"limits": limits})).await;
    let peers = json!({"images": ticket_of(&b.n), "other": ticket_of(&c.n)});
    let a = start("bound", 2, json!({"peers": peers}), Some(3)).await;
    let a = a.unwrap();
    let call = async |name: &str| {
        let peer = named_peer(&a.n, name)?;
        node_call(&a.n, &peer, "echo", vec![text("hi")], &Default::default()).await
    };
    assert_eq!(call("images").await.unwrap(), text("hi"));
    // the other node gets no token at all and ends the connection after admissionS (8.7)
    assert!(call("other").await.is_err());
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs();
    let later = now + 365 * 86_400;
    assert_eq!(renew_invites(&a.n, later).await, 0);
    assert_eq!(load_held(&a.dir.join("held")).unwrap().len(), 1);
}
