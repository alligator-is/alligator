//! Direct instead of relay (step 4f.6, PLANUNG VM6a, VM7): the manager starts hole punching by
//! itself over a relay, only the initiator, and waits 30 min to 24 h after failures.

use alligator::run::{RunOptions, RunningNode, close_node, node_connect, node_conns, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

static ROOT: [u8; 32] = [7; 32];
const MIN: Duration = Duration::from_secs(60);
const H: Duration = Duration::from_secs(3600);

fn id(seed: u8) -> PeerId {
    create_identity(&[seed; 32], Profile::Classic)
        .unwrap()
        .peer_id
}

fn token(holder: u8, code: &str) -> TokenBundle {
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

/// A node with seed byte `seed`; `code` (may be empty) gives it an own token in held/.
async fn node(name: &str, extra: &str, seed: u8, code: &str, on_peer: Option<OnPeer>) -> Node {
    let dir =
        std::env::temp_dir().join(format!("alligator-autopunch-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    if !code.is_empty() {
        save_held(&held_dir(&dir.join("node.json")), &token(seed, code)).unwrap();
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
    let n = run_node(
        &dir.join("node.json"),
        RunOptions {
            methods: vec![echo],
            on_peer,
            ..RunOptions::default()
        },
    )
    .await
    .unwrap();
    Node { n, dir }
}

fn port(n: &RunningNode) -> &str {
    n.addresses[0].rsplit(':').next().unwrap()
}

/// Open connections that are not being drained.
fn live(n: &RunningNode, peer: &PeerId) -> Vec<RpcConn> {
    node_conns(n, peer)
        .into_iter()
        .filter(|c| !rpc_closed(c) && !going_away(c))
        .collect()
}

async fn until(what: &str, cond: impl Fn() -> bool) {
    for _ in 0..800 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("{what}");
}

/// The states `on_peer` reports for `peer`.
fn states_of(peer: PeerId) -> (OnPeer, Arc<Mutex<Vec<String>>>) {
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let s2 = seen.clone();
    let f: OnPeer = Arc::new(move |p: &PeerId, s: &str| {
        if *p == peer {
            s2.lock().unwrap().push(s.into());
        }
    });
    (f, seen)
}

/// R serves the relay, B (seed 41) is reachable through it; A (seed 42) knows only B's relay
/// address and connects over it.
async fn via_relay(name: &str, a_extra: &str, on_a: OnPeer, on_b: OnPeer) -> (Node, Node, Node) {
    let r = node(
        &format!("{name}-r"),
        r#", "relay": {"serve": true}"#,
        40,
        "",
        None,
    )
    .await;
    let relay_addr = format!("/ip4/127.0.0.1/tcp/{}/alg-relay/{}", port(&r.n), r.n.peer);
    let b = node(
        &format!("{name}-b"),
        &format!(r#", "relay": {{"use": ["{relay_addr}"]}}"#),
        41,
        r#"right("node.relay.reserve"); right("node.relay.accept"); right("echo");"#,
        Some(on_b),
    )
    .await;
    let a = node(
        &format!("{name}-a"),
        a_extra,
        42,
        r#"right("node.relay.connect"); right("echo");"#,
        Some(on_a),
    )
    .await;
    let o = ConnectOptions {
        addrs: vec![parse_multiaddr(&relay_addr).unwrap()],
        timeout: None,
    };
    // until B's reservation holds
    let mut ok = false;
    for _ in 0..100 {
        if node_connect(&a.n, &b.n.peer_id, &o).await.is_ok() {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ok, "over the relay");
    (r, a, b)
}

#[test]
fn punch_waiting_times_and_net_change() {
    let seq: Vec<Duration> = [1, 2, 3, 4, 5, 6, 7, 8, 20]
        .into_iter()
        .map(punch_wait_delay)
        .collect();
    assert_eq!(
        seq,
        [
            30 * MIN,
            H,
            2 * H,
            4 * H,
            8 * H,
            16 * H,
            24 * H,
            24 * H,
            24 * H
        ]
    );
    // with an injected clock: blocked until the waiting time is over
    let b = id(41);
    let mut waits = PunchWaits::new();
    let mut now = 1_000_000u64;
    let mut seen = Vec::new();
    for _ in 0..8 {
        assert!(punch_allowed(&waits, &b, now));
        let d = punch_failed(&mut waits, &b, now, None);
        seen.push(d);
        let ms = d.as_millis() as u64;
        assert!(
            !punch_allowed(&waits, &b, now + ms - 1),
            "not before the end"
        );
        now += ms;
    }
    assert_eq!(
        seen,
        [30 * MIN, H, 2 * H, 4 * H, 8 * H, 16 * H, 24 * H, 24 * H]
    );
    // a network change (VM14): a new attempt at once and again 30 min
    punch_failed(&mut waits, &b, now, None);
    assert!(!punch_allowed(&waits, &b, now));
    punch_net_changed(&mut waits);
    assert!(punch_allowed(&waits, &b, now));
    assert_eq!(punch_failed(&mut waits, &b, now, None), 30 * MIN);
    // in the first 6 min after a network change a failure waits 3 min and does not count (NW3), then 30 min
    punch_net_changed(&mut waits);
    let changed = now;
    now += 10_000;
    for _ in 0..2 {
        assert_eq!(punch_failed(&mut waits, &b, now, Some(changed)), 3 * MIN);
        assert_eq!(waits[&b].failures, 0);
        now += (3 * MIN).as_millis() as u64;
        assert!(punch_allowed(&waits, &b, now));
    }
    assert_eq!(punch_failed(&mut waits, &b, now, Some(changed)), 30 * MIN);
    now += (30 * MIN).as_millis() as u64;
    // a failure that counts already stays
    assert_eq!(punch_failed(&mut waits, &b, now, Some(now)), H);
    // once it has worked: 30 min again
    punch_failed(&mut waits, &b, now, None);
    punch_succeeded(&mut waits, &b);
    assert_eq!(punch_failed(&mut waits, &b, now, None), 30 * MIN);
}

#[tokio::test]
async fn manager_ends_direct_by_hole_punching_only_initiator() {
    let (on_a, sa) = states_of(id(41));
    let (on_b, sb) = states_of(id(42));
    let (_r, a, b) = via_relay("on", "", on_a, on_b).await;
    let bid = b.n.peer_id.clone();
    until("direct by itself", || {
        let l = live(&a.n, &bid);
        l.len() == 1 && !rpc_relayed(&l[0])
    })
    .await;
    until("the relayed one is gone", || {
        node_conns(&a.n, &bid)
            .iter()
            .all(|c| !rpc_relayed(c) || rpc_closed(c))
    })
    .await;
    let sa = sa.lock().unwrap().clone();
    let n = sa.iter().filter(|s| *s == PEER_PUNCHING).count();
    assert_eq!(n, 1, "A punched once: {sa:?}");
    let pos = |s: &str| sa.iter().position(|x| x == s).unwrap();
    let last_direct = sa.iter().rposition(|x| x == PEER_DIRECT).unwrap();
    assert!(
        pos(PEER_RELAYED) < pos(PEER_PUNCHING) && last_direct > pos(PEER_PUNCHING),
        "{sa:?}"
    );
    assert!(
        !sb.lock().unwrap().iter().any(|s| s == PEER_PUNCHING),
        "B, the responder over the relay, does not start"
    );
}

#[tokio::test]
async fn connect_punch_false_stays_relayed() {
    let (on_a, sa) = states_of(id(41));
    let (on_b, _) = states_of(id(42));
    let (_r, a, b) = via_relay("off", r#", "connect": {"punch": false}"#, on_a, on_b).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let c = live(&a.n, &b.n.peer_id);
    assert_eq!(c.len(), 1);
    assert!(rpc_relayed(&c[0]), "still relayed");
    assert!(!sa.lock().unwrap().iter().any(|s| s == PEER_PUNCHING));
}
