//! Hole punching over QUIC (SPEC 12.4, PLANUNG QU4i), checks of the own QUIC address (12.2) and what a
//! network change does to a connection over QUIC (12.1, QU4j). Same tests as go/quic_punch_test.go;
//! real routers, also one without UDP: interop/docker-nat.ts.

use alligator::run::{
    RunOptions, RunningNode, close_node, node_connect, node_conns, node_dial, node_hole_punch,
    run_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::net::{SocketAddr, TcpListener, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ROOT: [u8; 32] = [7; 32];
const BOTH: &str = r#""/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/udp/0/quic-v1""#;
const EVERYTHING: &str = r#"right("echo"); right_prefix("admin."); right_prefix("node.");"#;

fn token(holder: &PeerId, code: &str) -> TokenBundle {
    let h: String = holder.0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(&ROOT, Algorithm::Ed25519).unwrap();
    let code = format!("holder(hex:{h}); {code}");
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

/// A node that listens at `listen` and has a token with everything it may need; `more`: further entries
/// of node.json, each with a comma before it.
async fn node(seed: u8, listen: &str, more: &str) -> Node {
    node_with(seed, listen, more, RunOptions::default()).await
}

async fn node_with(seed: u8, listen: &str, more: &str, o: RunOptions) -> Node {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let nr = COUNT.fetch_add(1, SeqCst);
    let dir = std::env::temp_dir().join(format!("alligator-quicnode-{}-{nr}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("node.json");
    let id = create_identity(&[seed; 32], Profile::Classic).unwrap();
    save_held(&held_dir(&path), &token(&id.peer_id, EVERYTHING)).unwrap();
    let seed = format!("{seed:02x}").repeat(32);
    std::fs::write(dir.join("node.seed"), format!("{seed}\n")).unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&ROOT).verifying_key().as_bytes());
    let root = root_id_text(&root);
    let limits = match more.contains("\"limits\"") {
        true => "",
        false => r#", "limits": {"datalogTimeMs": 1000}"#,
    };
    let config = format!(
        r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": [{listen}], "mdns": false, "local": false, "roots": ["{root}"]{limits}{more}}}"#
    );
    std::fs::write(&path, config).unwrap();
    let echo = ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    };
    let o = RunOptions {
        methods: vec![echo],
        dial_loopback: true,
        ..o
    };
    let n = run_node(&path, o).await.unwrap();
    Node { n, dir }
}

fn tcp_addr(n: &RunningNode) -> Vec<u8> {
    socket_multiaddr(&n.addresses[0].parse().unwrap())
}

fn quic_addr(n: &RunningNode) -> Vec<u8> {
    quic_multiaddr(&n.quic[0].parse().unwrap())
}

/// A UDP port that never answers, as behind a firewall that drops UDP.
fn silent_udp() -> (UdpSocket, Vec<u8>) {
    let s = UdpSocket::bind("127.0.0.1:0").unwrap();
    let at = quic_multiaddr(&s.local_addr().unwrap());
    (s, at)
}

async fn connect_via(n: &RunningNode, peer: &PeerId, addrs: &[Vec<u8>]) -> (RpcConn, Duration) {
    let t = Instant::now();
    let o = ConnectOptions {
        addrs: addrs.to_vec(),
        timeout: None,
    };
    (node_connect(n, peer, &o).await.unwrap(), t.elapsed())
}

async fn echo_over(c: &RpcConn) {
    let hi = Value::Text("hi".into());
    let v = invoke_name(c, "echo", vec![hi.clone()]);
    let v = tokio::time::timeout(Duration::from_secs(10), v).await;
    assert_eq!(v.unwrap().unwrap(), hi);
}

async fn eventually(what: &str, mut cond: impl AsyncFnMut() -> bool) {
    for _ in 0..500 {
        if cond().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{what}");
}

const TCP: &str = r#""/ip4/127.0.0.1/tcp/0""#;
const QUIC: &str = r#""/ip4/127.0.0.1/udp/0/quic-v1""#;
const NO_QUIC: &str = r#", "connect": {"quic": false, "punch": false}"#;

/// A relay, B that is reachable through it, and A that has dialed B there; neither punches by itself.
async fn pair(a: (&str, &str), b: (&str, &str)) -> (Node, Node, Node, RpcConn) {
    let r = node(1, BOTH, r#", "relay": {"serve": true}"#).await;
    let over = |base: &[u8]| {
        let base = multiaddr_text(base).unwrap();
        format!("{base}/alg-relay/{}", r.n.peer)
    };
    let [x, y] = [over(&quic_addr(&r.n)), over(&tcp_addr(&r.n))];
    let hints = [&x, &y].map(|t| parse_multiaddr(t).unwrap());
    let more = format!(r#", "relay": {{"use": ["{x}", "{y}"]}}{}"#, b.1);
    let nb = node(2, b.0, &more).await;
    let more = match a.1 {
        "" => r#", "connect": {"punch": false}"#,
        more => more,
    };
    let na = node(3, a.0, more).await;
    let mut c = None;
    eventually("A reaches B over the relay", async || {
        c = node_dial(&na.n, &nb.n.peer_id, &hints).await.ok();
        c.is_some()
    })
    .await;
    (r, na, nb, c.unwrap())
}

/// Like `pair`, and A has punched to B. TCP follows 250 ms after QUIC (12.4) and may win on a computer so busy that QUIC
/// takes longer (PLANUNG CI44): then once more, with fresh nodes.
async fn punched(
    name: &str,
    a: (&str, &str),
    b: (&str, &str),
    want: &str,
) -> (Node, Node, Node, RpcConn) {
    for _ in 0..5 {
        let (r, a, b, relayed) = pair(a, b).await;
        let t = Instant::now();
        let c = node_hole_punch(&a.n, &relayed).await;
        let c = c.unwrap_or_else(|e| panic!("{name}: {e:?}"));
        let (got, took) = (transport_of(&c), t.elapsed());
        if got == want {
            return (r, a, b, c);
        }
        let late = got == "tcp" && took >= PUNCH_TCP_AFTER;
        assert!(late, "{name}: {got} after {took:?}");
    }
    panic!("{name}: never {want}");
}

fn port_of(at: &str) -> u16 {
    at.parse::<SocketAddr>().unwrap().port()
}

#[tokio::test]
async fn punches_over_quic() {
    let cases = [
        ("both", (BOTH, ""), (BOTH, ""), "quic"),
        ("only QUIC", (QUIC, ""), (QUIC, ""), "quic"),
        ("A without QUIC", (TCP, ""), (BOTH, ""), "tcp"),
        ("B without QUIC", (BOTH, ""), (TCP, ""), "tcp"),
        ("B does not know it", (BOTH, ""), (BOTH, NO_QUIC), "tcp"),
        ("A does not dial it", (BOTH, NO_QUIC), (BOTH, ""), "tcp"),
    ];
    let all = cases.map(|(name, a, b, want)| async move {
        let (_r, a, b, c) = punched(name, a, b, want).await;
        assert_eq!(c.peer.as_ref(), Some(&b.n.peer_id));
        echo_over(&c).await;
        if want == "quic" {
            // both sides use the port they listen at, which the routers know
            let at = port_of(&a.n.quic[0]);
            let from = |c: &RpcConn| remote_addr(c).is_some_and(|x| x.port() == at);
            assert!(node_conns(&b.n, &a.n.peer_id).iter().any(from), "{name}");
        }
    });
    for case in all {
        case.await;
    }
}

/// What B does after `node.nat.sync`: over UDP small packets that are not QUIC, from the port at which it
/// listens, and none any more once A is there; it dials over TCP a moment later.
#[tokio::test]
async fn what_the_other_side_sends() {
    let (_r, a, b, relayed) = pair((BOTH, ""), (BOTH, "")).await;
    let (s, udp) = silent_udp();
    let tcp = TcpListener::bind("127.0.0.1:0").unwrap();
    let list = vec![udp, socket_multiaddr(&tcp.local_addr().unwrap())];
    let list = Value::Array(list.into_iter().map(Value::Bytes).collect());
    let answer = invoke_name(&relayed, "node.nat.punch", vec![list]).await;
    let one = |t: &str| vec![t.parse::<SocketAddr>().unwrap()];
    let own = PunchAddrs {
        tcp: one(&a.n.addresses[0]),
        quic: one(&a.n.quic[0]),
    };
    let want = PunchAddrs {
        tcp: one(&b.n.addresses[0]),
        quic: one(&b.n.quic[0]),
    };
    assert_eq!(punch_targets(&answer.unwrap(), &own, true), Some(want));
    let t0 = Instant::now();
    notify(&relayed, "node.nat.sync", vec![]).await.unwrap();
    let (from, waited) = tokio::task::spawn_blocking(move || {
        let from = tcp.accept().unwrap().1;
        (from, t0.elapsed())
    })
    .await
    .unwrap();
    assert_eq!(from.port(), port_of(&b.n.addresses[0]));
    assert!(waited >= PUNCH_TCP_AFTER, "{waited:?}");
    let read = move |s: &UdpSocket, wait: Duration| {
        let mut p = [0; 2000];
        s.set_read_timeout(Some(wait)).unwrap();
        let (n, from) = s.recv_from(&mut p).ok()?;
        Some((n, p[0], from.to_string()))
    };
    for _ in 0..2 {
        let (n, first, from) = read(&s, Duration::from_secs(3)).expect("a packet");
        assert!(n == 16 && first < 0x40, "{n} {first}");
        assert_eq!(from, b.n.quic[0]);
    }
    // mostly over QUIC; over TCP it ends, too (PLANUNG CI44)
    let _c = node_hole_punch(&a.n, &relayed).await.unwrap();
    tokio::time::sleep(2 * PUNCH_OPEN_EVERY).await;
    while read(&s, Duration::from_millis(10)).is_some() {} // what has arrived until now
    tokio::time::sleep(3 * PUNCH_OPEN_EVERY).await;
    assert_eq!(read(&s, Duration::from_millis(10)), None, "B still sends");
}

#[test]
fn candidates_for_quic() {
    let one = |t: &str| vec![t.parse::<SocketAddr>().unwrap()];
    let list = |v: &[String]| {
        let of = |t: &String| Value::Bytes(parse_multiaddr(t).unwrap());
        Value::Array(v.iter().map(of).collect())
    };
    let texts = |v: &[&str]| v.iter().map(|t| t.to_string()).collect::<Vec<_>>();
    let listen = PunchAddrs {
        tcp: one("192.0.2.9:4100"),
        quic: one("192.0.2.9:4200"),
    };
    let seen = PunchSeen {
        ips: vec!["203.0.113.7".parse().unwrap()],
        quic: one("203.0.113.7:61000"),
        at: None,
    };
    let want = texts(&[
        "/ip4/203.0.113.7/udp/61000/quic-v1",
        "/ip4/192.0.2.9/udp/4200/quic-v1",
        "/ip4/203.0.113.7/udp/4200/quic-v1",
        "/ip4/192.0.2.9/tcp/4100",
        "/ip4/203.0.113.7/tcp/4100",
    ]);
    assert_eq!(punch_value(&punch_own(&listen, &seen, true)), list(&want));
    let tcp = punch_value(&punch_own(&listen, &seen, false));
    assert_eq!(tcp, list(&want[3..]), "for a node without QUIC");

    let tcp8: Vec<_> = (1..9)
        .map(|i| format!("/ip4/203.0.113.{i}/tcp/1"))
        .collect();
    let quic8 = (1..9).map(|i| format!("/ip4/203.0.113.{i}/udp/1/quic-v1"));
    let quic8: Vec<_> = quic8.collect();
    let and = |a: &[String], b: &[String]| [a, b].concat();
    let nine = |t: &str| vec![t.to_string()];
    let listen = PunchAddrs {
        tcp: one("127.0.0.1:1"),
        quic: one("0.0.0.0:1"),
    };
    for (v, quic, want) in [
        (and(&tcp8, &quic8), true, Some((8, 8))),
        (and(&tcp8, &nine("/ip4/203.0.113.9/tcp/1")), true, None),
        (
            and(&quic8, &nine("/ip4/203.0.113.9/udp/1/quic-v1")),
            true,
            None,
        ),
        (quic8[..1].to_vec(), false, None), // as a node without QUIC answers: 400
        (texts(&["/ip4/203.0.113.1/udp/1"]), true, None),
        (texts(&["/dns4/example.org/udp/1/quic-v1"]), true, None),
        // loopback only if the node listens nowhere else, with TCP and QUIC
        (
            texts(&["/ip4/127.0.0.1/tcp/1", "/ip4/127.0.0.1/udp/1/quic-v1"]),
            true,
            Some((0, 0)),
        ),
    ] {
        let got = punch_targets(&list(&v), &listen, quic);
        assert_eq!(got.map(|t| (t.tcp.len(), t.quic.len())), want, "{v:?}");
    }
}

/// `node.nat.dialback` for QUIC: from another port than that of the open connection.
#[tokio::test]
async fn dialback_over_quic() {
    let (a, h) = (node(1, BOTH, "").await, node(2, BOTH, "").await);
    let tcp_only = node(3, BOTH, r#", "connect": {"quic": false}"#).await;
    let (c, _) = connect_via(&a.n, &h.n.peer_id, &[quic_addr(&h.n)]).await;
    let ask = async |c: &RpcConn, ma: Vec<u8>| {
        let r = invoke_name(c, "node.nat.dialback", vec![Value::Bytes(ma)]).await;
        r.map_err(|e| e.code)
    };
    let before = node_conns(&a.n, &h.n.peer_id).len();
    assert_eq!(ask(&c, quic_addr(&a.n)).await, Ok(Value::Bool(true)));
    assert_eq!(ask(&c, quic_addr(&a.n)).await, Err(429), "again");
    let (_silent, blocked) = silent_udp();
    assert_eq!(ask(&c, blocked).await, Ok(Value::Bool(false)));
    let other = parse_multiaddr("/ip4/203.0.113.1/udp/1/quic-v1").unwrap();
    assert_eq!(ask(&c, other).await, Err(403), "another IP");
    // the probe does not take the place of the connection
    assert_eq!(node_conns(&a.n, &h.n.peer_id).len(), before);
    echo_over(&c).await;
    let (d, _) = connect_via(&a.n, &tcp_only.n.peer_id, &[tcp_addr(&tcp_only.n)]).await;
    let r = ask(&d, quic_addr(&a.n)).await;
    assert_eq!(r, Err(400), "a node that does not dial over QUIC");
}

/// Listeners over TCP and QUIC with the identity of `seed`, and what they hear.
async fn heard_at(seed: &'static [u8; 32]) -> (Vec<u8>, Vec<u8>, Arc<ReachHeard>) {
    let heard = Arc::new(ReachHeard::default());
    let h = heard.clone();
    let hear: HeardFn = Arc::new(move |p, quic| reach_heard(&h, p, quic));
    let cfg = NodeConfig {
        handshake: HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            net: None,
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
        limits: Limits {
            handshake_rate: 1000,
            ..DEFAULT_LIMITS
        },
        rpc: Arc::new(move || RpcConfig {
            heard: Some(hear.clone()),
            ..RpcConfig::default()
        }),
        on_conn: None,
    };
    let node = start_node(create_service(vec![]).unwrap(), cfg);
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (e, _) = open_quic(&quic_options("127.0.0.1:0".parse().unwrap(), true)).unwrap();
    let tcp = socket_multiaddr(&ln.local_addr().unwrap());
    let quic = quic_multiaddr(&e.addr);
    tokio::spawn(serve_listener_shared(ln, node.clone()));
    tokio::spawn(async move { serve_quic_shared(&e, node).await });
    (tcp, quic, heard)
}

/// Only TCP makes a node public (12.2), and only helpers with QUIC are asked for QUIC.
#[tokio::test]
async fn reach_over_quic() {
    let m = |t: &str| parse_multiaddr(t).unwrap();
    let at = |v: &[&str]| v.iter().map(|a| a.parse().unwrap()).collect::<Vec<_>>();
    let record = [
        m("/ip4/203.0.113.5/udp/4002/quic-v1"),
        m("/ip4/203.0.113.5/tcp/4001"),
    ];
    let observed = [Some(m("/ip4/198.51.100.7/udp/61000/quic-v1"))];
    let listen = at(&["0.0.0.0:4001"]);
    let got = reach_candidates(
        &record,
        &observed,
        &listen,
        &at(&["0.0.0.0:4002", "[::]:4003"]),
    );
    let want = [
        "/ip4/203.0.113.5/tcp/4001",
        "/ip4/198.51.100.7/tcp/4001",
        "/ip4/203.0.113.5/udp/4002/quic-v1",
        "/ip4/198.51.100.7/udp/4002/quic-v1",
    ];
    assert_eq!(got, want.map(m));

    let a = node(1, BOTH, "").await;
    let (mut nodes, mut helpers) = (Vec::new(), Vec::new());
    for (seed, more) in [
        (2, ""),
        (3, ""),
        (4, ""),
        (5, NO_QUIC),
        (6, NO_QUIC),
        (7, NO_QUIC),
    ] {
        let h = node(seed, BOTH, more).await;
        let (c, _) = connect_via(&a.n, &h.n.peer_id, &[quic_addr(&h.n)]).await;
        echo_over(&c).await;
        nodes.push(h);
        helpers.push(c);
    }
    let seen = observed_addrs(&helpers).await;
    let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr();
    let closed = socket_multiaddr(&closed.unwrap());
    let blocked = || silent_udp().1;
    let (tcp, quic, heard) = heard_at(&[1; 32]).await; // as the node itself
    let with = 0..3;
    for (name, addrs, want) in [
        (
            "QUIC, but not TCP",
            vec![closed.clone(), quic.clone()],
            REACH_PRIVATE,
        ),
        ("only QUIC, not reachable", vec![blocked()], REACH_PRIVATE),
        ("TCP, but not QUIC", vec![tcp, blocked()], REACH_PUBLIC),
        // the same address again: 429
        (
            "nothing decided about TCP",
            vec![closed, blocked()],
            REACH_UNKNOWN,
        ),
    ] {
        let r = check_reach(&helpers[with.clone()], &seen[with.clone()], &addrs, &heard).await;
        assert_eq!(r.state, want, "{name}: {r:?}");
        if name == "QUIC, but not TCP" {
            assert_eq!(r.reachable, vec![quic.clone()], "it goes into the record");
        }
    }
    let r = check_reach(&helpers[3..], &seen[3..], &[quic], &heard).await;
    let none = (REACH_UNKNOWN, 0, 0);
    let got = (r.state, r.reachable.len(), r.unreachable.len());
    assert_eq!(got, none, "helpers without QUIC are not asked");
}

/// After a network change a connection this node has dialed over QUIC goes on, the one of a kept peer
/// without a new setup. The other side cannot do that, and nobody can with TCP.
#[tokio::test]
async fn a_network_change_over_quic() {
    let b = node(1, BOTH, "").await;
    for (seed, at, goes_on) in [(2, quic_addr(&b.n), true), (3, tcp_addr(&b.n), false)] {
        let t = Ticket {
            peer_id: b.n.peer_id.clone(),
            addrs: vec![at],
            static_ek: None,
        };
        let keep = format!(
            r#", "connect": {{"keep": ["{}"]}}"#,
            ticket_text(&t).unwrap()
        );
        let own = Arc::new(Mutex::new(vec!["192.0.2.1".to_string()]));
        let changes = Arc::new(Mutex::new(0));
        let (own2, changes2) = (own.clone(), changes.clone());
        let o = RunOptions {
            interfaces: Some(Arc::new(move || own2.lock().unwrap().clone())),
            net_tick: Some(Duration::from_millis(20)),
            on_net_change: Some(Arc::new(move |_| *changes2.lock().unwrap() += 1)),
            ..RunOptions::default()
        };
        let a = node_with(seed, BOTH, &keep, o).await;
        let live = || {
            let all = node_conns(&a.n, &b.n.peer_id);
            all.into_iter().find(|c| !rpc_closed(c) && !rpc_draining(c))
        };
        eventually("A keeps B", async || live().is_some()).await;
        let c = live().unwrap();
        assert_eq!(transport_of(&c) == "quic", goes_on);
        *own.lock().unwrap() = vec!["192.0.2.2".to_string()];
        eventually("the change", async || *changes.lock().unwrap() > 0).await;
        if goes_on {
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert!(Arc::ptr_eq(&live().unwrap(), &c), "a new setup");
            echo_over(&c).await;
        } else {
            eventually("a new connection", async || {
                live().is_some_and(|n| !Arc::ptr_eq(&n, &c))
            })
            .await;
        }
    }
}
