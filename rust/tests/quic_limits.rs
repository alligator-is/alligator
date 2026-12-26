//! Over QUIC, too: an accepted connection counts only from the first message on (SPEC 4, 5.6), the
//! oldest handshake makes room (9.2), and a peer that does not take what waits for it holds nobody up
//! (6.5). Same tests as go/quic_limits_test.go.

use alligator::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};

const CLIENT: [u8; 32] = [1; 32];
const SERVER: [u8; 32] = [2; 32];
const ECHO: u64 = 8;
const FLOOD: u64 = 11;
const BIG: usize = 60_000;
const ITEMS: u64 = 800;

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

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

fn open(listen: bool) -> QuicEndpoint {
    let addr = "127.0.0.1:0".parse().unwrap();
    open_quic(&quic_options(addr, listen)).unwrap().0
}

/// echo; flood sends up to ITEMS big items on each stream and counts them in `sent`.
fn service(sent: &Arc<AtomicU64>) -> Arc<Service> {
    let sent = sent.clone();
    let flood = move |_: Call, _: Input, out: Output| {
        let sent = sent.clone();
        async move {
            for _ in 0..ITEMS {
                output_send(&out, Value::Bytes(vec![0; BIG])).await?;
                sent.fetch_add(1, SeqCst);
            }
            Ok(Value::Null)
        }
    };
    let m = |name: &str, id, handler| ServiceMethod {
        name: name.into(),
        id,
        describe: None,
        handler,
    };
    create_service(vec![
        m(
            "echo",
            ECHO,
            handler(|mut c: Call| async move { Ok(c.args.remove(0)) }),
        ),
        m("flood", FLOOD, stream_handler(KIND_OUTPUT, flood)),
    ])
    .unwrap()
}

struct Node {
    addr: std::net::SocketAddr,
    from: QuicEndpoint,
    conns: mpsc::UnboundedReceiver<RpcConn>,
    sent: Arc<AtomicU64>,
}

fn start(limits: Limits, time: Duration, write_timeout: Duration) -> Node {
    let (tx, conns) = mpsc::unbounded_channel();
    let (e, sent) = (open(true), Arc::<AtomicU64>::default());
    let (addr, svc) = (e.addr, service(&sent));
    let cfg = NodeConfig {
        handshake: hs(&SERVER, None),
        accept: AcceptOptions {
            timeout: time,
            failure_delay: Duration::ZERO,
        },
        hello: Hello::default(),
        limits: Limits {
            handshake_rate: 1000,
            ..limits
        },
        rpc: Arc::new(move || RpcConfig {
            write_timeout,
            idle_timeout: None,
            ping_after: None,
            ..RpcConfig::default()
        }),
        on_conn: Some(Arc::new(move |c| _ = tx.send(c))),
    };
    tokio::spawn(async move { serve_quic(&e, svc, cfg).await });
    Node {
        addr,
        from: open(false),
        conns,
        sent,
    }
}

fn plain() -> Node {
    start(DEFAULT_LIMITS, ms(10_000), DEFAULT_WRITE_TIMEOUT)
}

/// Has done the handshake and says nothing, like the replay of a recorded one.
async fn silent(n: &Node) -> QuicConn {
    let id = create_identity(&SERVER, Profile::Classic).unwrap().peer_id;
    let (cfg, hello) = (hs(&CLIENT, Some(&id)), Hello::default());
    dial_quic(&n.from, n.addr, &cfg, &hello).await.unwrap()
}

async fn greet(c: &mut QuicConn) {
    let pad = encode_frames(&[Frame::Pad(vec![])]).unwrap();
    send(&mut c.control, &pad).await.unwrap();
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
    let msg = timeout(ms(3000), recv_quic(&mut s.recv)).await;
    let msg = msg.expect("no answer").unwrap().expect("ended");
    decode_frames(&msg).unwrap().remove(0)
}

fn echo_call(id: u64, text: &str) -> Frame {
    let args = vec![Value::Text(text.into())];
    Frame::Call {
        id,
        method: ECHO,
        args,
    }
}

fn echoed(id: u64, text: &str) -> Frame {
    let result = Some(Value::Text(text.into()));
    Frame::Done { id, result }
}

