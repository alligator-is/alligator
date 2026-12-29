//! Kept peers and holding without bytes (step 4f.5, PLANUNG VM9, VM10, VM18).

use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_conns, run_node, stop_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use serde_json::{Value as J, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

static ROOT: [u8; 32] = [7; 32];
const RIGHTS: [&str; 4] = ["echo", "admin.status", "admin.peers", "node.relay.reserve"];

fn peer_of(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn token(holder: u8) -> TokenBundle {
    let h: String = peer_of(holder)
        .0
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let code: String = RIGHTS.iter().map(|r| format!("right(\"{r}\"); ")).collect();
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

/// A node with seed byte `own`; `json` overrides keys of the default node.json, `limits`
/// are added to the default ones.
async fn node(name: &str, own: u8, json: J, opts: RunOptions) -> Node {
    let dir = std::env::temp_dir().join(format!("alg-keep-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    save_held(&held_dir(&dir.join("node.json")), &token(own)).unwrap();
    std::fs::write(
        dir.join("node.seed"),
        format!("{}\n", format!("{own:02x}").repeat(32)),
    )
    .unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let mut cfg = json!({"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic",
        "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false,
        "roots": [root_id_text(&root)], "limits": {"datalogTimeMs": 1000}});
    for (k, v) in json.as_object().unwrap() {
        if k == "limits" {
            for (l, x) in v.as_object().unwrap() {
                cfg["limits"][l] = x.clone();
            }
        } else {
            cfg[k] = v.clone();
        }
    }
    std::fs::write(dir.join("node.json"), cfg.to_string()).unwrap();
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
            ..opts
        },
    )
    .await
    .unwrap();
    Node { n, dir }
}

fn port(n: &RunningNode) -> u16 {
    n.addresses[0].rsplit(':').next().unwrap().parse().unwrap()
}

fn addr_of(n: &RunningNode) -> Vec<u8> {
    parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{}", port(n))).unwrap()
}

fn ticket(n: &RunningNode) -> String {
    ticket_text(&Ticket {
        peer_id: n.peer_id.clone(),
        addrs: vec![addr_of(n)],
        static_ek: None,
    })
    .unwrap()
}

fn ping_after(ms: u64) -> RunOptions {
    RunOptions {
        ping_after: Some(Duration::from_millis(ms)),
        ..Default::default()
    }
}

/// The open connection of `n` to `peer` that does not go away.
fn live(n: &RunningNode, peer: &PeerId) -> Option<RpcConn> {
    node_conns(n, peer)
        .into_iter()
        .find(|c| !rpc_closed(c) && !going_away(c))
}

fn held(c: Option<RpcConn>) -> bool {
    c.is_some_and(|c| quiet_calls(&c) > 0)
}

async fn until(what: &str, ms: u64, cond: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_millis(ms);
    while !cond() {
        assert!(Instant::now() < end, "{what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn get<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    let Value::Map(m) = v else { return None };
    m.iter()
        .find(|(x, _)| matches!(x, Value::Text(t) if t == k))
        .map(|(_, x)| x)
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

/// A reservation at a relay sends nothing while idle, also no `$ping` (12.3).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reservation_sends_nothing_while_idle() {
    let r = node(
        "res-r",
        2,
        json!({"relay": {"serve": true}}),
        ping_after(100),
    )
    .await;
    let relay = format!("/ip4/127.0.0.1/tcp/{}/alg-relay/{}", port(&r.n), r.n.peer);
    let b = node(
        "res-b",
        3,
        json!({"relay": {"use": [relay]}}),
        ping_after(100),
    )
    .await;
    let reserved = || live(&r.n, &b.n.peer_id).is_some_and(|c| open_calls(&c) == 1);
    until("B holds its reservation", 8000, reserved).await;
    let cr = live(&r.n, &b.n.peer_id).unwrap();
    let cb = live(&b.n, &r.n.peer_id).unwrap();
    // the first messages after the handshake, and the confirmation
    tokio::time::sleep(Duration::from_millis(300)).await;
    let sent = (sent_stats(&cr).0, sent_stats(&cb).0);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(reserved() && !rpc_closed(&cb), "still reserved");
    assert_eq!(
        (sent_stats(&cr).0, sent_stats(&cb).0),
        sent,
        "no message on either side"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn held_connection_outlives_idle_timeout_without_bytes() {
    // A closes idle connections after 1 s; both send $ping after 100 ms of silence with open
    // calls
    let a = node(
        "idle-a",
        2,
        json!({"limits": {"idleTimeoutS": 1}}),
        ping_after(100),
    )
    .await;
    let b = node(
        "idle-b",
        3,
        json!({"connect": {"keep": [ticket(&a.n)]}}),
        ping_after(100),
    )
    .await;
    until("B dials A by itself and holds the connection", 8000, || {
        held(live(&a.n, &b.n.peer_id))
    })
    .await;
    let ca = live(&a.n, &b.n.peer_id).unwrap();
    let cb = live(&b.n, &a.n.peer_id).unwrap();
    // the first messages after the handshake ($manifest, $revocations)
    tokio::time::sleep(Duration::from_millis(300)).await;
    let sent = (sent_stats(&ca).0, sent_stats(&cb).0);
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert!(
        !rpc_closed(&ca) && !rpc_closed(&cb),
        "still open after 2.5 s"
    );
    assert!(Arc::ptr_eq(&live(&a.n, &b.n.peer_id).unwrap(), &ca));
    assert_eq!(
        (sent_stats(&ca).0, sent_stats(&cb).0),
        sent,
        "no message on either side, also no $ping"
    );
    // admin.status and admin.peers of B show the kept peer (VM18)
    let o = ConnectOptions::default();
    let st = node_call(&a.n, &b.n.peer_id, "admin.status", vec![], &o)
        .await
        .unwrap();
    let Some(Value::Array(keep)) = get(&st, "keep") else {
        panic!("keep missing: {st:?}");
    };
    assert_eq!(keep.len(), 1);
    assert_eq!(get(&keep[0], "peer"), Some(&text(&a.n.peer)));
    assert_eq!(get(&keep[0], "state"), Some(&text(PEER_DIRECT)));
    let c = node_connect(&a.n, &b.n.peer_id, &o).await.unwrap();
    let s = open_stream_name(&c, "admin.peers", vec![Value::Bool(false)])
        .await
        .unwrap();
    let mut keeps = Vec::new();
    while let Some(x) = stream_recv(&s).await.unwrap() {
        keeps.push(get(&x, "keep").cloned());
    }
    assert_eq!(
        keeps,
        vec![Some(Value::Bool(true))],
        "the connection to A is kept"
    );
    // A has no keep: no "keep" in its admin.status
    let st = node_call(&b.n, &a.n.peer_id, "admin.status", vec![], &o)
        .await
        .unwrap();
    assert!(get(&st, "keep").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kept_connection_is_back_after_the_other_side_restarts() {
    let first = node("back-1", 2, json!({}), RunOptions::default()).await;
    let at = port(&first.n);
    let b = node(
        "back-b",
        3,
        json!({"connect": {"keep": [ticket(&first.n)]}}),
        RunOptions {
            random: Some(Arc::new(|| 0.5)),
            ..Default::default()
        },
    )
    .await;
    until("kept", 8000, || held(live(&first.n, &b.n.peer_id))).await;
    let peer = first.n.peer_id.clone();
    stop_node(&first.n).await;
    drop(first);
    until("lost", 8000, || live(&b.n, &peer).is_none()).await;
    // meanwhile B tries and waits (1 s, 2 s …)
    tokio::time::sleep(Duration::from_millis(500)).await;
    let again = node(
        "back-2",
        2,
        json!({"listen": [format!("/ip4/127.0.0.1/tcp/{at}")]}),
        RunOptions::default(),
    )
    .await;
    until("back without anyone asking", 10_000, || {
        held(live(&again.n, &b.n.peer_id))
    })
    .await;
    let r = node_call(
        &again.n,
        &b.n.peer_id,
        "echo",
        vec![text("back")],
        &ConnectOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(r, text("back"));
}

/// A kept peer that takes every connection for a duplicate is dialed once a second, not
/// without pause (4f.8).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kept_peer_that_refuses_as_duplicate_is_dialed_with_a_pause() {
    let a = node("dup-a", 2, json!({}), RunOptions::default()).await;
    let b = node(
        "dup-b",
        3,
        json!({"connect": {"keep": [ticket(&a.n)]}}),
        RunOptions {
            random: Some(Arc::new(|| 0.5)),
            ..Default::default()
        },
    )
    .await;
    // two seconds between the first and the third; on a busy computer it may take longer, never less
    let mut refused = vec![];
    let end = Instant::now() + Duration::from_secs(20);
    while refused.len() < 3 {
        assert!(
            Instant::now() < end,
            "{} connections in 20 s",
            refused.len()
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
        let c = live(&a.n, &b.n.peer_id);
        if held(c.clone()) {
            goaway_rpc(&c.unwrap(), GOAWAY_DUPLICATE, DEFAULT_DRAIN_GRACE, None);
            refused.push(Instant::now());
        }
    }
    let took = refused[2] - refused[0];
    assert!(
        took >= Duration::from_millis(1500),
        "three connections in {took:?}"
    );
    until("back", 8000, || held(live(&a.n, &b.n.peer_id))).await;
}

/// A call finds a kept peer by the addresses of its ticket, right after the start and while the
/// loop of the kept peers waits (NA1).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_uses_the_ticket_in_keep() {
    let a = node("call-a", 2, json!({}), RunOptions::default()).await;
    let connect = json!({"keep": [ticket(&a.n)], "pkarr": false, "lookup": false});
    let opts = RunOptions {
        random: Some(Arc::new(|| 0.5)),
        ..Default::default()
    };
    let b = node("call-b", 3, json!({"connect": connect}), opts).await;
    let o = ConnectOptions::default();
    let call = async |x: &str| node_call(&b.n, &a.n.peer_id, "echo", vec![text(x)], &o).await;
    assert_eq!(call("start").await.unwrap(), text("start"));
    until("held", 8000, || held(live(&a.n, &b.n.peer_id))).await;
    // lost without $goaway: the loop dials again only after 1 s, a call does not wait for it
    close_rpc(&live(&b.n, &a.n.peer_id).unwrap());
    assert_eq!(call("lost").await.unwrap(), text("lost"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hold_limits_and_goaway() {
    let a = node(
        "lim-a",
        2,
        json!({"limits": {"holds": 1}}),
        RunOptions::default(),
    )
    .await;
    let b = node("lim-b", 3, json!({}), RunOptions::default()).await;
    let c = node("lim-c", 4, json!({}), RunOptions::default()).await;
    let to = |n: &RunningNode| ConnectOptions {
        addrs: vec![addr_of(n)],
        timeout: None,
    };
    let cb = node_connect(&b.n, &a.n.peer_id, &to(&a.n)).await.unwrap();
    let h = open_hold(&cb);
    until("held", 8000, || held(live(&a.n, &b.n.peer_id))).await;
    assert_eq!(
        hold_done(&open_hold(&cb)).await,
        HoldEnd::Refused,
        "a second one on the same connection: 429"
    );
    let cc = node_connect(&c.n, &a.n.peer_id, &to(&a.n)).await.unwrap();
    assert_eq!(
        hold_done(&open_hold(&cc)).await,
        HoldEnd::Refused,
        "beyond limits.holds: 429"
    );
    // $goaway ends the hold, so the connection can close
    goaway_rpc(&cb, GOAWAY_END, DEFAULT_DRAIN_GRACE, None);
    assert_eq!(hold_done(&h).await, HoldEnd::Ended);
    tokio::time::timeout(Duration::from_secs(8), rpc_done(&cb))
        .await
        .expect("the connection closes");
    let none = node(
        "lim-0",
        5,
        json!({"limits": {"holds": 0}}),
        RunOptions::default(),
    )
    .await;
    let cn = node_connect(&b.n, &none.n.peer_id, &to(&none.n))
        .await
        .unwrap();
    assert_eq!(
        hold_done(&open_hold(&cn)).await,
        HoldEnd::Refused,
        "limits.holds 0: none"
    );
}
