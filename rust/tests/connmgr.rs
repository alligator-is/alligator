//! Connection manager in the node (step 4f.2, PLANUNG VM1, VM2, VM6b, VM6c, VM21).

use alligator::run::{
    RunOptions, RunningNode, close_node, node_call, node_connect, node_conns, node_dial, run_node,
};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

static ROOT: [u8; 32] = [7; 32];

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
    let dir = std::env::temp_dir().join(format!("alligator-connmgr-{name}-{}", std::process::id()));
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
    let limits = if extra.contains("\"limits\"") {
        String::new()
    } else {
        r#", "limits": {"datalogTimeMs": 1000}"#.into()
    };
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["{}"]{limits}{extra}}}"#,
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

fn addr_of(n: &RunningNode) -> Vec<u8> {
    parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{}", port(n))).unwrap()
}

async fn eventually(what: &str, cond: impl Fn() -> bool) {
    for _ in 0..500 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("{what}");
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

/// Forwards TCP to `n` and counts the connections (one dial = one connection).
async fn counting_proxy(n: &RunningNode) -> (Vec<u8>, Arc<AtomicUsize>) {
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let p = ln.local_addr().unwrap().port();
    let count = Arc::new(AtomicUsize::new(0));
    let (to, c2) = (n.addresses[0].clone(), count.clone());
    tokio::spawn(async move {
        while let Ok((mut c, _)) = ln.accept().await {
            c2.fetch_add(1, Ordering::SeqCst);
            let to = to.clone();
            tokio::spawn(async move {
                if let Ok(mut up) = tokio::net::TcpStream::connect(to).await {
                    let _ = tokio::io::copy_bidirectional(&mut c, &mut up).await;
                }
            });
        }
    });
    (
        parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{p}")).unwrap(),
        count,
    )
}

#[tokio::test]
async fn concurrent_node_connect_dials_once() {
    let b = node("once-b", "", 2, r#"right("echo");"#, None).await;
    let states: Arc<Mutex<Vec<String>>> = Arc::default();
    let s2 = states.clone();
    let a = node(
        "once-a",
        "",
        3,
        r#"right("echo");"#,
        Some(Arc::new(move |_, s| s2.lock().unwrap().push(s.into()))),
    )
    .await;
    let (proxy, count) = counting_proxy(&b.n).await;
    let o = ConnectOptions {
        addrs: vec![proxy],
        timeout: None,
    };
    let p = &b.n.peer_id;
    let (c0, c1, c2, c3, c4) = tokio::join!(
        node_connect(&a.n, p, &o),
        node_connect(&a.n, p, &o),
        node_connect(&a.n, p, &o),
        node_connect(&a.n, p, &o),
        node_connect(&a.n, p, &o)
    );
    let conns = [c0, c1, c2, c3, c4].map(Result::unwrap);
    assert!(conns.iter().all(|c| Arc::ptr_eq(c, &conns[0])));
    assert_eq!(count.load(Ordering::SeqCst), 1);
    let later = node_connect(&a.n, &b.n.peer_id, &ConnectOptions::default())
        .await
        .unwrap();
    assert!(Arc::ptr_eq(&later, &conns[0]));
    assert_eq!(
        node_call(
            &a.n,
            &b.n.peer_id,
            "echo",
            vec![text("hi")],
            &ConnectOptions::default()
        )
        .await
        .unwrap(),
        text("hi")
    );
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert_eq!(*states.lock().unwrap(), vec!["connecting", "direct"]);
    assert!(matches!(
        node_connect(&a.n, &id(9), &ConnectOptions::default()).await,
        Err(ConnectError::NoAddress)
    ));
}

#[tokio::test]
async fn both_sides_dial_and_keep_the_same() {
    let a = node("both-a", "", 2, r#"right("echo");"#, None).await;
    let b = node("both-b", "", 3, r#"right("echo");"#, None).await;
    let (to_b, to_a) = ([addr_of(&b.n)], [addr_of(&a.n)]);
    let (x, y) = tokio::join!(
        node_dial(&a.n, &b.n.peer_id, &to_b),
        node_dial(&b.n, &a.n.peer_id, &to_a)
    );
    x.unwrap();
    y.unwrap();
    // the same connection: dialed on one side, accepted on the other
    eventually("the same connection left on both sides", || {
        let (x, y) = (
            node_conns(&a.n, &b.n.peer_id),
            node_conns(&b.n, &a.n.peer_id),
        );
        x.len() == 1 && y.len() == 1 && x[0].initiator != y[0].initiator
    })
    .await;
    let (x, y) = (
        node_conns(&a.n, &b.n.peer_id).remove(0),
        node_conns(&b.n, &a.n.peer_id).remove(0),
    );
    assert_ne!(x.initiator, y.initiator);
    // the one the smaller peer ID dialed (5.2)
    assert_eq!(x.initiator, a.n.peer_id.0 < b.n.peer_id.0);
    assert_eq!(
        node_call(
            &a.n,
            &b.n.peer_id,
            "echo",
            vec![text("x")],
            &ConnectOptions::default()
        )
        .await
        .unwrap(),
        text("x")
    );
}

/// Relay R and targets with a reservation at R; returns R, the targets and the relay address.
async fn relayed_setup(name: &str, targets: &[u8]) -> (Node, Vec<Node>, Vec<u8>) {
    let r = node(
        &format!("{name}-r"),
        r#", "relay": {"serve": true}"#,
        20,
        "",
        None,
    )
    .await;
    let relay_addr = format!("/ip4/127.0.0.1/tcp/{}/alg-relay/{}", port(&r.n), r.n.peer);
    let mut ts = Vec::new();
    for s in targets {
        ts.push(
            node(
                &format!("{name}-t{s}"),
                &format!(r#", "relay": {{"use": ["{relay_addr}"]}}"#),
                *s,
                r#"right("node.relay.reserve"); right("node.relay.accept"); right("echo");"#,
                None,
            )
            .await,
        );
    }
    (r, ts, parse_multiaddr(&relay_addr).unwrap())
}

async fn dial_over_relay(a: &RunningNode, b: &RunningNode, ra: &[u8]) -> RpcConn {
    for _ in 0..100 {
        // until the reservation holds
        if let Ok(c) = node_dial(a, &b.peer_id, &[ra.to_vec()]).await {
            return c;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("over the relay");
}

#[tokio::test]
async fn direct_wins_over_relayed() {
    let (_r, ts, ra) = relayed_setup("win", &[0x31]).await;
    let b = &ts[0].n;
    let a = node(
        "win-a",
        "",
        0x32,
        r#"right("node.relay.connect"); right("echo");"#,
        None,
    )
    .await;
    let via_relay = dial_over_relay(&a.n, b, &ra).await;
    assert!(rpc_relayed(&via_relay));
    assert_eq!(
        node_call(
            &a.n,
            &b.peer_id,
            "echo",
            vec![text("r")],
            &ConnectOptions::default()
        )
        .await
        .unwrap(),
        text("r")
    );
    eventually("B sees it over the relay", || {
        node_conns(b, &a.n.peer_id).iter().any(rpc_relayed)
    })
    .await;
    let direct = node_dial(&a.n, &b.peer_id, &[addr_of(b)]).await.unwrap();
    let pref = node_connect(&a.n, &b.peer_id, &ConnectOptions::default())
        .await
        .unwrap();
    assert!(
        Arc::ptr_eq(&pref, &direct),
        "A does not prefer the direct one"
    );
    tokio::time::timeout(Duration::from_secs(5), rpc_done(&via_relay))
        .await
        .expect("the relayed one stays open");
    assert!(matches!(
        goaway_received(&via_relay),
        Some(GOAWAY_DIRECT | GOAWAY_END)
    ));
    eventually("B keeps only the direct one", || {
        let cs = node_conns(b, &a.n.peer_id);
        cs.len() == 1 && !rpc_relayed(&cs[0])
    })
    .await;
    assert_eq!(
        node_call(
            &a.n,
            &b.peer_id,
            "echo",
            vec![text("d")],
            &ConnectOptions::default()
        )
        .await
        .unwrap(),
        text("d")
    );
}

#[tokio::test]
async fn two_dials_over_one_relay_connection() {
    let (r, ts, ra) = relayed_setup("two", &[0x31, 0x33]).await;
    // without hole punching by itself (VM7): the connections stay relayed
    let a = node(
        "two-a",
        r#", "connect": {"punch": false}"#,
        0x32,
        r#"right("node.relay.connect"); right("echo");"#,
        None,
    )
    .await;
    let c1 = dial_over_relay(&a.n, &ts[0].n, &ra).await;
    let c2 = dial_over_relay(&a.n, &ts[1].n, &ra).await;
    for (i, t) in ts.iter().enumerate() {
        assert_eq!(
            node_call(
                &a.n,
                &t.n.peer_id,
                "echo",
                vec![Value::Int(i as i128)],
                &ConnectOptions::default()
            )
            .await
            .unwrap(),
            Value::Int(i as i128)
        );
    }
    // one connection to the relay for both; a dial before the reservation held may leave
    // one being drained
    let live =
        |n: &RunningNode, p: &PeerId| node_conns(n, p).iter().filter(|c| !rpc_draining(c)).count();
    assert_eq!(live(&r.n, &a.n.peer_id), 1);
    assert_eq!(live(&a.n, &r.n.peer_id), 1);
    // the inner ones end: the connection to the relay, opened for them, closes too
    close_rpc(&c1);
    close_rpc(&c2);
    let rid = r.n.peer_id.clone();
    eventually("the connection to the relay closes", || {
        node_conns(&a.n, &rid).is_empty()
    })
    .await;
}

#[tokio::test]
async fn dialed_connection_stays_open_in_closed_mode() {
    // B holds no tokens and does not let A in before its first message (1 s); A sends
    // `$manifest` right after the handshake (VM21). A also polls the revocations at once,
    // so the check holds also without VM21 here
    let b = node(
        "closed-b",
        r#", "limits": {"datalogTimeMs": 1000, "admissionS": 1}"#,
        2,
        "",
        None,
    )
    .await;
    let a = node(
        "closed-a",
        r#", "nat": false"#,
        3,
        r#"right("echo");"#,
        None,
    )
    .await;
    let c = node_dial(&a.n, &b.n.peer_id, &[addr_of(&b.n)])
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert!(
        !rpc_closed(&c),
        "closed after the admission deadline of 1 s"
    );
    assert_eq!(
        node_call(
            &a.n,
            &b.n.peer_id,
            "echo",
            vec![text("late")],
            &ConnectOptions::default()
        )
        .await
        .unwrap(),
        text("late")
    );
}

#[tokio::test]
async fn over_a_relay_one_place_is_enough() {
    let (_r, ts, ra) = relayed_setup("place", &[0x31]).await;
    let code = r#"right("node.relay.connect"); right("echo");"#;
    let other = node("place-o", r#", "connect": false"#, 0x34, code, None).await;
    dial_over_relay(&other.n, &ts[0].n, &ra).await; // the reservation holds
    let one = r#", "connect": false, "limits": {"datalogTimeMs": 1000, "dials": 1}"#;
    let a = node("place-a", one, 0x32, code, None).await;
    let o = ConnectOptions {
        addrs: vec![ra],
        ..Default::default()
    };
    // dialing the relay takes no place of its own (VM17)
    let c = node_connect(&a.n, &ts[0].n.peer_id, &o).await.unwrap();
    assert!(rpc_relayed(&c));
}

/// An own dial to a relay needs no place once an attempt over the relay waits for it (4f.9, finding 5).
#[tokio::test]
async fn dial_to_a_relay_needs_no_place_once_awaited() {
    let (r, ts, ra) = relayed_setup("awaited", &[0x31]).await;
    let code = r#"right("node.relay.connect"); right("echo");"#;
    let other = node("awaited-o", r#", "connect": false"#, 0x34, code, None).await;
    dial_over_relay(&other.n, &ts[0].n, &ra).await; // the reservation holds
    let one = r#", "connect": false, "limits": {"datalogTimeMs": 1000, "dials": 1}"#;
    let a = node("awaited-a", one, 0x32, code, None).await;
    // somebody who never answers has the only place; then the way over the relay waits for it, then the
    // dial to the relay
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = ln.local_addr().unwrap().port();
    let silent = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    let connect = async |peer: &PeerId, addr: Vec<u8>, after: u64| {
        tokio::time::sleep(Duration::from_millis(after)).await;
        let o = ConnectOptions {
            addrs: vec![addr],
            ..Default::default()
        };
        node_connect(&a.n, peer, &o).await
    };
    let (nobody, relay) = (id(50), addr_of(&r.n));
    let (_, over, own, start) = tokio::join!(
        connect(&nobody, silent, 0),
        connect(&ts[0].n.peer_id, ra.clone(), 300),
        connect(&r.n.peer_id, relay, 400),
        async {
            let (s, _) = ln.accept().await.unwrap();
            tokio::time::sleep(Duration::from_millis(600)).await;
            drop(s);
            std::time::Instant::now()
        }
    );
    assert!(rpc_relayed(&over.unwrap()));
    assert!(!rpc_closed(&own.unwrap()));
    assert!(
        start.elapsed() < Duration::from_secs(10),
        "only at the deadline"
    );
    assert_eq!(node_conns(&a.n, &r.n.peer_id).len(), 1);
}

/// `node.nat.punch` only with a TCP address to listen on (12.4, P1).
#[tokio::test]
async fn punch_only_with_a_listener() {
    let code = r#"right("echo");"#;
    let a = node("punch-a", "", 0x35, code, None).await;
    let b = node("punch-b", r#", "listen": []"#, 0x36, code, None).await;
    let out = node_dial(&b.n, &a.n.peer_id, &[addr_of(&a.n)])
        .await
        .unwrap();
    // admitted on both sides
    let v = invoke_name(&out, "echo", vec![text("x")]).await.unwrap();
    assert_eq!(v, text("x"));
    let inn = node_connect(&a.n, &b.n.peer_id, &ConnectOptions::default())
        .await
        .unwrap();
    for (c, want) in [(&out, true), (&inn, false)] {
        let m = remote_manifest(c).await.unwrap();
        let offers = |name: &str| m.iter().any(|x| x.name == name);
        assert!(offers("node.nat.observed"));
        assert_eq!(offers("node.nat.punch"), want);
        assert_eq!(offers("node.nat.sync"), want);
    }
}

static CLOSING_SEED: [u8; 32] = [9; 32];

/// Settings of `closing_node` and `losing_node`: seed byte 9, no access control.
fn closing_config() -> NodeConfig {
    NodeConfig {
        handshake: HandshakeConfig {
            profile: Profile::Classic,
            app_key: "test",
            net: None,
            seed: &CLOSING_SEED,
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
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(RpcConfig::default),
        on_conn: None,
    }
}

/// Says `$goaway` at once on the first `closing` connections; counts them and the calls that ran.
async fn closing_node(closing: usize) -> (Vec<u8>, Arc<AtomicUsize>, Arc<AtomicUsize>) {
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = ln.local_addr().unwrap().port();
    let (count, ran) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (seen, r) = (count.clone(), ran.clone());
    let service = create_service(vec![ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(move |c: Call| {
            r.fetch_add(1, Ordering::SeqCst);
            async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) }
        }),
    }])
    .unwrap();
    let cfg = NodeConfig {
        on_conn: Some(Arc::new(move |c| {
            if seen.fetch_add(1, Ordering::SeqCst) < closing {
                goaway_rpc(&c, GOAWAY_DUPLICATE, DEFAULT_DRAIN_GRACE, None);
            }
        })),
        ..closing_config()
    };
    tokio::spawn(serve_listener(ln, service, cfg));
    let addr = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    (addr, count, ran)
}

/// `node_call` repeats after 421 until a connection stays (QU4zzj).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn node_call_repeats_until_a_connection_stays() {
    let (addr, count, ran) = closing_node(3).await;
    let a = node("421-stays", "", 1, "", None).await;
    let o = ConnectOptions {
        addrs: vec![addr],
        timeout: None,
    };
    let v = node_call(&a.n, &id(9), "echo", vec![text("x")], &o).await;
    assert_eq!(v.unwrap(), text("x"));
    let got = (count.load(Ordering::SeqCst), ran.load(Ordering::SeqCst));
    assert_eq!(got, (4, 1), "three connections that close, one that stays");
}

/// `node_call` ends with 421 once the deadline has passed, with pauses in between (QU4zzj).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn node_call_ends_with_421_after_the_deadline() {
    let (addr, count, ran) = closing_node(usize::MAX).await;
    let a = node("421-ends", "", 1, "", None).await;
    let o = ConnectOptions {
        addrs: vec![addr],
        timeout: Some(Duration::from_millis(1500)),
    };
    let start = std::time::Instant::now();
    let r = node_call(&a.n, &id(9), "echo", vec![text("x")], &o).await;
    assert_eq!(r.unwrap_err().code, CODE_GOING_AWAY);
    let took = start.elapsed().as_millis();
    assert!((1400..5000).contains(&took), "after {took} ms");
    let n = count.load(Ordering::SeqCst);
    assert!((4..=6).contains(&n), "{n} connections");
    assert_eq!(ran.load(Ordering::SeqCst), 0);
}

/// Closing connections that still count for `connectionsPerPeer` do not end the repeating (9.2).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn node_call_repeats_beyond_the_own_limit() {
    let (addr, _, ran) = closing_node(3).await;
    let limits = r#", "limits": {"datalogTimeMs": 1000, "connectionsPerPeer": 1}"#;
    let a = node("421-limit", limits, 1, "", None).await;
    let o = ConnectOptions {
        addrs: vec![addr],
        timeout: None,
    };
    let v = node_call(&a.n, &id(9), "echo", vec![text("x")], &o).await;
    assert_eq!(v.unwrap(), text("x"));
    assert_eq!(ran.load(Ordering::SeqCst), 1);
}

/// Seed byte 9: `safe` (idempotent) and `once`; the first `losing` runs of them cut the connection. With
/// "deaf" every connection ends before it answers anything, as for a caller that is not let in; then
/// the counter counts the connections. With "wrong" its answer to `$manifest` is wrong, which costs
/// whoever asks the connection.
async fn losing_node(losing: usize, how: &'static str) -> (Vec<u8>, Arc<AtomicUsize>) {
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = ln.local_addr().unwrap().port();
    let ran = Arc::new(AtomicUsize::new(0));
    let last: Arc<Mutex<Option<RpcConn>>> = Arc::default();
    let method = |name: &str, id: u64, describe: Option<Value>| {
        let (r, l) = (ran.clone(), last.clone());
        ServiceMethod {
            name: name.into(),
            id,
            describe,
            handler: handler(move |c: Call| {
                if r.fetch_add(1, Ordering::SeqCst) < losing {
                    close_rpc(l.lock().unwrap().as_ref().unwrap());
                }
                async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) }
            }),
        }
    };
    let idempotent = Value::Map(vec![(text("idempotent"), Value::Bool(true))]);
    let mut service = create_service(vec![
        method("safe", 8, Some(idempotent)),
        method("once", 9, None),
    ])
    .unwrap();
    if how == "wrong" {
        Arc::get_mut(&mut service).unwrap().manifest_bytes = vec![0x80];
    }
    let conns = ran.clone();
    let cfg = NodeConfig {
        on_conn: Some(Arc::new(move |c| {
            if how == "deaf" {
                conns.fetch_add(1, Ordering::SeqCst);
                close_rpc(&c);
            }
            *last.lock().unwrap() = Some(c);
        })),
        ..closing_config()
    };
    tokio::spawn(serve_listener(ln, service, cfg));
    let addr = parse_multiaddr(&format!("/ip4/127.0.0.1/tcp/{port}")).unwrap();
    (addr, ran)
}

/// `node_call` repeats after 502 once, and only an idempotent method (VM16).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn node_call_repeats_idempotent_after_502() {
    let call = async |a: &Node, addr: &[u8], name: &str| {
        let o = ConnectOptions {
            addrs: vec![addr.to_vec()],
            timeout: None,
        };
        let r = node_call(&a.n, &id(9), name, vec![text("x")], &o).await;
        r.map_err(|e| e.code)
    };
    let (addr, ran) = losing_node(1, "").await;
    let a = node("502-safe", "", 1, "", None).await;
    assert_eq!(call(&a, &addr, "safe").await, Ok(text("x")));
    assert_eq!(ran.load(Ordering::SeqCst), 2);
    let (addr, ran) = losing_node(1, "").await;
    let a = node("502-once", "", 2, "", None).await;
    assert_eq!(call(&a, &addr, "once").await, Err(CODE_CONNECTION_LOST));
    assert_eq!(ran.load(Ordering::SeqCst), 1);
    // the second connection is lost too
    let (addr, ran) = losing_node(usize::MAX, "").await;
    let a = node("502-twice", "", 3, "", None).await;
    assert_eq!(call(&a, &addr, "safe").await, Err(CODE_CONNECTION_LOST));
    assert_eq!(ran.load(Ordering::SeqCst), 2);
    // no answer before the loss: the peer never let this side in (8.10)
    let (addr, conns) = losing_node(0, "deaf").await;
    let a = node("502-deaf", "", 4, "", None).await;
    assert_eq!(call(&a, &addr, "safe").await, Err(CODE_CONNECTION_LOST));
    assert_eq!(conns.load(Ordering::SeqCst), 1);
}

/// A node asks for the manifest of a peer once, not once per connection (VM23).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn manifest_once_per_node() {
    let a = node("manifest-once", "", 1, "", None).await;
    let cases = [
        (0, "", 1),
        (0, "wrong", 1),
        // the first call of a connection is lost: repeated, though nothing has come over it before (VM16)
        (1, "wrong", 2),
    ];
    for (losing, how, want) in cases {
        let (addr, ran) = losing_node(losing, how).await;
        let o = ConnectOptions {
            addrs: vec![addr],
            timeout: None,
        };
        let r = node_call(&a.n, &id(9), "safe", vec![text("x")], &o).await;
        assert_eq!(r.map_err(|e| e.code), Ok(text("x")), "{losing} {how}");
        assert_eq!(ran.load(Ordering::SeqCst), want, "{losing} {how}");
        let c = node_connect(&a.n, &id(9), &o).await.unwrap();
        close_rpc(&c);
        rpc_done(&c).await;
    }
}