async fn flood(c: &QuicConn, id: u64, credits: u64) -> QuicStream {
    let call = Frame::Call {
        id,
        method: FLOOD,
        args: vec![],
    };
    raw_call(c, &[call, Frame::Credit { id, n: credits }]).await
}

async fn echo(c: &RpcConn, n: i128) {
    let answer = timeout(ms(5000), invoke(c, ECHO, vec![Value::Int(n)])).await;
    assert_eq!(answer.expect("an answer"), Ok(Value::Int(n)));
}

async fn until(what: &str, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + ms(8000);
    while !ok() {
        assert!(Instant::now() < end, "{what}");
        sleep(ms(5)).await;
    }
}

/// The items sent and the bytes that wait, once both stay.
async fn settled(n: &AtomicU64, c: &RpcConn) -> (u64, usize) {
    let mut before = None;
    loop {
        let now = (n.load(SeqCst), waiting_bytes(c));
        if before == Some(now) {
            return now;
        }
        before = Some(now);
        sleep(ms(300)).await;
    }
}

#[tokio::test]
async fn counts_from_the_first_message() {
    let limits = Limits {
        per_peer: 1,
        ..DEFAULT_LIMITS
    };
    let mut n = start(limits, ms(1500), DEFAULT_WRITE_TIMEOUT);
    let (mut a, b) = (silent(&n).await, silent(&n).await);
    // a call does not count before a message on the first stream, and it is not run
    let mut call = raw_call(&a, &[echo_call(1, "early")]).await;
    sleep(ms(200)).await;
    assert!(n.conns.try_recv().is_err(), "it counts");
    greet(&mut a).await;
    assert_eq!(next_on(&mut call).await, echoed(1, "early"));
    assert!(n.conns.try_recv().is_ok());
    // after the time for a handshake the other one is gone, without having taken the place of the peer
    until("closed", || quic_closed(&b.streams)).await;
    assert!(!quic_closed(&a.streams) && n.conns.try_recv().is_err());
}

/// Whoever calls at once greets on the first stream, without a pool and without the wait of 2 s.
#[tokio::test]
async fn the_first_call_greets() {
    let n = plain();
    let c = serve_rpc(silent(&n).await.control, None, RpcConfig::default());
    let from = Instant::now();
    echo(&c, 1).await;
    assert!(from.elapsed() < FIRST_MESSAGE_AFTER / 2);
    let sent = sent_stats(&c).0;
    echo(&c, 2).await;
    assert_eq!(sent_stats(&c).0 - sent, 1, "greeted once");
}

#[tokio::test]
async fn the_oldest_handshake_makes_room() {
    let limits = Limits {
        handshakes: 3,
        ..DEFAULT_LIMITS
    };
    let n = start(limits, ms(10_000), DEFAULT_WRITE_TIMEOUT);
    let mut idle = vec![];
    for _ in 0..3 {
        idle.push(silent(&n).await);
        sleep(ms(50)).await;
    }
    let c = serve_rpc(silent(&n).await.control, None, RpcConfig::default());
    echo(&c, 1).await;
    until("closed", || quic_closed(&idle[0].streams)).await;
    let others = idle[1..].iter().any(|c| quic_closed(&c.streams));
    assert!(!others, "not only the oldest one went");
}

/// One stream that the peer does not read holds up neither the items nor the answers of other calls.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_slow_stream() {
    let mut n = start(DEFAULT_LIMITS, ms(10_000), ms(2000));
    let mut raw = silent(&n).await;
    greet(&mut raw).await;
    let _unread = flood(&raw, 1, 1_000_000).await;
    let c = n.conns.recv().await.unwrap();
    until("full", || waiting_bytes(&c) > SEND_HIGH).await;
    let (stopped, waiting) = settled(&n.sent, &c).await;
    assert!(stopped < ITEMS, "sent: {stopped}");
    assert!(waiting <= SEND_HIGH + 61_000, "waiting: {waiting}");
    // another stream still sends, one item after the other; what it leaves unread must not fill the
    // window of the whole connection
    let mut second = flood(&raw, 3, 20).await;
    for _ in 0..20 {
        assert!(matches!(
            next_on(&mut second).await,
            Frame::Item { id: 3, .. }
        ));
    }
    let waiting = waiting_bytes(&c);
    assert!(waiting <= SEND_HIGH + 2 * 61_000, "waiting: {waiting}");
    // and as long as the peer takes anything, the connection stays
    let from = Instant::now();
    for id in (5..).step_by(2) {
        let mut s = raw_call(&raw, &[echo_call(id, "x")]).await;
        assert_eq!(next_on(&mut s).await, echoed(id, "x"));
        if from.elapsed() > ms(3000) {
            break;
        }
        sleep(ms(200)).await;
    }
    assert!(!rpc_closed(&c), "closed although the peer reads");
    // it takes nothing any more: lost, and no task is left
    until("closed", || rpc_closed(&c)).await;
    until("its tasks are gone", || Arc::strong_count(&c) == 1).await;
    assert_eq!(waiting_bytes(&c), 0);
}

