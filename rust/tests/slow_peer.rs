//! A peer that does not take what waits for it (SPEC 6.5, PLANUNG IN2–IN5, IN16): the memory it
//! costs has a limit, it is closed after a while and then really gone, and it stops nobody else.

use alligator::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};

static S1: [u8; 32] = [1; 32];
static S2: [u8; 32] = [2; 32];
const BIG: usize = 60_000;
// More than the buffers of the system take on both sides, some 10 MB under Linux: what is beyond waits
// in the node.
const CALLS: u64 = 1000;
const ITEMS: u64 = 800;

fn hs<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
    HandshakeConfig {
        profile: Profile::Classic,
        app_key: "test",
        seed,
        remote,
        ephemeral: None,
        keys: None,
        kem_random: None,
        net: None,
    }
}

#[derive(Default)]
struct Got {
    notes: AtomicU64,
    sent: AtomicU64,
}

/// big answers with 60 KB, echo, note counts, flood sends ITEMS of 60 KB.
fn service(got: &Arc<Got>) -> Arc<Service> {
    let (notes, sent) = (got.clone(), got.clone());
    let m = |name: &str, id: u64, handler: Handler| ServiceMethod {
        name: name.into(),
        id,
        handler,
        describe: None,
    };
    let flood = move |_c: Call, _i: Input, o: Output| {
        let sent = sent.clone();
        async move {
            while sent.sent.load(Ordering::SeqCst) < ITEMS {
                output_send(&o, Value::Bytes(vec![0; BIG])).await?;
                sent.sent.fetch_add(1, Ordering::SeqCst);
            }
            Ok(Value::Null)
        }
    };
    create_service(vec![
        m(
            "big",
            8,
            handler(|_c: Call| async { Ok(Value::Bytes(vec![0; BIG])) }),
        ),
        m(
            "echo",
            9,
            handler(|c: Call| async move { Ok(c.args[0].clone()) }),
        ),
        m(
            "note",
            10,
            notify_handler(move |_c: Call| {
                notes.notes.fetch_add(1, Ordering::SeqCst);
                async { Ok(Value::Null) }
            }),
        ),
        m("flood", 11, stream_handler(KIND_OUTPUT, flood)),
    ])
    .unwrap()
}

type Rpc = Arc<dyn Fn() -> RpcConfig + Send + Sync>;

