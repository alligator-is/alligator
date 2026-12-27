//! Calls over QUIC with frames written by hand (SPEC 5.6): the rules for the streams, streams that are
//! cut off or held back, and what the streams are good for. Same tests as go/quic_calls_test.go.

use alligator::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use tokio::time::{sleep, timeout};

const CLIENT: [u8; 32] = [1; 32];
const SERVER: [u8; 32] = [2; 32];
const ECHO: u64 = 8;
const WAIT: u64 = 9;
const COUNT: u64 = 10;
const BIG: u64 = 11;
const FLOOD: u64 = 12;
const BUDGET: usize = 50_000;

fn hs<'a>(seed: &'a [u8; 32], remote: Option<&'a PeerId>) -> HandshakeConfig<'a> {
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

fn opts() -> AcceptOptions {
    AcceptOptions {
        timeout: Duration::from_secs(10),
        failure_delay: Duration::ZERO,
    }
}

fn open(listen: bool) -> QuicEndpoint {
    let addr = "127.0.0.1:0".parse().unwrap();
    open_quic(&quic_options(addr, listen)).unwrap().0
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

/// What the methods of the test node say and wait for.
#[derive(Clone)]
struct Probe {
    release: Arc<watch::Sender<bool>>,
    started: Arc<AtomicU64>,
    ended: Arc<AtomicU64>,
    ran: Arc<AtomicU64>,
}

struct CountEnd(Arc<AtomicU64>);

impl Drop for CountEnd {
    fn drop(&mut self) {
        self.0.fetch_add(1, SeqCst);
    }
}

fn service() -> (Arc<Service>, Probe) {
    let p = Probe {
        release: Arc::new(watch::Sender::new(false)),
        started: Arc::default(),
        ended: Arc::default(),
        ran: Arc::default(),
    };
    let m = |name: &str, id, handler| ServiceMethod {
        name: name.into(),
        id,
        describe: None,
        handler,
    };
    let (w, r) = (p.clone(), p.ran.clone());
    let wait = move |_: Call| {
        let w = w.clone();
        async move {
            let _end = CountEnd(w.ended.clone());
            w.started.fetch_add(1, SeqCst);
            let _ = w.release.subscribe().wait_for(|r| *r).await;
            Ok(Value::Null)
        }
    };
    let count = move |_: Call| {
        let n = r.fetch_add(1, SeqCst);
        async move { Ok(Value::Int(n.into())) }
    };
    let big = |_: Call, _: Input, out: Output| async move {
        for i in 0..40 {
            output_send(&out, Value::Bytes(vec![i; 20_000])).await?;
        }
        Ok(Value::Null)
    };
    let flood = |_: Call, _: Input, out: Output| async move {
        for i in 0.. {
            output_send(&out, Value::Int(i)).await?;
        }
        Ok(Value::Null)
    };
    let echo = |mut c: Call| async move { Ok(c.args.remove(0)) };
    let methods = vec![
        m("echo", ECHO, handler(echo)),
        m("wait", WAIT, handler(wait)),
        m("count", COUNT, handler(count)),
        m("big", BIG, stream_handler(KIND_OUTPUT, big)),
        m("flood", FLOOD, stream_handler(KIND_OUTPUT, flood)),
    ];
    (create_service(methods).unwrap(), p)
}

struct Node {
    addr: std::net::SocketAddr,
    conns: mpsc::UnboundedReceiver<RpcConn>,
}

fn start(svc: Arc<Service>, max_inbound: usize) -> Node {
    let (tx, conns) = mpsc::unbounded_channel();
    let e = open(true);
    let addr = e.addr;
    let cfg = NodeConfig {
        handshake: hs(&SERVER, None),
        accept: opts(),
        hello: Hello::default(),
        limits: DEFAULT_LIMITS,
        rpc: Arc::new(move || RpcConfig {
            max_inbound,
            ..RpcConfig::default()
        }),
        on_conn: Some(Arc::new(move |c| {
            let _ = tx.send(c);
        })),
    };
    tokio::spawn(async move { serve_quic(&e, svc, cfg).await });
    Node { addr, conns }
}

async fn dial(e: &QuicEndpoint, n: &Node) -> QuicConn {
    let id = create_identity(&SERVER, Profile::Classic).unwrap().peer_id;
    let hello = Hello::default();
    (dial_quic(e, n.addr, &hs(&CLIENT, Some(&id)), &hello).await).unwrap()
}

/// Like `dial`, for calls written by hand: the node takes them after a first message (SPEC 5.6).
async fn raw(e: &QuicEndpoint, n: &Node) -> QuicConn {
    let mut c = dial(e, n).await;
    let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
    send(&mut c.control, &pad).await.unwrap();
    c
}

/// A caller with the call layer, and a server that only does what the test writes.
async fn raw_server() -> (RpcConn, QuicConn, [QuicEndpoint; 2]) {
    let (from, to) = (open(false), open(true));
    let id = create_identity(&SERVER, Profile::Classic).unwrap().peer_id;
    let (own, other, hello) = (hs(&SERVER, None), hs(&CLIENT, Some(&id)), Hello::default());
    let opts = opts();
    let accept = async {
        let i = accept_quic(&to).await.unwrap();
        accept_quic_hello(i, &own, &opts, &hello, |_| Ok(()), None).await
    };
    let (c, s) = tokio::join!(dial_quic(&from, to.addr, &other, &hello), accept);
    let c = serve_rpc(c.unwrap().control, None, RpcConfig::default());
    (c, s.unwrap(), [from, to])
}

async fn put(s: &mut QuicStream, frames: &[Frame]) {
    let b = encode_frames(frames).unwrap();
    send_quic(&mut s.send, &b).await.unwrap();
}

async fn raw_call(c: &QuicConn, frames: &[Frame]) -> QuicStream {
    let mut s = open_quic_stream(&c.streams).await.unwrap();
    put(&mut s, frames).await;
    s
}

async fn next_on(s: &mut QuicStream) -> Frame {
    let msg = timeout(Duration::from_secs(3), recv_quic(&mut s.recv)).await;
    let msg = msg.expect("no answer").unwrap().expect("ended");
    decode_frames(&msg).unwrap().remove(0)
}

async fn until(what: &str, cond: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !cond() {
        assert!(Instant::now() < end, "{what}");
        sleep(Duration::from_millis(5)).await;
    }
}

async fn closed(what: &str, c: &QuicConn) {
    until(what, || quic_closed(&c.streams)).await;
}

fn call_frame(id: u64, method: u64, args: Vec<Value>) -> Frame {
    Frame::Call { id, method, args }
}

fn canceled(id: u64) -> Frame {
    Frame::Error {
        id,
        code: CODE_CANCELED,
        message: None,
    }
}

fn done(id: u64, v: Value) -> Frame {
    Frame::Done {
        id,
        result: Some(v),
    }
}

fn code<T: std::fmt::Debug>(r: Result<T, CallError>) -> u64 {
    r.unwrap_err().code
}

#[tokio::test]
async fn a_stream_for_each_call() {
    let (svc, p) = service();
    let (e, n) = (open(false), start(svc, 64));
    let c = raw(&e, &n).await;
    // a stream that was opened and never used does no harm
    let mut unused = open_quic_stream(&c.streams).await.unwrap();
    finish_quic(&mut unused.send).unwrap();
    let mut old = raw_call(
        &c,
        &[Frame::Pad(vec![]), call_frame(1, ECHO, vec![text("a")])],
    )
    .await;
    assert_eq!(next_on(&mut old).await, done(1, text("a")));
    // the callee ends its side after the answer
    assert_eq!(recv_quic(&mut old.recv).await, Ok(None));
    // the ID is free: what still comes on the old stream does not touch the new call
    let mut s = raw_call(&c, &[call_frame(1, WAIT, vec![])]).await;
    put(&mut old, &[canceled(1)]).await;
    sleep(Duration::from_millis(50)).await;
    assert_eq!((p.started.load(SeqCst), p.ended.load(SeqCst)), (1, 0));
    put(&mut s, &[canceled(1)]).await;
    assert_eq!(next_on(&mut s).await, canceled(1));
}

#[tokio::test]
async fn frames_in_the_wrong_place() {
    let (e, n) = (open(false), start(service().0, 64));
    let waits = call_frame(1, WAIT, vec![]);
    let echo = |id| call_frame(id, ECHO, vec![text("x")]);
    let (method, args) = (ECHO, vec![]);
    for (what, frames) in [
        ("wrong parity", vec![echo(2)]),
        ("NOTIFY", vec![Frame::Notify { method, args }]),
        ("no CALL first", vec![Frame::Credit { id: 1, n: 1 }]),
        ("second CALL", vec![waits.clone(), echo(3)]),
        ("frame of another call", vec![waits.clone(), canceled(3)]),
    ] {
        let c = raw(&e, &n).await;
        let _s = raw_call(&c, &frames).await;
        closed(what, &c).await;
    }
    let mut c = raw(&e, &n).await;
    let b = encode_frames(&[echo(1)]).unwrap();
    send(&mut c.control, &b).await.unwrap();
    closed("CALL on the first stream", &c).await;
    let c = raw(&e, &n).await;
    let _a = raw_call(&c, std::slice::from_ref(&waits)).await;
    sleep(Duration::from_millis(50)).await;
    let _b = raw_call(&c, std::slice::from_ref(&waits)).await;
    closed("ID in use", &c).await;
}

/// Somebody in the middle can end a stream without a trace in TLS. The call is lost then and not finished;
/// what others still get arrives.
async fn cut_off(cut: fn(&mut QuicSend)) {
    let (c, server, _open) = raw_server().await;
    let out = open_stream(&c, WAIT, KIND_OUTPUT, vec![]).await.unwrap();
    let mut s = accept_quic_stream(&server.streams).await.unwrap();
    let first = next_on(&mut s).await;
    assert_eq!(first, call_frame(1, WAIT, vec![]));
    let c2 = c.clone();
    let other = tokio::spawn(async move { invoke(&c2, ECHO, vec![]).await });
    let mut s2 = accept_quic_stream(&server.streams).await.unwrap();
    assert_eq!(next_on(&mut s2).await, call_frame(3, ECHO, vec![]));
    let value = text("one");
    put(&mut s, &[Frame::Item { id: 1, value }]).await;
    assert_eq!(stream_recv(&out).await, Ok(Some(text("one"))));
    cut(&mut s.send);
    assert_eq!(code(stream_recv(&out).await), CODE_CONNECTION_LOST);
    assert_eq!(code(stream_result(&out).await), CODE_CONNECTION_LOST);
    // a new one goes elsewhere
    assert_eq!(code(invoke(&c, ECHO, vec![]).await), CODE_GOING_AWAY);
    put(&mut s2, &[done(3, text("late"))]).await;
    assert_eq!(other.await.unwrap(), Ok(text("late")));
    until("not closed", || rpc_closed(&c)).await;
}

#[tokio::test]
async fn cut_off_with_an_end() {
    cut_off(|s| finish_quic(s).unwrap()).await;
}

#[tokio::test]
async fn cut_off_with_a_reset() {
    cut_off(break_quic).await;
}

#[tokio::test]
async fn cut_off_at_the_callee() {
    let (svc, p) = service();
    let (e, n) = (open(false), start(svc, 64));
    let c = raw(&e, &n).await;
    let mut s = raw_call(&c, &[call_frame(1, WAIT, vec![])]).await;
    until("not started", || p.started.load(SeqCst) == 1).await;
    finish_quic(&mut s.send).unwrap();
    until("the handler goes on", || p.ended.load(SeqCst) == 1).await;
    closed("not closed", &c).await;
}

/// `$goaway` can overtake a CALL that was sent before it. It says how many there are, and the other side
/// waits for them, but not forever.
#[tokio::test]
async fn goaway_waits_for_calls() {
    let (e, mut n) = (open(false), start(service().0, 64));
    let bye = encode_frames(&[Frame::Notify {
        method: METHOD_GOAWAY,
        args: vec![Value::Int(GOAWAY_END.into()), Value::Int(1)],
    }])
    .unwrap();
    let mut c = raw(&e, &n).await;
    send(&mut c.control, &bye).await.unwrap();
    sleep(Duration::from_millis(200)).await;
    let mut s = raw_call(&c, &[call_frame(1, ECHO, vec![text("late")])]).await;
    assert_eq!(next_on(&mut s).await, done(1, text("late")));
    let start = Instant::now();
    recv(&mut c.control).await.unwrap(); // its $goaway
    assert_eq!(recv(&mut c.control).await, Err(TransportError::Closed));
    assert!(start.elapsed() < DEFAULT_DRAIN_GRACE);
    n.conns.recv().await.unwrap();

    let mut c = raw(&e, &n).await;
    send(&mut c.control, &bye).await.unwrap(); // the CALL is held back forever
    let s = n.conns.recv().await.unwrap();
    // 2 s of silence, then 2 s for the graceful close, which nobody answers
    let ends = timeout(Duration::from_secs(6), rpc_done(&s)).await;
    ends.expect("waits forever for a call that does not come");
}

/// Both sides end the connection while calls go back and forth: each call is answered or did surely not
/// run (421), none is lost.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn goaway_loses_nothing() {
    let round = || async {
        let (svc, p) = service();
        let (e, mut n) = (open(false), start(svc, 64));
        let c = serve_rpc(dial(&e, &n).await.control, None, RpcConfig::default());
        let calls: Vec<_> = (0..8)
            .map(|_| {
                let c = c.clone();
                tokio::spawn(async move {
                    for answered in 0.. {
                        match invoke(&c, COUNT, vec![]).await {
                            Ok(_) => {}
                            Err(e) if e.code == CODE_GOING_AWAY => return answered,
                            Err(e) => panic!("lost: {e:?}"),
                        }
                    }
                    0
                })
            })
            .collect();
        let s = n.conns.recv().await.unwrap();
        sleep(Duration::from_millis(5)).await;
        goaway_rpc(&s, GOAWAY_END, DEFAULT_DRAIN_GRACE, None);
        let mut answered = 0;
        for t in calls {
            answered += t.await.unwrap();
        }
        until("not closed", || rpc_closed(&s) && rpc_closed(&c)).await;
        assert_eq!(p.ran.load(SeqCst), answered);
    };
    let rounds: Vec<_> = (0..20).map(|_| tokio::spawn(round())).collect();
    for r in rounds {
        r.await.unwrap();
    }
}

/// More calls than the other side allows streams: the rest waits, and `$ping` still has one.
#[tokio::test]
async fn more_calls_than_streams() {
    const CALLS: usize = QUIC_CALLS + 50;
    let (svc, p) = service();
    let (e, n) = (open(false), start(svc, 2 * CALLS));
    let cfg = RpcConfig {
        max_outbound: 2 * CALLS,
        ping_after: Some(Duration::from_millis(20)),
        ping_timeout: Duration::from_secs(5),
        ..RpcConfig::default()
    };
    let c = serve_rpc(dial(&e, &n).await.control, None, cfg);
    let calls: Vec<_> = (0..CALLS)
        .map(|_| {
            let c = c.clone();
            tokio::spawn(async move { invoke(&c, WAIT, vec![]).await })
        })
        .collect();
    let started = || p.started.load(SeqCst);
    until("not started", || started() == QUIC_CALLS as u64).await;
    // without a stream for $ping the connection would be lost after 5 s; 1 s was too short on a busy computer
    sleep(Duration::from_millis(5_500)).await;
    assert!(!rpc_closed(&c));
    assert_eq!(started(), QUIC_CALLS as u64, "more calls than streams");
    p.release.send_replace(true);
    for t in calls {
        t.await.unwrap().unwrap();
    }
}

/// Calls on many streams are read at the same time. The limit for open calls holds all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn limit_with_many_streams() {
    const CALLS: usize = 64;
    const LIMIT: usize = 8;
    for _ in 0..30 {
        let (svc, p) = service();
        let (e, n) = (open(false), start(svc, LIMIT));
        let c = serve_rpc(dial(&e, &n).await.control, None, RpcConfig::default());
        let refused = Arc::new(AtomicU64::new(0));
        let calls: Vec<_> = (0..CALLS)
            .map(|_| {
                let (c, refused) = (c.clone(), refused.clone());
                tokio::spawn(async move {
                    if let Err(e) = invoke(&c, WAIT, vec![]).await {
                        assert_eq!(e.code, CODE_TOO_MANY);
                        refused.fetch_add(1, SeqCst);
                    }
                })
            })
            .collect();
        let want = (CALLS - LIMIT) as u64;
        until("more calls than allowed", || refused.load(SeqCst) == want).await;
        p.release.send_replace(true);
        for t in calls {
            t.await.unwrap();
        }
        assert_eq!(p.started.load(SeqCst), LIMIT as u64);
    }
}

