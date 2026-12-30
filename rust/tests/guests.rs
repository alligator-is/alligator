//! Guests at a relay (PLANUNG 68.9, RF1–RF8; the same cases in js/src/guests.test.ts and
//! go/guests_test.go): the switch, what a guest may do, its limits, the reasons a caller learns,
//! and that wrong codes over a relay do not lock out a valid one. The places for guests:
//! `src/guests.rs`.

use alligator::run::{RunOptions, RunningNode, accept_invite, close_node, run_node};
use alligator::*;
use biscuit_auth::{Algorithm, Biscuit, PrivateKey};
use ed25519_dalek::SigningKey;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn seed(b: u8) -> &'static [u8; 32] {
    Box::leak(Box::new([b; 32]))
}

fn peer(b: u8) -> &'static PeerId {
    let id = create_identity(&[b; 32], Profile::Classic).unwrap();
    Box::leak(Box::new(id.peer_id))
}

/// A token of the root with this seed; the nodes here trust only root 7.
fn token(holder: u8, code: &str, root: u8) -> TokenBundle {
    let h: String = peer(holder).0.iter().map(|b| format!("{b:02x}")).collect();
    let key = PrivateKey::from_bytes(&[root; 32], Algorithm::Ed25519).unwrap();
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

fn echo() -> ServiceMethod {
    ServiceMethod {
        name: "echo".into(),
        id: 8,
        describe: None,
        handler: handler(
            |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) },
        ),
    }
}

/// A node folder with 1 s until the admission deadline; `held`: rights of the token it holds.
fn node_dir(name: &str, b: u8, extra: &str, held: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "alligator-guests-{name}-{b}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    if !held.is_empty() {
        save_held(&held_dir(&dir.join("node.json")), &token(b, held, 7)).unwrap();
    }
    std::fs::write(dir.join("node.seed"), format!("{b:02x}").repeat(32) + "\n").unwrap();
    std::fs::write(
        dir.join("access.datalog"),
        "group_right(\"chat\", \"echo\");\n",
    )
    .unwrap();
    let mut root = vec![0xed, 0x01];
    root.extend(SigningKey::from_bytes(&[7; 32]).verifying_key().as_bytes());
    let root = root_id_text(&root);
    std::fs::write(
        dir.join("node.json"),
        format!(
            r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "roots": ["{root}"], "access": "access.datalog", "limits": {{"datalogTimeMs": 1000, "admissionS": 1}}{extra}}}"#
        ),
    )
    .unwrap();
    dir
}

async fn run(dir: &Path) -> RunningNode {
    let o = RunOptions {
        methods: vec![echo()],
        ..RunOptions::default()
    };
    run_node(&dir.join("node.json"), o).await.unwrap()
}

const GUESTS: &str = r#", "relay": {"serve": true, "guests": true}"#;

