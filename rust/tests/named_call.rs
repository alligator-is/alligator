//! Calls by the name of a service with several instances (SPEC 11.4, 12.1, PLANUNG SA5). Same as
//! js/src/named-call.test.ts.

use alligator::connmgr::ConnectOptions;
use alligator::run::{RunOptions, RunningNode, close_node, node_connect, node_conns, run_node};
use alligator::ticket::{Ticket, ticket_text};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

static ROOT: [u8; 32] = [7; 32];

fn peer_of(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

/// A token for `who` at every node of the root.
fn token(holder: u8) -> TokenBundle {
    let hex: String = (peer_of(holder).0.iter())
        .map(|b| format!("{b:02x}"))
        .collect();
    let code = format!("holder(hex:{hex}); right(\"who\");");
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

/// A node that answers `who` with its peer ID; with `may` it has a token for that.
async fn start(name: &str, own: u8, json: J, may: bool) -> Node {
    let dir = std::env::temp_dir().join(format!("alg-named-{name}-{own}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("node.json");
    if may {
        save_held(&held_dir(&path), &token(own)).unwrap();
    }
    let seed = format!("{}\n", format!("{own:02x}").repeat(32));
    std::fs::write(dir.join("node.seed"), seed).unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let mut cfg = json!({"v": 1, "seed": "node.seed", "appKey": "instances", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "connect": {"pkarr": false, "lookup": false}, "roots": [root_id_text(&root)],
        "limits": {"datalogTimeMs": 1000, "admissionS": 1}});
    for (k, v) in json.as_object().unwrap() {
        cfg[k] = v.clone();
    }
    std::fs::write(&path, cfg.to_string()).unwrap();
    let own = Value::Text(peer_id_text(&peer_of(own)));
    let text = |s: &str| Value::Text(s.into());
    let who = ServiceMethod {
        name: "who".into(),
        id: 9,
        describe: Some(Value::Map(vec![
            (text("desc"), text("names the instance")),
            (text("idempotent"), Value::Bool(true)),
        ])),
        handler: handler(move |_: Call| {
            let own = own.clone();
            async move { Ok(own) }
        }),
    };
    let opts = RunOptions {
        methods: vec![who],
        ..Default::default()
    };
    let n = run_node(&path, opts).await.unwrap();
    Node { n, dir }
}

fn addrs_of(n: &Node) -> Vec<Vec<u8>> {
    let port = n.n.addresses[0].rsplit(':').next().unwrap();
    vec![parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap()]
}

fn ticket(peer_id: PeerId, addrs: Vec<Vec<u8>>) -> String {
    ticket_text(&Ticket {
        peer_id,
        addrs,
        static_ek: None,
    })
    .unwrap()
}

fn ticket_of(n: &Node) -> String {
    ticket(n.n.peer_id.clone(), addrs_of(n))
}

async fn who(n: &Node, name: &str, o: &BalanceOptions) -> Result<String, CallError> {
    match named_call(&n.n, name, "who", vec![], o).await? {
        Value::Text(s) => Ok(s),
        v => panic!("{v:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn calls_by_name_are_spread_over_the_instances() {
    let a = start("spread", 1, json!({}), true).await;
    let b = start("spread", 2, json!({}), true).await;
    // nobody answers there: the connection does not fail, it never comes about
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let at = format!("/ip4/127.0.0.1/tcp/{}", l.local_addr().unwrap().port());
    let silent = ticket(peer_of(9), vec![parse_multiaddr(&at).unwrap()]);
    let peers =
        json!({"peers": {"who": [ticket_of(&a), silent, ticket_of(&b)], "one": [ticket_of(&b)]}});
    let c = start("spread", 3, peers, true).await;
    let all = vec![a.n.peer_id.clone(), peer_of(9), b.n.peer_id.clone()];
    assert_eq!(named_peers(&c.n, "who").unwrap(), all);
    assert_eq!(named_peer(&c.n, "who").unwrap(), a.n.peer_id);
    let (t0, mut seen) = (Instant::now(), BTreeSet::new());
    let turns = BalanceOptions {
        mode: Some("roundRobin".into()),
        ..Default::default()
    };
    for _ in 0..6 {
        seen.insert(who(&c, "who", &turns).await.unwrap());
    }
    assert_eq!(seen, BTreeSet::from([a.n.peer.clone(), b.n.peer.clone()]));
    let took = t0.elapsed();
    assert!(
        took < Duration::from_secs(8),
        "the silent instance held the calls up: {took:?}"
    );

    // one name, one instance: like node_call, with the peer in on_choose
    let chosen = Arc::new(Mutex::new(vec![]));
    let list = chosen.clone();
    let tell = BalanceOptions {
        on_choose: Some(Arc::new(move |p| list.lock().unwrap().push(p.clone()))),
        ..Default::default()
    };
    assert_eq!(who(&c, "one", &tell).await.unwrap(), b.n.peer);
    assert_eq!(*chosen.lock().unwrap(), vec![b.n.peer_id.clone()]);
    // needs counts there too: no token of b proves the group
    let zone = Requirement {
        groups: Some(vec![vec!["zone:ch".into()]]),
        ..Default::default()
    };
    let needs = BalanceOptions {
        needs: Some(Needs {
            must: Some(zone),
            ..Default::default()
        }),
        ..Default::default()
    };
    let e = who(&c, "one", &needs).await.unwrap_err();
    assert_eq!(e.code, 503);
    assert!(e.message.unwrap().contains("zone:ch"));
    let usual = BalanceOptions::default();
    let e = who(&c, "nobody", &usual).await.unwrap_err();
    assert!(e.message.unwrap().contains("nobody"));

    // an instance goes away: the calls go to the other one
    close_node(&a.n);
    for _ in 0..4 {
        assert_eq!(who(&c, "who", &usual).await.unwrap(), b.n.peer);
    }
    // the balancer is the same for every call, and its connections are those of the node
    let own = named_balancer(&c.n, "who").unwrap();
    assert!(Arc::ptr_eq(&own, &named_balancer(&c.n, "who").unwrap()));
    close_balancer(&own).await;
    assert_eq!(node_conns(&c.n, &b.n.peer_id).len(), 1);
    assert_eq!(who(&c, "who", &usual).await.unwrap(), b.n.peer);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_token_the_error_says_so() {
    let a = start("token", 1, json!({}), true).await;
    let b = start("token", 2, json!({}), true).await;
    let peers = json!({"peers": {"who": [ticket_of(&a), ticket_of(&b)]}});
    let c = start("token", 3, peers, false).await;
    let e = who(&c, "who", &Default::default()).await.unwrap_err();
    let why = e.message.unwrap_or_default();
    assert!(
        why.contains("has no token for this peer"),
        "{} {why}",
        e.code
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn several_calls_share_a_setup_and_closing_ends_it() {
    let a = start("share", 1, json!({}), true).await;
    let c = start("share", 3, json!({}), true).await;
    let dials = Arc::new(AtomicUsize::new(0));
    let (count, node, addrs) = (dials.clone(), NodeRef::clone(&c.n), addrs_of(&a));
    let dial = move |p: PeerId| {
        count.fetch_add(1, Ordering::SeqCst);
        let o = ConnectOptions {
            addrs: addrs.clone(),
            ..Default::default()
        };
        let node = node.clone();
        async move { node_connect(&node, &p, &o).await }
    };
    let b = create_balancer(BalancerOptions {
        providers: vec![a.n.peer_id.clone()],
        dial: Some(dial_fn(dial)),
        only: true,
        ..Default::default()
    });
    let usual = BalanceOptions::default();
    let call = || balanced_call(&b, "who", vec![], &usual);
    for r in <[_; 3]>::from(tokio::join!(call(), call(), call())) {
        assert_eq!(r.unwrap(), Value::Text(a.n.peer.clone()));
    }
    assert_eq!(dials.load(Ordering::SeqCst), 1);
    close_balancer(&b).await;
    assert_eq!(node_conns(&c.n, &a.n.peer_id).len(), 0);
}