/// The same ID on two streams at the same moment is an error, no matter which one is read first.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn same_id_at_the_same_moment() {
    for _ in 0..30 {
        let (e, n) = (open(false), start(service().0, 64)); // each its own node: 10 handshakes per second
        let c = raw(&e, &n).await;
        let waits = [call_frame(1, WAIT, vec![])];
        let b = encode_frames(&waits).unwrap();
        let one = || async {
            if let Ok(mut s) = open_quic_stream(&c.streams).await {
                let _ = send_quic(&mut s.send, &b).await; // the other one may have ended the connection
                sleep(Duration::from_millis(100)).await;
            }
        };
        tokio::join!(one(), one());
        closed("ID in use", &c).await;
    }
}

/// A call that is cancelled while its handler sends: nothing may follow the answer on its stream, that
/// would end the connection.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_while_sending() {
    let (e, n) = (open(false), start(service().0, 64));
    let c = serve_rpc(dial(&e, &n).await.control, None, RpcConfig::default());
    let callers: Vec<_> = (0..20)
        .map(|_| {
            let c = c.clone();
            tokio::spawn(async move {
                for _ in 0..100 {
                    let s = open_stream(&c, FLOOD, KIND_OUTPUT, vec![]).await.unwrap();
                    for i in 0..20 {
                        assert_eq!(stream_recv(&s).await, Ok(Some(Value::Int(i))));
                    }
                }
            })
        })
        .collect();
    for t in callers {
        t.await.unwrap();
    }
    assert!(!rpc_closed(&c));
}

/// Over TCP a full budget holds up the whole connection (budget.rs), here only the call that fills it.
#[tokio::test]
async fn slow_reader_holds_up_only_itself() {
    let (e, n) = (open(false), start(service().0, 64));
    let cfg = RpcConfig {
        max_buffered_bytes: BUDGET,
        ..RpcConfig::default()
    };
    let c = serve_rpc(dial(&e, &n).await.control, None, cfg);
    let s = open_stream(&c, BIG, KIND_OUTPUT, vec![]).await.unwrap();
    until("budget not reached", || buffered_bytes(&c) > BUDGET).await;
    let r = timeout(
        Duration::from_secs(3),
        invoke(&c, ECHO, vec![text("quick")]),
    );
    assert_eq!(
        r.await.expect("held up by the other call"),
        Ok(text("quick"))
    );
    assert!(buffered_bytes(&c) <= BUDGET + MAX_PLAINTEXT);
    for i in 0..40 {
        let v = stream_recv(&s).await.unwrap();
        assert_eq!(v, Some(Value::Bytes(vec![i; 20_000])));
    }
    assert_eq!(stream_recv(&s).await, Ok(None));
    assert_eq!(buffered_bytes(&c), 0);
}
