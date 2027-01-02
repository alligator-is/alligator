//! Nodes over QUIC (SPEC 3.2, 11.4, 12.1): `"listen"`, `"connect"`, the race against TCP, UDP that is
//! blocked, one port with the DHT, relays, and the end of a node. Same tests as go/quic_node_test.go.

mod ports;

use alligator::run::{
    RunOptions, RunningNode, close_node, node_connect, node_conns, node_dht_lookup, node_dial,
    run_node, stop_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use ports::free_port;
use std::net::{SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

const ROOT: [u8; 32] = [7; 32];
const BOTH: &str = r#""/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/udp/0/quic-v1""#;
const EVERYTHING: &str =
    r#"right("echo"); right_prefix("note"); right_prefix("admin."); right_prefix("node.");"#;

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

async fn node_with(seed: u8, listen: &str, more: &str, mut o: RunOptions) -> Node {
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
    o.methods.push(echo);
    o.dial_loopback = true;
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

/// TCP begins 250 ms after QUIC (12.1) and may win on a computer so busy that QUIC takes longer (PLANUNG CI44). A test
/// that needs QUIC tries so often, each time with a fresh node: the old one would begin with TCP now.
const TRIES: u8 = 5;

/// A fresh node that does not listen, and its connection to `a`, which listens over TCP and QUIC.
async fn dials_over_quic(a: &Node, addrs: &[Vec<u8>]) -> (Node, RpcConn) {
    for seed in 2..2 + TRIES {
        let b = node(seed, "", "").await;
        let (c, took) = connect_via(&b.n, &a.n.peer_id, addrs).await;
        if transport_of(&c) == "quic" {
            return (b, c);
        }
        assert!(took >= HAPPY_EYEBALLS_DELAY, "TCP began: {took:?}");
    }
    panic!("QUIC never wins");
}

/// Closes a connection of `n` and waits until nothing is left of it.
async fn hang_up(n: &RunningNode, c: &RpcConn) {
    close_rpc(c);
    let peer = c.peer.clone().unwrap();
    eventually("the connection is over", async || {
        node_conns(n, &peer).is_empty()
    })
    .await;
}

#[tokio::test]
async fn nodes_talk_over_quic() {
    let a = node(1, BOTH, "").await;
    // both ways to the same IP address: QUIC begins, whatever the order of the hints
    let addrs = [tcp_addr(&a.n), quic_addr(&a.n)];
    let (b, c) = dials_over_quic(&a, &addrs).await;
    assert_eq!((a.n.quic.len(), b.n.quic.len()), (1, 0));
    echo_over(&c).await;
    let conns = node_conns(&a.n, &b.n.peer_id);
    assert_eq!(transport_of(&conns[0]), "quic");
    // the other side names the address over UDP
    let Value::Bytes(seen) = ask_observed(&c).await.unwrap() else {
        panic!("no address");
    };
    assert!(multiaddr_text(&seen).unwrap().ends_with("/quic-v1"));
    // a node that dials keeps one port for it
    let first = remote_addr(&conns[0]).unwrap();
    hang_up(&b.n, &c).await;
    let (c, _) = connect_via(&b.n, &a.n.peer_id, &addrs[1..]).await;
    echo_over(&c).await;
    let now = node_conns(&a.n, &b.n.peer_id);
    assert!(now.iter().any(|c| remote_addr(c) == Some(first)));
}

/// What a handler of NOTIFY does before it waits for the first time happens in the order in which they came,
/// also in a node, where each one gets `c.node` first (PLANUNG NO1), and also in its future (NO5).
/// Only the first datagrams of a connection may overtake the last fast NOTIFYs on the stream, once (NO3, CI42).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn notifies_begin_in_order() {
    const BURSTS: u64 = 30;
    const BURST: u64 = 20;
    let (began, mut came) = mpsc::unbounded_channel();
    let note = |name: &str, id, describe| {
        let began = began.clone();
        ServiceMethod {
            name: name.into(),
            id,
            describe,
            handler: notify_handler(move |c: Call| {
                let _ = began.send(c.args[0].clone());
                async { Ok(Value::Null) }
            }),
        }
    };
    let fast = json_value(&serde_json::json!({"delivery": "fast"}));
    let sender = began.clone();
    let in_future = ServiceMethod {
        name: "note.future".into(),
        id: 11,
        describe: None,
        handler: notify_handler(move |c: Call| {
            let began = sender.clone();
            async move {
                let _ = began.send(c.args[0].clone());
                tokio::task::yield_now().await;
                Ok(Value::Null)
            }
        }),
    };
    let o = RunOptions {
        methods: vec![
            note("note", 9, None),
            note("note.fast", 10, Some(fast)),
            in_future,
        ],
        ..RunOptions::default()
    };
    let (a, b) = (node(1, BOTH, "").await, node_with(2, BOTH, "", o).await);
    let id = b.n.peer_id.clone();
    let mut late = vec![];
    for (way, addr) in [("tcp", tcp_addr(&b.n)), ("quic", quic_addr(&b.n))] {
        let (c, _) = connect_via(&a.n, &id, &[addr]).await;
        assert_eq!(has_datagrams(&c), way == "quic");
        echo_over(&c).await; // a NOTIFY before the admission is dropped (8.10)
        for name in ["note", "note.fast", "note.future"] {
            let mut newest = 0;
            let mut overtaken = vec![];
            for i in 0..=BURSTS * BURST {
                notify(&c, name, vec![Value::Int(i.into())]).await.unwrap();
                if i % BURST > 0 {
                    continue;
                }
                // no more at once than the other side takes; the first one also brings `$fast`
                for _ in 0..if i == 0 { 1 } else { BURST } {
                    let v = tokio::time::timeout(Duration::from_secs(5), came.recv()).await;
                    let Ok(Some(Value::Int(n))) = v else {
                        panic!("{way} {name}: {v:?}");
                    };
                    if n < newest {
                        overtaken.push(n);
                    }
                    newest = newest.max(n);
                }
            }
            late.push((way, name, overtaken));
        }
        hang_up(&a.n, &c).await;
    }
    // the switch to datagrams comes with `$fast`: what it overtakes is of one burst, and still in order
    let burst = |n: &i128| (n - 1) / i128::from(BURST);
    let one_switch = |l: &[i128]| l.is_sorted() && l.first().map(burst) == l.last().map(burst);
    for (way, name, l) in &late {
        let allowed = (*way, *name) == ("quic", "note.fast") && one_switch(l);
        assert!(l.is_empty() || allowed, "{way} {name}: {l:?}");
    }
}

#[tokio::test]
async fn a_node_with_quic_alone() {
    let a = node(1, r#""/ip4/127.0.0.1/udp/0/quic-v1""#, "").await;
    assert_eq!((a.n.quic.len(), a.n.addresses.len()), (1, 0));
    let b = node(2, BOTH, "").await;
    let (c, _) = connect_via(&b.n, &a.n.peer_id, &[quic_addr(&a.n)]).await;
    echo_over(&c).await;
    // it dials from the port it listens on
    let from = remote_addr(&node_conns(&a.n, &b.n.peer_id)[0]).unwrap();
    assert_eq!(from.to_string(), b.n.quic[0]);
}

#[tokio::test]
async fn connect_quic_switches_dialing_off() {
    let a = node(1, BOTH, "").await;
    let off = r#", "connect": {"quic": false}"#;
    let b = node(2, BOTH, off).await;
    let addrs = [quic_addr(&a.n), tcp_addr(&a.n)];
    let (c, _) = connect_via(&b.n, &a.n.peer_id, &addrs).await;
    assert_eq!(transport_of(&c), "tcp");
    let d = node(3, BOTH, off).await;
    let o = ConnectOptions {
        addrs: addrs[..1].to_vec(),
        timeout: None,
    };
    let e = node_connect(&d.n, &a.n.peer_id, &o).await;
    let e = e.map(|_| ()).unwrap_err().to_string();
    assert!(e.contains("not dialable"), "{e}");
    // "connect": false only means that the node does not search
    let e = node(4, BOTH, r#", "connect": false"#).await;
    let (c, _) = connect_via(&e.n, &a.n.peer_id, &addrs[..1]).await;
    assert_eq!(transport_of(&c), "quic");
}

/// UDP is blocked: TCP wins, 250 ms later, and begins the next time; after 30 minutes QUIC again.
#[tokio::test]
async fn udp_is_blocked() {
    let a = node(1, r#""/ip4/127.0.0.1/tcp/0""#, "").await;
    let later = Arc::new(AtomicU64::new(0));
    let clock = later.clone();
    let o = RunOptions {
        now: Some(Arc::new(move || monotonic_now() + clock.load(SeqCst))),
        ..RunOptions::default()
    };
    let b = node_with(2, BOTH, "", o).await;
    let (_silent, udp) = silent_udp();
    let addrs = [udp, tcp_addr(&a.n)];
    // over QUIC first, over TCP first, over QUIC first
    for (ms, waits) in [(0, true), (1000, false), (30 * 60 * 1000, true)] {
        later.store(ms, SeqCst);
        let (c, d) = connect_via(&b.n, &a.n.peer_id, &addrs).await;
        assert_eq!(transport_of(&c), "tcp");
        assert_eq!(d >= HAPPY_EYEBALLS_DELAY, waits, "{ms} ms later: {d:?}");
        hang_up(&b.n, &c).await;
    }
}

#[test]
fn order_in_the_queue() {
    let all = [
        "/ip4/203.0.113.1/tcp/1",
        "/ip4/203.0.113.2/tcp/1",
        "/ip4/203.0.113.1/udp/1/quic-v1",
        "/ip4/203.0.113.3/udp/1/quic-v1",
        "/ip4/203.0.113.3/tcp/1/ws",
    ];
    let addrs = all.map(|a| parse_multiaddr(a).unwrap());
    for (tcp_first, want) in [(false, [2, 0, 1, 3, 4]), (true, [0, 1, 2, 4, 3])] {
        for hint in [false, true] {
            let mut q = create_dial_queue(None);
            q.tcp_first = tcp_first;
            queue_add(&mut q, &addrs, hint);
            let got = std::iter::from_fn(|| queue_take(&mut q));
            let got: Vec<String> = got.map(|a| multiaddr_text(&a).unwrap()).collect();
            assert_eq!(got, want.map(|i| all[i]), "{tcp_first} {hint}");
        }
    }
}

/// Without a node: `connect_addrs_with` dials over QUIC once it has an endpoint, in the same order.
#[tokio::test]
async fn an_address_list_with_quic() {
    let a = node(1, BOTH, "").await;
    let at = "127.0.0.1:0".parse().unwrap();
    let from = Arc::new(open_quic(&quic_options(at, false)).unwrap().0);
    let seed = [9; 32];
    let cfg = HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        net: None,
        seed: &seed,
        remote: Some(&a.n.peer_id),
        ephemeral: None,
        keys: None,
        kem_random: None,
    };
    let name = format!(
        "/dns/localhost/udp/{}/quic-v1",
        a.n.quic[0].split(':').nth(1).unwrap()
    );
    let quic = Some(QuicDialing {
        from: Arc::new(move |_| Ok(from.clone())),
        tcp_first: false,
        blocked: None,
    });
    for (addrs, quic, want) in [
        (vec![tcp_addr(&a.n), quic_addr(&a.n)], quic.clone(), true),
        (vec![quic_addr(&a.n), tcp_addr(&a.n)], None, false),
        (vec![parse_multiaddr(&name).unwrap()], quic, true),
    ] {
        let opts = DialOptions {
            quic,
            ..DialOptions::default()
        };
        let c = connect_addrs_with(&addrs, &cfg, &Hello::default(), &opts).await;
        assert_eq!(c.unwrap().streams.is_some(), want);
    }
}

/// QUIC and the DHT share one port, also when the DHT names none; found over the DHT, called over QUIC.
#[tokio::test]
async fn quic_and_the_dht_on_one_port() {
    async fn start(seed: u8, bootstrap: &str) -> (Node, u16) {
        let port = free_port();
        let at = format!(r#""/ip4/127.0.0.1/udp/{port}/quic-v1""#);
        let listen = format!(r#""/ip4/127.0.0.1/tcp/0", {at}"#);
        let more = format!(
            r#", "announce": [{at}], "connect": {{"lookup": false}}, "dht": {{"mode": "server"{bootstrap}}}"#
        );
        let mut o = RunOptions::default();
        o.dht_test.tick = Some(Duration::from_millis(50));
        (node_with(seed, &listen, &more, o).await, port)
    }
    let (a, port) = start(1, "").await;
    assert_eq!((a.n.dht_port, a.n.dht_port_taken), (Some(port), None));
    let boot = format!(r#", "bootstrap": ["/ip4/127.0.0.1/udp/{port}"]"#);
    let (b, _) = start(2, &boot).await;
    let (c, _) = start(3, &boot).await;
    // C as well: it has just started and may not have heard from A yet
    for n in [&a.n, &c.n] {
        eventually("B is found", async || {
            let found = node_dht_lookup(n, &b.n.peer_id).await;
            found.unwrap().is_some()
        })
        .await;
    }
    let (conn, _) = connect_via(&c.n, &b.n.peer_id, &[]).await;
    assert_eq!(transport_of(&conn), "quic");
    echo_over(&conn).await;
}

/// A relay with an address for QUIC and one for TCP holds one reservation, also while UDP is blocked.
#[tokio::test]
async fn a_relay_with_two_addresses() {
    let r = node(1, BOTH, r#", "relay": {"serve": true}"#).await;
    let over = |base: &[u8]| {
        let base = multiaddr_text(base).unwrap();
        parse_multiaddr(&format!("{base}/alg-relay/{}", r.n.peer)).unwrap()
    };
    let (_silent, blocked) = silent_udp();
    for (seed, quic, want) in [(21, quic_addr(&r.n), "quic"), (31, blocked, "tcp")] {
        let addrs = [over(&tcp_addr(&r.n)), over(&quic)];
        let mut tries = 0;
        while let Err(got) = one_reservation(&r, seed + 2 * tries, &addrs, want).await {
            tries += 1;
            assert!(got == "tcp" && tries < TRIES, "{got} instead of {want}");
        }
    }
}

/// B has one reservation at the relay, and A reaches it there. `Err`: one of them has dialed the relay over this
/// instead of `want`, and the rest was not looked at.
async fn one_reservation(
    r: &Node,
    seed: u8,
    addrs: &[Vec<u8>; 2],
    want: &str,
) -> Result<(), &'static str> {
    let over_want = |n: &Node| match transport_of(&node_conns(&n.n, &r.n.peer_id)[0]) {
        got if got == want => Ok(()),
        got => Err(got),
    };
    let [x, y] = addrs.each_ref().map(|a| multiaddr_text(a).unwrap());
    let more = format!(r#", "relay": {{"use": ["{x}", "{y}"]}}"#);
    let b = node(seed, "", &more).await;
    eventually("B is connected to the relay", async || {
        !node_conns(&b.n, &r.n.peer_id).is_empty()
    })
    .await;
    let to_relay = node_conns(&b.n, &r.n.peer_id);
    over_want(&b)?;
    let a = node(seed + 1, "", "").await;
    // the reservation may take a moment
    let mut c = None;
    eventually("A reaches B", async || {
        c = node_dial(&a.n, &b.n.peer_id, addrs).await.ok();
        c.is_some()
    })
    .await;
    let c = c.unwrap();
    assert_eq!(transport_of(&c), "relay");
    echo_over(&c).await;
    over_want(&a)?;
    // one reservation, which nobody replaces
    tokio::time::sleep(Duration::from_millis(300)).await;
    let still = node_conns(&b.n, &r.n.peer_id);
    assert!(still.len() == 1 && Arc::ptr_eq(&still[0], &to_relay[0]));
    echo_over(&c).await;
    Ok(())
}

/// The limits of 9.2 count TCP and QUIC together.
#[tokio::test]
async fn limits_count_both_transports() {
    let limits = r#", "limits": {"datalogTimeMs": 1000, "connectionsPerIp": 1}"#;
    let a = node(1, BOTH, limits).await;
    let (b, c) = (node(2, BOTH, "").await, node(3, BOTH, "").await);
    let (conn, _) = connect_via(&b.n, &a.n.peer_id, &[quic_addr(&a.n)]).await;
    echo_over(&conn).await;
    for at in [quic_addr(&a.n), tcp_addr(&a.n)] {
        let second = node_dial(&c.n, &a.n.peer_id, &[at]).await;
        assert!(second.is_err(), "a second connection from this address");
    }
    close_rpc(&conn);
    eventually("there is room again", async || {
        node_dial(&c.n, &a.n.peer_id, &[quic_addr(&a.n)])
            .await
            .is_ok()
    })
    .await;
}

/// The end of a node: the other side learns of it at once, and the port is free.
#[tokio::test]
async fn the_end_of_a_node() {
    let (a, b) = (node(1, BOTH, "").await, node(2, BOTH, "").await);
    let (c, _) = connect_via(&b.n, &a.n.peer_id, &[quic_addr(&a.n)]).await;
    echo_over(&c).await;
    let t = Instant::now();
    stop_node(&a.n).await;
    assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
    let over = tokio::time::timeout(Duration::from_secs(2), rpc_done(&c));
    over.await.expect("B does not know that A has ended");
    UdpSocket::bind(a.n.quic[0].parse::<SocketAddr>().unwrap()).unwrap();
}

/// A node that breaks off and starts again tells the others that their connections are over (RFC 9000
/// 10.3); without its seed they would notice after 60 s.
#[tokio::test]
async fn a_restart_ends_old_connections() {
    let accept = |addr: SocketAddr, seed: Option<[u8; 32]>| {
        let o = QuicOptions {
            seed,
            ..quic_options(addr, true)
        };
        Arc::new(open_quic(&o).unwrap().0)
    };
    for seed in [Some([1; 32]), None] {
        let first = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let (tell, at) = tokio::sync::oneshot::channel();
        first.spawn(async move {
            let e = accept("127.0.0.1:0".parse().unwrap(), seed);
            tell.send(e.addr).unwrap();
            let i = accept_quic(&e).await.unwrap();
            let opts = AcceptOptions::default();
            let cfg = config(&[2; 32], None);
            let hello = Hello::default();
            let c = accept_quic_hello(i, &cfg, &opts, &hello, |_| Ok(()), None).await;
            let _c = c.unwrap();
            std::future::pending::<()>().await;
        });
        let at = at.await.unwrap();
        let from = open_quic(&quic_options("127.0.0.1:0".parse().unwrap(), false));
        let server = create_identity(&[2; 32], Profile::Classic).unwrap().peer_id;
        let cfg = config(&[3; 32], Some(&server));
        let c = dial_quic(&from.unwrap().0, at, &cfg, &Hello::default()).await;
        let c = c.unwrap();
        // as after kill -9: no word to anybody
        tokio::task::spawn_blocking(move || first.shutdown_timeout(Duration::from_secs(5)))
            .await
            .unwrap();
        let _again = accept(at, seed);
        let mut over = false;
        for _ in 0..20 {
            if let Ok(mut s) =
                tokio::time::timeout(Duration::from_millis(50), open_quic_stream(&c.streams))
                    .await
                    .unwrap_or(Err(TransportError::Closed))
            {
                let _ = send_quic(&mut s.send, b"are you there?").await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            over |= quic_closed(&c.streams);
        }
        assert_eq!(over, seed.is_some());
    }
}

fn config<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        net: None,
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
    }
}
