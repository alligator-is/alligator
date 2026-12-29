//! What one peer, one holder and one relay may take at most (SPEC 9.2, 12.3, PLANUNG RL2 to RL7). The same cases
//! as in js/src/relay-limits.test.ts and go/relay_limits_test.go; those that need no connection stand next to the
//! code (guests.rs, limits.rs, relay.rs, quic_punch.rs).

use alligator::callstate::STREAM_WINDOW;
use alligator::relay::*;
use alligator::run::{RunOptions, close_node, run_node};
use alligator::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

fn id(b: u8) -> PeerId {
    create_identity(&[b; 32], Profile::Classic).unwrap().peer_id
}

fn hs(seed: u8, remote: Option<u8>) -> HandshakeConfig<'static> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed: Box::leak(Box::new([seed; 32])),
        remote: remote.map(|b| &*Box::leak(Box::new(id(b)))),
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

fn config(seed: u8, limits: Limits, timeout: Duration) -> NodeConfig {
    NodeConfig {
        handshake: hs(seed, None),
        accept: AcceptOptions {
            timeout,
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits,
        rpc: Arc::new(RpcConfig::default),
        on_conn: None,
    }
}

fn echo() -> Arc<Service> {
    let echo = |c: Call| async move { Ok(c.args.into_iter().next().unwrap_or(Value::Null)) };
    let method = ServiceMethod {
        name: "echo".into(),
        id: 8,
        handler: handler(echo),
        describe: None,
    };
    create_service(vec![method]).unwrap()
}

/// A node (seed 20) with these methods; gives its address.
async fn serve(methods: Vec<ServiceMethod>) -> String {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let limits = Limits {
        handshake_rate: 100,
        ..DEFAULT_LIMITS
    };
    let cfg = config(20, limits, Duration::from_secs(10));
    tokio::spawn(serve_listener(ln, create_service(methods).unwrap(), cfg));
    addr
}

async fn dial(addr: &str, seed: u8) -> RpcConn {
    let sc = connect_hello(addr, &hs(seed, Some(20)), &Hello::default()).await;
    serve_rpc(sc.unwrap(), None, RpcConfig::default())
}

/// The target (seed 31) serves echo and holds a reservation at the relay; `handshakes`: its places for them,
/// `timeout`: their time.
async fn target(addr: &str, handshakes: usize, timeout: Duration) -> RpcConn {
    let limits = Limits {
        handshakes,
        ..DEFAULT_LIMITS
    };
    let node = start_node(echo(), config(31, limits, timeout));
    let c = dial(addr, 31).await;
    let reserved = Arc::new(tokio::sync::Notify::new());
    let tell = reserved.clone();
    relay_listen(c.clone(), node, Some(Box::new(move || tell.notify_one())));
    reserved.notified().await;
    c
}

async fn connect(c: &RpcConn) -> Result<Stream, CallError> {
    let args = vec![Value::Bytes(id(31).0)];
    open_stream(c, RELAY_CONNECT_ID, KIND_DUPLEX, args).await
}

/// Reads until the stream ends, and says how.
async fn end_of(s: &Stream) -> String {
    loop {
        match stream_recv(s).await {
            Ok(Some(_)) => {}
            Ok(None) => return "ok".into(),
            Err(e) => return format!("{} {}", e.code, e.message.unwrap_or_default()),
        }
    }
}

/// How a call to the target ends whose caller says nothing.
async fn silent(c: &RpcConn) -> String {
    end_of(&connect(c).await.unwrap()).await
}

/// One peer with silent connections keeps nobody else out (RL3).
#[tokio::test]
async fn silent_connections() {
    let addr = serve(relay_methods()).await;
    let _b = target(&addr, DEFAULT_LIMITS.handshakes, Duration::from_secs(10)).await;
    let attacker = dial(&addr, 32).await;
    let (tx, mut ends) = tokio::sync::mpsc::unbounded_channel();
    for _ in 0..40 {
        let (c, tx) = (attacker.clone(), tx.clone());
        tokio::spawn(async move { tx.send(silent(&c).await) });
    }
    for _ in 0..36 {
        assert_eq!(ends.recv().await.unwrap(), "429 relayed connections");
    }
    let from = Instant::now();
    let honest = dial(&addr, 33).await;
    let sc = relay_connect(&honest, &hs(33, Some(31)), &Hello::default()).await;
    let inner = serve_rpc(sc.unwrap(), None, RpcConfig::default());
    let hi = Value::Text("hi".into());
    assert_eq!(invoke_name(&inner, "echo", vec![hi.clone()]).await, Ok(hi));
    assert!(from.elapsed() < Duration::from_secs(5));
}

/// What the target gives up ends at the relay too, whatever the caller does (RL4).
#[tokio::test]
async fn the_target_gives_up() {
    let addr = serve(relay_methods()).await;
    let _b = target(&addr, DEFAULT_LIMITS.handshakes, Duration::from_millis(300)).await;
    let attacker = dial(&addr, 32).await;
    let end = tokio::time::timeout(Duration::from_secs(5), silent(&attacker)).await;
    assert!(end.is_ok(), "still open");
}

/// A relay that lies: it sends `wishes` at once, never answers `node.relay.accept` and counts its calls.
fn liar(wishes: u64, accepts: Arc<AtomicUsize>) -> Vec<ServiceMethod> {
    let reserve = move |c: Call, _: Input, out: Output| async move {
        for i in 0..=wishes {
            let from = Value::Bytes(c.peer.clone().unwrap().0);
            output_send(&out, Value::Array(vec![Value::Int(i as i128), from])).await?;
        }
        std::future::pending().await
    };
    let accept = move |_: Call, input: Input, out: Output| {
        accepts.fetch_add(1, Ordering::Relaxed);
        async move {
            let _held = (input, out);
            std::future::pending().await
        }
    };
    vec![
        ServiceMethod {
            name: "node.relay.reserve".into(),
            id: RELAY_RESERVE_ID,
            describe: None,
            handler: stream_handler(KIND_OUTPUT, reserve),
        },
        ServiceMethod {
            name: "node.relay.accept".into(),
            id: RELAY_ACCEPT_ID,
            describe: None,
            handler: stream_handler(KIND_DUPLEX, accept),
        },
    ]
}

/// A relay that lies gets no more connections than another one (RL2, RL4).
#[tokio::test]
async fn a_relay_that_lies() {
    let accepts = Arc::new(AtomicUsize::new(0));
    let addr = serve(liar(400, accepts.clone())).await;
    // so many places that none of its connections has to make room for another one
    let c = target(&addr, 1024, Duration::from_secs(30)).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    let first = accepts.load(Ordering::Relaxed);
    assert_eq!(first, RELAY_ACCEPT_RATE as usize, "in the first second");
    tokio::time::sleep(Duration::from_millis(6500)).await;
    let all = accepts.load(Ordering::Relaxed);
    assert_eq!(all, RELAY_ACCEPTS, "at the same time");
    assert!(!rpc_closed(&c));
}

/// A relay that ends every reservation at once is not asked without a pause (RL4).
#[tokio::test]
async fn a_relay_that_ends_every_reservation() {
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    let reserve = move |c: Call, _: Input, out: Output| {
        count.fetch_add(1, Ordering::Relaxed);
        async move {
            let first = vec![Value::Int(0), Value::Bytes(c.peer.unwrap().0)];
            output_send(&out, Value::Array(first)).await?;
            Ok(Value::Null)
        }
    };
    let method = ServiceMethod {
        name: "node.relay.reserve".into(),
        id: RELAY_RESERVE_ID,
        describe: None,
        handler: stream_handler(KIND_OUTPUT, reserve),
    };
    let addr = serve(vec![method]).await;
    let port = addr.rsplit(':').next().unwrap();
    let relay = format!(
        "/ip4/127.0.0.1/tcp/{port}/alg-relay/{}",
        peer_id_text(&id(20))
    );
    let dir = std::env::temp_dir().join(format!("alligator-relay-limits-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("node.seed"), "1f".repeat(32) + "\n").unwrap();
    let json = format!(
        r#"{{"v": 1, "seed": "node.seed", "appKey": "test", "profile": "classic", "listen": ["/ip4/127.0.0.1/tcp/0"], "mdns": false, "local": false, "relay": {{"use": ["{relay}"]}}}}"#
    );
    std::fs::write(dir.join("node.json"), json).unwrap();
    let n = run_node(&dir.join("node.json"), RunOptions::default()).await;
    let n = n.unwrap();
    for _ in 0..200 {
        if asked.load(Ordering::Relaxed) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let times = asked.load(Ordering::Relaxed);
    close_node(&n);
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(times, 1);
}

/// `wishes` connections to the target, four of each caller; gives how each one ends.
async fn wish(addr: &str, wishes: usize) -> tokio::sync::mpsc::UnboundedReceiver<String> {
    let (tx, ends) = tokio::sync::mpsc::unbounded_channel();
    for i in 0..wishes / 4 {
        let c = dial(addr, 100 + i as u8).await;
        for _ in 0..4 {
            let (c, tx) = (c.clone(), tx.clone());
            tokio::spawn(async move { tx.send(silent(&c).await) });
        }
    }
    ends
}

async fn reserve(c: &RpcConn) -> Stream {
    let s = open_stream(c, RELAY_RESERVE_ID, KIND_OUTPUT, vec![]).await;
    s.unwrap()
}

/// A holder that takes no wishes loses its reservation, and they do not pile up (RL5).
#[tokio::test]
async fn a_holder_that_takes_nothing() {
    let addr = serve(relay_methods()).await;
    let holder = dial(&addr, 31).await;
    let held = reserve(&holder).await;
    // the window takes the confirmation and 15 wishes, one more is being sent, 16 wait
    let taken = STREAM_WINDOW as usize + RELAY_WISHES;
    let mut ends = wish(&addr, 48).await;
    for _ in taken..48 {
        assert_eq!(ends.recv().await.unwrap(), "429 relayed connections");
    }
    tokio::time::sleep(RELAY_TAKE + Duration::from_millis(500)).await;
    assert_eq!(end_of(&held).await, "504 wishes not taken");
    let late = dial(&addr, 99).await;
    assert_eq!(silent(&late).await, "503 no reservation");
}

/// A new reservation ends the old one at once, also while that one sends (RL5).
#[tokio::test]
async fn a_new_reservation() {
    let addr = serve(relay_methods()).await;
    let holder = dial(&addr, 31).await;
    let old = reserve(&holder).await;
    let mut ends = wish(&addr, 36).await;
    for _ in 0..4 {
        assert_eq!(ends.recv().await.unwrap(), "429 relayed connections");
    }
    let new = reserve(&holder).await;
    let first = stream_recv(&new).await;
    assert!(matches!(first, Ok(Some(_))), "{first:?}");
    let end = tokio::time::timeout(Duration::from_secs(2), end_of(&old)).await;
    assert_eq!(end.as_deref(), Ok("ok"));
}