async fn start(svc: Arc<Service>, rpc: Rpc) -> (String, mpsc::UnboundedReceiver<RpcConn>) {
    let ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = ln.local_addr().unwrap().to_string();
    let (tx, rx) = mpsc::unbounded_channel();
    let cfg = NodeConfig {
        handshake: hs(&S2, None),
        accept: AcceptOptions {
            timeout: Duration::from_secs(10),
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc,
        on_conn: Some(Arc::new(move |c| _ = tx.send(c))),
    };
    tokio::spawn(serve_listener(ln, svc, cfg));
    (addr, rx)
}

/// A peer that speaks frames by hand and reads only what a test reads.
async fn by_hand(addr: &str) -> SecureConn {
    let id = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    connect_hello(addr, &hs(&S1, Some(&id)), &Hello::default())
        .await
        .unwrap()
}

async fn say(sc: &mut SecureConn, frames: &[Frame]) {
    for f in frames {
        let b = encode_frames(std::slice::from_ref(f)).unwrap();
        send(sc, &b).await.unwrap();
    }
}

fn call_frame(id: u64, method: u64, args: Vec<Value>) -> Frame {
    Frame::Call { id, method, args }
}

/// The items sent and the bytes that wait, once both stay: the buffers of the system still grow for a
/// while, and on a slow computer the node writes for some time before the stream has its turn.
async fn settled(got: &Got, c: &RpcConn) -> (u64, usize) {
    let mut before = None;
    loop {
        let now = (got.sent.load(Ordering::SeqCst), waiting_bytes(c));
        if before == Some(now) {
            return now;
        }
        before = Some(now);
        sleep(Duration::from_millis(300)).await;
    }
}

async fn until(what: &str, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(8);
    while !ok() {
        assert!(Instant::now() < end, "{what}");
        sleep(Duration::from_millis(2)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_peer_never_takes_have_a_limit() {
    // IN2, IN4
    let rpc = || RpcConfig {
        write_timeout: Duration::from_millis(1500),
        idle_timeout: None,
        ping_after: None,
        ..RpcConfig::default()
    };
    let (addr, mut conns) = start(service(&Arc::default()), Arc::new(rpc)).await;
    let mut sc = by_hand(&addr).await;
    let calls = tokio::spawn(async move {
        for i in 0..2000u64 {
            let b = encode_frames(&[call_frame(1 + 2 * i, 8, vec![])]).unwrap();
            if send(&mut sc, &b).await.is_err() {
                break;
            }
        }
        sc
    });
    let c = conns.recv().await.unwrap();
    let mut most = 0;
    until("closed", || {
        most = most.max(waiting_bytes(&c));
        rpc_closed(&c)
    })
    .await;
    assert!(
        most > MAX_WAITING && most < MAX_WAITING + 65 * 61_000,
        "waiting: {most}"
    );
    until("nothing is kept", || waiting_bytes(&c) == 0).await;
    // the peer still holds its side open and reads nothing: no task of the connection is left
    until("its tasks are gone", || Arc::strong_count(&c) == 1).await;
    drop(calls.await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_closed_connection_leaves_no_task_that_still_writes() {
    // IN4: closed by this side long before the write timeout
    let rpc = || RpcConfig {
        idle_timeout: None,
        ping_after: None,
        ..RpcConfig::default()
    };
    let (addr, mut conns) = start(service(&Arc::default()), Arc::new(rpc)).await;
    let mut sc = by_hand(&addr).await;
    for i in 0..CALLS {
        say(&mut sc, &[call_frame(1 + 2 * i, 8, vec![])]).await;
    }
    let c = conns.recv().await.unwrap();
    until("output waits", || waiting_bytes(&c) > SEND_HIGH).await;
    close_rpc(&c);
    until("its tasks are gone", || Arc::strong_count(&c) == 1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stream_waits_for_a_peer_that_gives_credits_and_does_not_read() {
    // IN2
    let got = Arc::new(Got::default());
    let (addr, mut conns) = start(service(&got), Arc::new(RpcConfig::default)).await;
    let mut sc = by_hand(&addr).await;
    let credit = Frame::Credit {
        id: 1,
        n: 1_000_000,
    };
    say(&mut sc, &[call_frame(1, 11, vec![]), credit]).await;
    let c = conns.recv().await.unwrap();
    until("full", || waiting_bytes(&c) > SEND_HIGH).await;
    let (stopped, waiting) = settled(&got, &c).await;
    assert!(
        stopped < ITEMS && waiting > SEND_HIGH && waiting <= SEND_HIGH + 61_000,
        "sent: {stopped}, waiting: {waiting}"
    );
    // a NOTIFY of the application waits as well
    let note = timeout(Duration::from_millis(100), notify_id(&c, 10, vec![])).await;
    assert!(note.is_err());
    assert_eq!(got.sent.load(Ordering::SeqCst), stopped);
    // once the peer reads, the stream goes on; not to its end, that takes long without optimization
    while got.sent.load(Ordering::SeqCst) < stopped + 20 {
        recv(&mut sc).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_graceful_close_sends_what_waits_and_waits_for_nobody_for_long() {
    // 6.6
    let got = Arc::new(Got::default());
    let svc = service(&got);
    let (addr, mut conns) = start(svc.clone(), Arc::new(RpcConfig::default)).await;
    let c = serve_rpc(by_hand(&addr).await, Some(svc), RpcConfig::default());
    for _ in 0..10 {
        notify_id(&c, 10, vec![Value::Bytes(vec![0; BIG])])
            .await
            .unwrap();
    }
    close_rpc_gracefully(&c, Duration::from_secs(2)).await;
    until("all arrived", || got.notes.load(Ordering::SeqCst) == 10).await;
    conns.recv().await.unwrap();

    let mut slow = by_hand(&addr).await;
    for i in 0..CALLS {
        say(&mut slow, &[call_frame(1 + 2 * i, 8, vec![])]).await;
    }
    let c = conns.recv().await.unwrap();
    until("output waits", || waiting_bytes(&c) > SEND_HIGH).await;
    let from = Instant::now();
    close_rpc_gracefully(&c, Duration::from_millis(200)).await;
    assert!(rpc_closed(&c) && from.elapsed() < Duration::from_secs(1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_busy_nodes_do_not_stop_each_other() {
    // if they did, both would end after that; a slow computer may be quiet for more than a second
    let rpc = || RpcConfig {
        write_timeout: Duration::from_secs(10),
        ..RpcConfig::default()
    };
    let svc = service(&Arc::default());
    let (addr, mut conns) = start(svc.clone(), Arc::new(rpc)).await;
    let c = serve_rpc(by_hand(&addr).await, Some(svc), rpc());
    invoke(&c, 9, vec![Value::Int(1)]).await.unwrap();
    let big = Value::Bytes(vec![7; BIG]);
    let mut calls = tokio::task::JoinSet::new();
    for x in [c, conns.recv().await.unwrap()] {
        for _ in 0..200 {
            let (x, big) = (x.clone(), big.clone());
            calls.spawn(async move { assert_eq!(invoke(&x, 9, vec![big.clone()]).await, Ok(big)) });
        }
    }
    while let Some(r) = calls.join_next().await {
        r.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_budget_counts_memory_also_for_waiting_calls() {
    // IN5
    let maps = |n: usize| Value::Array(vec![Value::Map(vec![]); n]);
    assert!(value_size(&maps(2)) >= 64, "not two bytes");
    let own = create_identity(&S2, Profile::Classic).unwrap().peer_id;
    let az = new_authorizer(
        Profile::Classic,
        &own.0,
        &[],
        &[],
        DEFAULT_AUTHORIZER_LIMITS,
        &[],
    )
    .unwrap();
    let store = create_token_store(None, DEFAULT_TOKEN_STORE_SIZE).unwrap();
    let access = create_access(az, false, store, Duration::from_secs(5));
    let rpc = move || RpcConfig {
        access: Some(access.clone()),
        max_buffered_bytes: 1_600_000,
        ..RpcConfig::default()
    };
    let (addr, mut conns) = start(service(&Arc::default()), Arc::new(rpc)).await;
    let mut sc = by_hand(&addr).await;
    // a call waits for the admission; what no longer fits is refused, and the node still reads
    for id in [1, 3, 5] {
        say(&mut sc, &[call_frame(id, 9, vec![maps(20_000)])]).await;
    }
    assert_eq!(answer(&mut sc).await, (5, CODE_TOO_MANY));
    let c = conns.recv().await.unwrap();
    let held = buffered_bytes(&c);
    assert!((1_280_000..=1_600_000).contains(&held), "counted: {held}");
    // a result kept for a waiting call counts too: that call is refused, its bytes are free again
    let result = Some(maps(20_000));
    say(&mut sc, &[Frame::Done { id: 3, result }]).await;
    assert_eq!(answer(&mut sc).await, (3, CODE_TOO_MANY));
    assert!(buffered_bytes(&c) < 700_000);
    say(&mut sc, &[call_frame(7, METHOD_PING, vec![])]).await;
    assert_eq!(answer(&mut sc).await, (7, 0));
}

/// The next DONE (0) or ERROR (its code) with its ID.
async fn answer(sc: &mut SecureConn) -> (u64, u64) {
    loop {
        for f in decode_frames(&recv(sc).await.unwrap()).unwrap() {
            match f {
                Frame::Done { id, .. } => return (id, 0),
                Frame::Error { id, code, .. } => return (id, code),
                _ => (),
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn who_does_not_read_for_its_own_budget_does_not_count_the_silence() {
    // IN16
    let svc = service(&Arc::default());
    let (addr, _conns) = start(svc.clone(), Arc::new(RpcConfig::default)).await;
    let cfg = RpcConfig {
        max_buffered_bytes: 50_000,
        ping_after: Some(Duration::from_millis(200)),
        ping_timeout: Duration::from_secs(1), // so that a slow computer answers in time
        ..RpcConfig::default()
    };
    let c = serve_rpc(by_hand(&addr).await, Some(svc), cfg);
    let s = open_stream(&c, 11, KIND_OUTPUT, vec![]).await.unwrap();
    until("full", || buffered_bytes(&c) > 50_000).await;
    sleep(Duration::from_millis(1500)).await; // longer than both together
    for i in 0..400 {
        assert!(stream_recv(&s).await.unwrap().is_some(), "{i}");
    }
}