fn hs(b: u8, remote: Option<&'static PeerId>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: seed(b),
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

/// Connects to the relay (seed 20) with the tokens given; none = a stranger.
async fn dial(addr: &str, b: u8, tokens: Vec<TokenBundle>) -> RpcConn {
    let hello = Hello {
        token_refs: token_refs_of(&tokens),
        ..Hello::default()
    };
    let sc = connect_hello(addr, &hs(b, Some(peer(20))), &hello)
        .await
        .unwrap();
    let cfg = RpcConfig {
        tokens,
        ..RpcConfig::default()
    };
    serve_rpc(sc, None, cfg)
}

/// The target (seed 0x31) serves `echo` and holds a reservation at the relay.
async fn target(addr: &str) {
    let node = start_node(
        create_service(vec![echo()]).unwrap(),
        NodeConfig {
            handshake: hs(0x31, None),
            accept: AcceptOptions {
                timeout: Duration::from_secs(10),
                failure_delay: Duration::ZERO,
            },
            hello: Hello::default(),
            limits: DEFAULT_LIMITS,
            rpc: Arc::new(RpcConfig::default),
            on_conn: None,
        },
    );
    let rights = r#"right("node.relay.reserve"); right("node.relay.accept");"#;
    let c = dial(addr, 0x31, vec![token(0x31, rights, 7)]).await;
    let reserved = Arc::new(tokio::sync::Notify::new());
    let on_reserved = reserved.clone();
    relay_listen(c, node, Some(Box::new(move || on_reserved.notify_one())));
    reserved.notified().await;
}

/// Connects to the target over the relay; its calls go to the target.
async fn through(relay: &RpcConn, b: u8) -> RpcConn {
    let sc = relay_connect(relay, &hs(b, Some(peer(0x31))), &Hello::default())
        .await
        .unwrap();
    serve_rpc(sc, None, RpcConfig::default())
}

fn text_of<T>(r: Result<T, CallError>) -> String {
    match r {
        Ok(_) => "ok".into(),
        Err(e) => match e.message {
            Some(m) => format!("{} {m}", e.code),
            None => e.code.to_string(),
        },
    }
}

async fn echoes(c: &RpcConn, v: Value) -> String {
    let r = invoke_name(c, "echo", vec![v.clone()]).await;
    assert!(r.as_ref().map_or(true, |got| *got == v));
    text_of(r)
}

/// Opens a stream by ID and gives how it ended.
async fn stream_text(c: &RpcConn, method: u64, kind: u8, args: Vec<Value>) -> String {
    let r = match open_stream(c, method, kind, args).await {
        Ok(s) => stream_recv(&s).await,
        Err(e) => Err(e),
    };
    text_of(r)
}

#[tokio::test]
async fn guest_through_the_relay() {
    let dir = node_dir("through", 20, GUESTS, "");
    let r = run(&dir).await;
    target(&r.addresses[0]).await;
    // a stranger, and one whose token the relay does not know
    let unknown = token(33, r#"right("node.relay.connect");"#, 8);
    for (b, tokens) in [(32, vec![]), (33, vec![unknown])] {
        let c = dial(&r.addresses[0], b, tokens).await;
        assert!(takes_guests(&c), "the relay says so in its HELLO");
        let own = ask_observed(&c).await;
        assert!(
            matches!(own, Ok(Value::Bytes(_))),
            "its own address, for hole punching"
        );
        let inner = through(&c, b).await;
        // the admission deadline (1 s) rests while the connection runs (8.10)
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(echoes(&inner, Value::Text("hi".into())).await, "ok");
        // everything else waits for an admission that never comes
        let one = vec![Value::Int(1)];
        let rest = async {
            tokio::join!(
                async { text_of(invoke_name(&c, "admin.status", vec![]).await) },
                stream_text(&c, RELAY_RESERVE_ID, KIND_OUTPUT, vec![]),
                stream_text(&c, RELAY_ACCEPT_ID, KIND_DUPLEX, one),
            )
        };
        let end = async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            close_rpc(&inner);
        };
        let ((a, b, c), ()) = tokio::join!(rest, end);
        assert_eq!(
            [a, b, c],
            ["502", "502", "502"],
            "closed after the rest of the deadline"
        );
    }
    close_node(&r);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn guest_in_open_mode() {
    let extra = format!(r#", "mode": "open"{GUESTS}"#);
    let dir = node_dir("open", 20, &extra, "");
    let r = run(&dir).await;
    target(&r.addresses[0]).await;
    let c = dial(&r.addresses[0], 32, vec![]).await;
    let inner = through(&c, 32).await;
    assert_eq!(echoes(&inner, Value::Text("hi".into())).await, "ok");
    let got = stream_text(&c, RELAY_RESERVE_ID, KIND_OUTPUT, vec![]).await;
    assert_eq!(got, "403", "reserving needs a right");
    let nobody = || vec![Value::Bytes(peer(99).0.clone())];
    // a peer with the right is no guest: more attempts than a guest has in a minute
    let right = token(33, r#"right("node.relay.connect");"#, 7);
    let own = dial(&r.addresses[0], 33, vec![right]).await;
    for _ in 0..GUEST_LIMITS.per_minute + 2 {
        let got = stream_text(&own, RELAY_CONNECT_ID, KIND_DUPLEX, nobody()).await;
        assert_eq!(got, "503 no reservation");
    }
    // the stranger has used one attempt; every further one counts, also without a reservation
    // (RF8)
    for i in 1..=GUEST_LIMITS.per_minute {
        let got = stream_text(&c, RELAY_CONNECT_ID, KIND_DUPLEX, nobody()).await;
        let want = match i < GUEST_LIMITS.per_minute {
            true => "503 no reservation",
            false => "429 guests",
        };
        assert_eq!(got, want, "attempt {i}");
    }
    let r2 = relay_connect(&c, &hs(32, Some(peer(0x31))), &Hello::default()).await;
    assert_eq!(r2.err(), Some(TransportError::Relay(RelayRefusal::Busy)));
    close_node(&r);
    let _ = std::fs::remove_dir_all(dir);
}

type End = std::pin::Pin<Box<dyn Future<Output = Result<Value, CallError>> + Send>>;

/// A relay with its own limits for guests; gives its address.
async fn limited_relay(dir: &Path, limits: GuestLimits) -> (String, tokio::task::JoinHandle<()>) {
    let loaded = load_node_config(&dir.join("node.json")).unwrap();
    let n = Arc::new(node_from_config(&loaded, now_ms()).unwrap());
    let svc = create_service_with(relay_methods_with(limits), &[RELAY_CONNECT_ID]).unwrap();
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let n2 = n.clone();
    let cfg = NodeConfig {
        handshake: n.handshake,
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello {
            features: FEATURE_GUESTS,
            ..Hello::default()
        },
        limits: n.limits,
        rpc: Arc::new(move || node_rpc_config(&n2)),
        on_conn: None,
    };
    let relay = tokio::spawn(async move {
        let _ = serve_listener(ln, svc, cfg).await;
    });
    (addr, relay)
}

/// The call for the next connection may overtake the end of the last one, as in profile pq after fetching the
/// static key (PLANUNG CI40): the relay waits a moment for the place, and only then refuses.
#[tokio::test]
async fn place_of_a_guest_becomes_free() {
    let dir = node_dir("place", 20, "", "");
    let limits = GuestLimits {
        per_source: 1,
        ..GUEST_LIMITS
    };
    let (addr, relay) = limited_relay(&dir, limits).await;
    target(&addr).await;
    let c = dial(&addr, 32, vec![]).await;
    let first = through(&c, 32).await;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        close_rpc(&first);
    });
    let second = through(&c, 32).await;
    assert_eq!(echoes(&second, Value::Text("hi".into())).await, "ok");
    let start = Instant::now();
    let refused = relay_connect(&c, &hs(32, Some(peer(0x31))), &Hello::default()).await;
    let busy = Some(TransportError::Relay(RelayRefusal::Busy));
    assert_eq!(refused.err(), busy, "the place is taken");
    let took = start.elapsed();
    assert!(
        took >= Duration::from_millis(500) && took < Duration::from_millis(3500),
        "{took:?}"
    );
    relay.abort();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn limits_of_a_guest_connection() {
    let dir = node_dir("limits", 20, "", "");
    let limits = GuestLimits {
        bytes: 60_000,
        time: Duration::from_millis(1500),
        ..GUEST_LIMITS
    };
    let (addr, relay) = limited_relay(&dir, limits).await;
    target(&addr).await;
    let c = dial(&addr, 32, vec![]).await;
    // a connection to the target, and how the relay ends it
    let through = async || {
        let args = vec![Value::Bytes(peer(0x31).0.clone())];
        let s = open_stream(&c, RELAY_CONNECT_ID, KIND_DUPLEX, args)
            .await
            .unwrap();
        let end: End = Box::pin(stream_end(&s));
        let s = Mutex::new(Some(s));
        let sc = connect_hello_with(
            || std::future::ready(Ok((relay_stream(s.lock().unwrap().take().unwrap()), None))),
            &hs(32, Some(peer(0x31))),
            &Hello::default(),
        )
        .await
        .unwrap();
        (serve_rpc(sc, None, RpcConfig::default()), end)
    };
    let big = Value::Bytes(vec![1; 20_000]);
    let (inner, end) = through().await;
    let got = echoes(&inner, big.clone()).await;
    assert_eq!(got, "ok", "within the limit, both directions together");
    assert_ne!(echoes(&inner, big).await, "ok");
    assert_eq!(text_of(end.await), "429 guest limit", "bytes");
    let start = Instant::now();
    let (_inner, end) = through().await;
    assert_eq!(text_of(end.await), "429 guest limit", "time");
    let took = start.elapsed();
    assert!(
        took > Duration::from_secs(1) && took < Duration::from_secs(4),
        "{took:?}"
    );
    relay.abort();
    let _ = std::fs::remove_dir_all(dir);
}

/// Connects over a relay that lets `item` through from the target at once and ends the call with
/// `not accepted` after this time; gives the error and how long it took.
async fn late_relay(item: Option<Vec<u8>>, after: Duration) -> (Option<TransportError>, Duration) {
    let open = Arc::new(()); // one more while a call runs at the relay
    let open2 = open.clone();
    let connect = ServiceMethod {
        name: "node.relay.connect".into(),
        id: RELAY_CONNECT_ID,
        describe: None,
        handler: stream_handler(KIND_DUPLEX, move |_: Call, _i: Input, o: Output| {
            let (item, open) = (item.clone(), open2.clone());
            async move {
                let _open = open;
                if let Some(b) = item {
                    output_send(&o, Value::Bytes(b)).await?;
                }
                tokio::time::sleep(after).await;
                Err(call_error(CODE_UNREACHABLE, Some("not accepted")))
            }
        }),
    };
    let (a, b) = tokio::io::duplex(64 * 1024);
    let a = Mutex::new(Some(a));
    let (caller, relay) = (hs(32, Some(peer(20))), hs(20, None));
    let guests = Hello {
        features: FEATURE_GUESTS,
        ..Hello::default()
    };
    let (own, opts) = (Hello::default(), AcceptOptions::default());
    let (c, r) = tokio::join!(
        connect_hello_with(
            || {
                let a: BoxStream = Box::new(a.lock().unwrap().take().unwrap());
                std::future::ready(Ok((a, None)))
            },
            &caller,
            &own,
        ),
        accept_hello_stream(Box::new(b), None, &relay, &opts, &guests, |_| Ok(())),
    );
    let svc = create_service(vec![connect]).unwrap();
    let _r = serve_rpc(r.unwrap(), Some(svc), RpcConfig::default());
    let c = serve_rpc(c.unwrap(), None, RpcConfig::default());
    let start = tokio::time::Instant::now();
    let r = relay_connect(&c, &hs(32, Some(peer(0x31))), &Hello::default()).await;
    let took = start.elapsed();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(Arc::strong_count(&open), 2, "the call does not stay open");
    (r.err(), took)
}

// The relay gives the target as long as a handshake may take, so its reason comes just after the
// own deadline (RF6). The clock of tokio jumps on when all wait; nothing really takes long.
#[tokio::test(start_paused = true)]
async fn late_reason_of_a_relay() {
    let ms = Duration::from_millis;
    let absent = TransportError::Relay(RelayRefusal::Absent);
    let nonsense = Some(vec![0, 1, 255]);
    for (what, item, after, want, took) in [
        ("in time", None, ms(9_000), &absent, ms(9_000)),
        ("just after", None, ms(10_300), &absent, ms(10_300)),
        (
            "not at all",
            None,
            ms(3_600_000),
            &TransportError::Handshake,
            ms(10_500),
        ),
        (
            "the target did answer",
            nonsense,
            ms(300),
            &TransportError::Handshake,
            ms(0),
        ),
    ] {
        let (e, t) = late_relay(item, after).await;
        assert_eq!(e.as_ref(), Some(want), "{what}");
        // the timers count in whole milliseconds
        assert!(t >= took && t < took + ms(20), "{what}: {t:?}");
    }
}

fn invite_config() -> InviteConfig {
    InviteConfig {
        groups: vec!["chat".into()],
        confirm: false,
    }
}

fn new_invite(dir: &Path, to: &PeerId, addr: &str, uses: Option<u64>) -> String {
    let cfg = invite_config();
    let host = InviteHost {
        dir,
        config: Some(&cfg),
        peer_id: &to.0,
        app_key: "test",
    };
    let c = InviteCreate {
        groups: vec!["chat".into()],
        uses,
        ..InviteCreate::default()
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();
    let addrs = [parse_multiaddr(addr).unwrap()];
    create_invite(&host, &addrs, &c, now.as_secs(), None)
        .unwrap()
        .1
}

const INVITE: &str = r#", "invite": {"groups": ["chat"]}"#;

#[tokio::test]
async fn redeem_over_a_relay() {
    for guests in [true, false] {
        let relay = format!(r#", "relay": {{"serve": true, "guests": {guests}}}"#);
        let name = format!("redeem-{guests}");
        let r_dir = node_dir(&name, 20, &relay, "");
        let r = run(&r_dir).await;
        let port = r.addresses[0].rsplit(':').next().unwrap();
        let relay = format!(
            "/ip4/127.0.0.1/tcp/{port}/alg-relay/{}",
            peer_id_text(&r.peer_id)
        );
        let extra = format!(r#", "relay": {{"use": ["{relay}"]}}{INVITE}"#);
        let rights = r#"right("node.relay.reserve"); right("node.relay.accept");"#;
        let a_dir = node_dir(&name, 21, &extra, rights);
        let a = run(&a_dir).await;
        // without hole punching: a direct connection would soon replace the one over the relay (421)
        let b_dir = node_dir(&name, 22, r#", "connect": {"punch": false}"#, "");
        let b = run(&b_dir).await;
        let accept = async |to: &PeerId| {
            accept_invite(&b, &new_invite(&a_dir, to, &relay, None), None).await
        };
        let absent = format!("503 {}", RelayRefusal::Absent);
        // the second time within the waiting time after the first (VM8): the same reason (RF17)
        if guests {
            for at in ["dialed", "waiting"] {
                let got = text_of(accept(peer(40)).await);
                assert_eq!(got, absent, "nobody with this peer ID is there, {at}");
            }
            let mut wait = Duration::from_millis(1250);
            let got = loop {
                // until A holds its reservation
                match accept(&a.peer_id).await {
                    Ok(got) => break got,
                    e => assert_eq!(text_of(e), absent),
                }
                assert!(wait < Duration::from_secs(10), "A holds no reservation");
                // the waiting time after a failed setup is 1, 2, 4 … s, ±20 % (VM8)
                tokio::time::sleep(wait).await;
                wait *= 2;
            };
            assert_eq!(echoes(&got.conn, Value::Text("hi".into())).await, "ok");
        } else {
            for at in ["dialed", "waiting"] {
                let got = text_of(accept(&a.peer_id).await);
                assert_eq!(got, format!("503 {}", RelayRefusal::Guests), "{at}");
            }
        }
        for n in [&b, &a, &r] {
            close_node(n);
        }
        for d in [r_dir, a_dir, b_dir] {
            let _ = std::fs::remove_dir_all(d);
        }
    }
}

// Wrong codes lock out no valid one, and a relay has its own share (RF5, IW7).
#[tokio::test]
async fn brake_over_a_relay() {
    let dir = node_dir("brake", 1, INVITE, "");
    let loaded = load_node_config(&dir.join("node.json")).unwrap();
    let n = node_from_config(&loaded, now_ms()).unwrap();
    let hook = create_invite_hook(&n);
    let code = |uses: Option<u64>| {
        let text = new_invite(&dir, &n.identity.peer_id, "/ip4/127.0.0.1/tcp/1", uses);
        parse_invite(&text).unwrap().code
    };
    let mut wrong = {
        let mut n = 0u8;
        move || {
            n += 1;
            vec![n; INVITE_CODE_LEN]
        }
    };
    let redeem = async |from: &str, code: &[u8], by: u8| {
        text_of(
            hook(InviteQuery {
                peer: peer(by).clone(),
                from: from.into(),
                args: vec![Value::Bytes(code.to_vec())],
            })
            .await,
        )
    };
    let refused = format!("403 {INVITE_REFUSED}");
    let braked = format!("429 {INVITE_TOO_MANY}");
    let used = code(None);
    assert_eq!(redeem("relay:r1", &used, 3).await, "ok");
    for from in ["relay:r1", "192.0.2.1"] {
        for _ in 0..INVITE_FAILURES {
            assert_eq!(redeem(from, &wrong(), 3).await, refused);
        }
        let got = redeem(from, &wrong(), 3).await;
        assert_eq!(got, braked, "the sixth wrong one");
    }
    let got = redeem("relay:r1", &used, 4).await;
    assert_eq!(got, braked, "a used code of another peer counts as wrong");
    let got = redeem("relay:r1", &used, 3).await;
    assert_eq!(got, "ok", "the same peer gets its token again");
    let got = redeem("relay:r1", &code(None), 4).await;
    assert_eq!(got, "ok", "a valid one goes through");
    let got = redeem("192.0.2.1", &code(None), 4).await;
    assert_eq!(got, "ok", "nor for an address: others are behind it, too");
    // attempts per minute: one relay uses up neither the share of another nor that of the node
    let many = code(Some(3));
    for _ in 0..INVITE_PER_MINUTE {
        assert_eq!(redeem("relay:r2", &many, 3).await, "ok");
    }
    assert_eq!(redeem("relay:r2", &many, 3).await, braked);
    assert_eq!(redeem("relay:r3", &many, 3).await, "ok");
    assert_eq!(redeem("192.0.2.2", &many, 3).await, "ok");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn guests_keep_the_id_of_observed() {
    let dir = node_dir("id59", 20, GUESTS, "");
    let o = RunOptions {
        methods: vec![ServiceMethod { id: 59, ..echo() }],
        ..RunOptions::default()
    };
    let e = run_node(&dir.join("node.json"), o).await.err().unwrap();
    assert!(e.contains("ID 59 belongs to node.nat.observed"), "{e}");
    let _ = std::fs::remove_dir_all(dir);
}