/// A peer that opens streams and reads none: what the node keeps for it has a limit.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unread_streams() {
    const STREAMS: u64 = 12;
    let mut n = start(DEFAULT_LIMITS, ms(10_000), ms(1500));
    let mut raw = silent(&n).await;
    greet(&mut raw).await;
    let mut unread = vec![];
    for i in 0..STREAMS {
        unread.push(flood(&raw, 1 + 2 * i, 1_000_000).await);
    }
    let (c, mut most) = (n.conns.recv().await.unwrap(), 0);
    until("closed", || {
        most = most.max(waiting_bytes(&c));
        rpc_closed(&c)
    })
    .await;
    let limit = SEND_HIGH + STREAMS as usize * 61_000;
    assert!(most > SEND_HIGH && most <= limit, "waiting: {most}");
    // nor does s2n-quic keep as much as it likes: 16 MiB, and one message more on each stream
    let taken = n.sent.load(SeqCst) as usize * BIG;
    let most = MAX_WAITING + STREAMS as usize * 61_000;
    assert!(taken <= most + limit, "taken: {taken}");
}

/// Over QUIC the next CALL may overtake the ERROR of a canceled one, so that one keeps its slot until the
/// answer is here.
#[tokio::test]
async fn a_canceled_call_keeps_its_slot() {
    let (from, to) = (open(false), open(true));
    let id = create_identity(&SERVER, Profile::Classic).unwrap().peer_id;
    let (own, other, hello) = (hs(&SERVER, None), hs(&CLIENT, Some(&id)), Hello::default());
    let opts = AcceptOptions {
        timeout: ms(10_000),
        failure_delay: Duration::ZERO,
    };
    let accept = async {
        let i = accept_quic(&to).await.unwrap();
        accept_quic_hello(i, &own, &opts, &hello, |_| Ok(()), None).await
    };
    let (c, s) = tokio::join!(dial_quic(&from, to.addr, &other, &hello), accept);
    let cfg = RpcConfig {
        max_outbound: 1,
        ..RpcConfig::default()
    };
    let (c, server) = (serve_rpc(c.unwrap().control, None, cfg), s.unwrap());

    let c2 = c.clone();
    let first = tokio::spawn(async move { invoke(&c2, ECHO, vec![]).await });
    let mut s = accept_quic_stream(&server.streams).await.unwrap();
    assert!(matches!(next_on(&mut s).await, Frame::Call { id: 1, .. }));
    first.abort();
    let canceled = Frame::Error {
        id: 1,
        code: CODE_CANCELED,
        message: None,
    };
    assert_eq!(next_on(&mut s).await, canceled);
    let early = timeout(ms(200), invoke(&c, ECHO, vec![])).await;
    assert!(early.is_err(), "the slot is free too early");
    put(&mut s, &[canceled]).await;
    let second = tokio::spawn(async move { invoke(&c, ECHO, vec![]).await });
    let mut s2 = accept_quic_stream(&server.streams).await.unwrap();
    let Frame::Call { id, .. } = next_on(&mut s2).await else {
        panic!("a CALL expected")
    };
    put(&mut s2, &[Frame::Done { id, result: None }]).await;
    assert_eq!(second.await.unwrap(), Ok(Value::Null));
    assert_eq!(
        recv_quic(&mut s.recv).await,
        Ok(None),
        "the caller ends its side"
    );
}
