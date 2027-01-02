//! Fast data over TCP, over QUIC and over QUIC to a peer that takes no datagrams, and datagrams written by
//! hand. Same tests as go/fast_test.go.

use super::*;
use crate::api::{duplex, notify, source};
use crate::frames::{decode_frames, encode_frames};
use crate::hello::Hello;
use crate::identity::{PeerId, Profile, create_identity};
use crate::manifest::{KIND_DUPLEX, KIND_INPUT, KIND_OUTPUT, METHOD_GOAWAY};
use crate::noise::HandshakeConfig;
use crate::quic::*;
use crate::quic_datagram::{no_datagrams, take_next};
use crate::rpc::{RpcConfig, close_rpc, serve_rpc};
use crate::rpc_service::*;
use crate::schema::json_value;
use crate::stream::*;
use crate::transport::*;
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::{sleep, timeout};

const TICKS: u64 = 20;
const FLOOD: u64 = 21;
const MOVES: u64 = 22;
const NOTE: u64 = 23;
const SUM: u64 = 24;
const LARGE: u64 = 25;
const NUMBERS: u64 = 30;
const SECOND: Duration = Duration::from_secs(5);

struct Probe {
    svc: Arc<Service>,
    /// what the handlers of `note` and `moves` got
    notes: mpsc::UnboundedReceiver<Value>,
    got: mpsc::UnboundedReceiver<Value>,
    /// `flood` has sent everything, and may end
    sent: mpsc::UnboundedReceiver<()>,
    hold: watch::Sender<bool>,
    /// the handler of `numbers` was cancelled
    ended: Arc<AtomicBool>,
}

fn int(n: u64) -> Value {
    Value::Int(n.into())
}

fn number(v: Option<Value>) -> u64 {
    match v {
        Some(Value::Int(n)) => n.try_into().unwrap(),
        v => panic!("no number: {v:?}"),
    }
}

fn text(s: &str) -> Value {
    Value::Text(s.into())
}

fn method(name: &str, id: u64, describe: serde_json::Value, handler: Handler) -> ServiceMethod {
    ServiceMethod {
        name: name.into(),
        id,
        describe: Some(json_value(&describe)),
        handler,
    }
}

fn probe() -> Probe {
    let (note, notes) = mpsc::unbounded_channel();
    let (move_, got) = mpsc::unbounded_channel();
    let (flooded, sent) = mpsc::unbounded_channel();
    let hold = watch::Sender::new(false);
    let ended = Arc::new(AtomicBool::new(false));
    let ticks = |_: Call, _: Input, out: Output| async move {
        for i in 0.. {
            output_send(&out, int(i)).await?;
            sleep(Duration::from_millis(1)).await;
        }
        Ok(Value::Null)
    };
    let h = hold.clone();
    let flood = move |c: Call, _: Input, out: Output| {
        let (flooded, mut hold) = (flooded.clone(), h.subscribe());
        async move {
            for i in 1..=number(c.args.first().cloned()) {
                output_send(&out, int(i)).await?;
            }
            let _ = flooded.send(());
            let _ = hold.wait_for(|h| *h).await;
            Ok(text("end"))
        }
    };
    let moves = move |_: Call, input: Input, out: Output| {
        let got = move_.clone();
        async move {
            while let Some(v) = input_next(&input).await? {
                let _ = got.send(v.clone());
                output_send(&out, v).await?;
            }
            Ok(text("end"))
        }
    };
    let note = move |mut c: Call| {
        let _ = note.send(c.args.remove(0));
        async { Ok(Value::Null) }
    };
    let sum = |_: Call, input: Input, _: Output| async move {
        let mut sum = 0;
        while let Some(v) = input_next(&input).await? {
            sum += number(Some(v));
        }
        Ok(int(sum))
    };
    let large = |c: Call, _: Input, out: Output| async move {
        let size = number(c.args.first().cloned()) as usize;
        match output_send(&out, text(&"a".repeat(size))).await {
            Err(e) if e.code == CODE_BAD_REQUEST => Ok(text("too large")),
            r => r.map(|()| text("sent")),
        }
    };
    struct End(Arc<AtomicBool>);
    impl Drop for End {
        fn drop(&mut self) {
            self.0.store(true, SeqCst);
        }
    }
    let e = ended.clone();
    let numbers = move |_: Call, input: Input, _: Output| {
        let end = End(e.clone());
        async move {
            let _end = end;
            while input_next(&input).await?.is_some() {}
            Ok(Value::Null)
        }
    };
    let fast = || json!({"delivery": "fast"});
    let checked = json!({"delivery": "fast", "input": {"t": "uint"}});
    let methods = vec![
        method("ticks", TICKS, fast(), stream_handler(KIND_OUTPUT, ticks)),
        method("flood", FLOOD, fast(), stream_handler(KIND_OUTPUT, flood)),
        method("moves", MOVES, fast(), stream_handler(KIND_DUPLEX, moves)),
        method("note", NOTE, fast(), notify_handler(note)),
        method("sum", SUM, json!({}), stream_handler(KIND_INPUT, sum)),
        method("large", LARGE, fast(), stream_handler(KIND_OUTPUT, large)),
        method(
            "numbers",
            NUMBERS,
            checked,
            stream_handler(KIND_INPUT, numbers),
        ),
    ];
    Probe {
        svc: create_service(methods).unwrap(),
        notes,
        got,
        sent,
        hold,
        ended,
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Way {
    Tcp,
    Quic,
    WithoutDatagrams,
}

const WAYS: [Way; 3] = [Way::Tcp, Way::Quic, Way::WithoutDatagrams];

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

/// Both ends of a connection after the handshake.
async fn pair(way: Way, svc: &Service) -> (SecureConn, SecureConn, Vec<QuicEndpoint>) {
    pair_through(way, svc, |addr| addr).await
}

/// The same; over QUIC the caller dials what `line` makes of the address.
async fn pair_through(
    way: Way,
    svc: &Service,
    line: impl FnOnce(SocketAddr) -> SocketAddr,
) -> (SecureConn, SecureConn, Vec<QuicEndpoint>) {
    let id = create_identity(&[2; 32], Profile::Classic).unwrap().peer_id;
    let (own, other, hello) = (
        hs(&[2; 32], None),
        hs(&[1; 32], Some(&id)),
        Hello {
            manifest_hash: svc.manifest_hash.clone(),
            ..Hello::default()
        },
    );
    let opts = AcceptOptions {
        timeout: SECOND,
        failure_delay: Duration::ZERO,
    };
    let any = "127.0.0.1:0".parse().unwrap();
    if way == Way::Tcp {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        let accept = async {
            let (s, _) = l.accept().await.unwrap();
            accept_hello(s, &own, &opts, &hello, |_| Ok(())).await
        };
        let (c, s) = tokio::join!(connect_hello(&addr, &other, &hello), accept);
        return (c.unwrap(), s.unwrap(), vec![]);
    }
    let from = open_quic(&quic_options(any, false)).unwrap().0;
    let to = open_quic(&quic_options(any, true)).unwrap().0;
    let accept = async {
        let i = accept_quic(&to).await.unwrap();
        accept_quic_hello(i, &own, &opts, &hello, |_| Ok(()), None).await
    };
    let dial = dial_quic(&from, line(to.addr), &other, &hello);
    let (c, s) = tokio::join!(dial, accept);
    let side = |c: QuicConn| {
        let mut control = c.control;
        if way == Way::WithoutDatagrams {
            drop(c.streams);
            let streams = control.streams.as_mut().unwrap();
            Arc::get_mut(streams).unwrap().datagrams = no_datagrams();
        }
        control
    };
    (side(c.unwrap()), side(s.unwrap()), vec![from, to])
}

fn serve(c: SecureConn, svc: Option<Arc<Service>>) -> RpcConn {
    serve_rpc(c, svc, RpcConfig::default())
}

/// A caller and a node with the methods of the probe.
async fn connected(way: Way, p: &Probe) -> (RpcConn, RpcConn, Vec<QuicEndpoint>) {
    let (c, s, open) = pair(way, &p.svc).await;
    let (c, s) = (serve(c, None), serve(s, Some(p.svc.clone())));
    assert_eq!(
        (has_datagrams(&c), has_datagrams(&s)),
        (way == Way::Quic, way == Way::Quic)
    );
    (c, s, open)
}

async fn until(what: &str, cond: impl Fn() -> bool) {
    let end = Instant::now() + SECOND;
    while !cond() {
        assert!(Instant::now() < end, "{what}");
        sleep(Duration::from_millis(1)).await;
    }
}

async fn next<T>(rx: &mut mpsc::UnboundedReceiver<T>) -> T {
    timeout(SECOND, rx.recv())
        .await
        .expect("nothing came")
        .unwrap()
}

#[tokio::test]
async fn items() {
    for way in WAYS {
        let p = probe();
        let (c, _s, _open) = connected(way, &p).await;
        let s = source(&c, "ticks", vec![]).await.unwrap();
        let mut least = 0;
        for _ in 0..50 {
            let n = number(stream_recv(&s).await.unwrap());
            assert!(n >= least, "{way:?}: {n} after {least}");
            least = n + 1;
        }
        let datagrams = s.e.data.lock().unwrap().last_datagram.is_some();
        assert_eq!(datagrams, way == Way::Quic, "{way:?}");
    }
}

/// The sender never waits for the reader, and the reader gets few old items and the newest one.
#[tokio::test]
async fn sender_does_not_wait() {
    for way in WAYS {
        let mut p = probe();
        let (c, _s, _open) = connected(way, &p).await;
        let s = source(&c, "flood", vec![int(5000)]).await.unwrap();
        next(&mut p.sent).await;
        let mut got = vec![];
        while got.last() != Some(&5000) {
            let v = timeout(SECOND, stream_recv(&s)).await;
            got.push(number(v.expect("the newest is missing").unwrap()));
        }
        assert!(got.is_sorted() && got.len() <= 200, "{way:?}: {got:?}");
        p.hold.send_replace(true);
        assert_eq!(stream_result(&s).await, Ok(text("end")));
    }
}

#[tokio::test]
async fn input_after_fast_arrived() {
    for way in WAYS {
        let p = probe();
        let (c, s, _open) = connected(way, &p).await;
        let echo = invoke_ping(&c).await;
        assert!(echo && !peer_takes_fast(&c, MOVES) && !s.fast.lock().unwrap().told);
        let d = duplex(&c, "moves", vec![]).await.unwrap();
        until("no $fast", || peer_takes_fast(&c, MOVES)).await;
        let known = [NOTE, NUMBERS, TICKS, SUM].map(|m| peer_takes_fast(&c, m));
        assert_eq!(known, [true, true, false, false]);
        for i in 1..=30 {
            stream_send(&d, int(i)).await.unwrap();
            // nothing is lost on 127.0.0.1
            let v = timeout(SECOND, stream_recv(&d)).await.expect("lost");
            assert_eq!(v, Ok(Some(int(i))), "{way:?}");
        }
        stream_close_send(&d).unwrap();
        assert_eq!(stream_result(&d).await, Ok(text("end")));
        assert_eq!(
            stream_send(&d, int(1)).await.unwrap_err().code,
            CODE_BAD_REQUEST
        );
        let left = |c: &RpcConn| c.fast.lock().unwrap().calls.len();
        until("ended calls are kept", || left(&c) + left(&s) == 0).await;
    }
}

async fn invoke_ping(c: &RpcConn) -> bool {
    crate::rpc::ping(c, SECOND).await
}

#[tokio::test]
async fn notifies() {
    for way in WAYS {
        let mut p = probe();
        let (c, _s, _open) = connected(way, &p).await;
        notify(&c, "note", vec![int(0)]).await.unwrap(); // still over the connection
        assert_eq!(next(&mut p.notes).await, int(0));
        until("no $fast", || peer_takes_fast(&c, NOTE)).await;
        for i in 1..=20 {
            notify(&c, "note", vec![int(i)]).await.unwrap();
            assert_eq!(next(&mut p.notes).await, int(i), "{way:?}");
        }
        let large = vec![text(&"a".repeat(MAX_FAST_FRAME))];
        let e = notify(&c, "note", large).await.unwrap_err();
        assert_eq!(e.code, CODE_BAD_REQUEST);
    }
}

#[tokio::test]
async fn size() {
    for way in WAYS {
        let p = probe();
        let (c, _s, _open) = connected(way, &p).await;
        // [2, id, text]: 1 + 1 + 1 bytes and 3 in front of the text
        for (size, want) in [
            (MAX_FAST_FRAME - 6, "sent"),
            (MAX_FAST_FRAME - 5, "too large"),
        ] {
            let s = source(&c, "large", vec![int(size as u64)]).await.unwrap();
            assert_eq!(stream_result(&s).await, Ok(text(want)), "{way:?}: {size}");
        }
    }
}

#[test]
fn no_description_of_a_call() {
    let h = || handler(|_| async { Ok(Value::Null) });
    let kind = create_service(vec![method("a", 8, json!({"delivery": "fast"}), h())]);
    assert!(format!("{:?}", kind.err()).contains("delivery: kind"));
    let slow = notify_handler(|_| async { Ok(Value::Null) });
    assert!(create_service(vec![method("a", 8, json!({"delivery": "slow"}), slow)]).is_err());
}

/// A connection with frames and datagrams written by hand.
struct Raw {
    c: SecureConn,
    streams: Arc<QuicStreams>,
    peer: RpcConn,
    p: Probe,
    _open: Vec<QuicEndpoint>,
}

async fn raw() -> Raw {
    raw_with(probe()).await
}

async fn raw_with(p: Probe) -> Raw {
    let (mut c, s, _open) = pair(Way::Quic, &p.svc).await;
    let peer = serve(s, Some(p.svc.clone()));
    send(&mut c, &encode_frames(&[Frame::Pad(vec![])]).unwrap())
        .await
        .unwrap();
    let streams = c.streams.clone().unwrap();
    Raw {
        c,
        streams,
        peer,
        p,
        _open,
    }
}

impl Raw {
    async fn datagram(&self, counter: u64, frames: &[Frame]) {
        let q = &self.streams.datagrams;
        q.out.lock().unwrap().sealer.as_mut().unwrap().n = counter;
        queue_datagram(q, None, encode_frames(frames).unwrap());
        until("not sent", || q.out.lock().unwrap().turns.is_empty()).await;
        sleep(Duration::from_millis(20)).await; // in this order
    }

    async fn call(&self, frames: &[Frame]) -> QuicStream {
        let mut s = open_quic_stream(&self.streams).await.unwrap();
        put(&mut s, frames).await;
        s
    }

    async fn next_on_first(&mut self) -> Frame {
        let msg = timeout(SECOND, recv(&mut self.c))
            .await
            .expect("nothing came")
            .unwrap();
        decode_frames(&msg).unwrap().remove(0)
    }
}

async fn put(s: &mut QuicStream, frames: &[Frame]) {
    send_quic(&mut s.send, &encode_frames(frames).unwrap())
        .await
        .unwrap();
}

async fn answer_on(s: &mut QuicStream) -> Frame {
    let msg = timeout(SECOND, recv_quic(&mut s.recv))
        .await
        .expect("no answer");
    decode_frames(&msg.unwrap().unwrap()).unwrap().remove(0)
}

fn item(id: u64, value: Value) -> Frame {
    Frame::Item { id, value }
}

fn say(id: u64, words: &str) -> Frame {
    item(id, text(words))
}

fn call(id: u64, method: u64) -> Frame {
    Frame::Call {
        id,
        method,
        args: vec![],
    }
}

fn done(id: u64, result: Option<Value>) -> Frame {
    Frame::Done { id, result }
}

async fn expect(rx: &mut mpsc::UnboundedReceiver<Value>, want: &[&str]) {
    for w in want {
        assert_eq!(next(rx).await, text(w));
    }
    let more = timeout(Duration::from_millis(50), rx.recv()).await;
    assert!(more.is_err(), "too much: {more:?}");
}

#[tokio::test]
async fn datagrams_by_hand() {
    let mut r = raw().await;
    r.datagram(0, &[say(4, "before the call")]).await; // the first stream of a caller has the number 4
    let mut s = r.call(&[call(1, MOVES)]).await;
    assert_eq!(s.id, 4);
    let args = [MOVES, NOTE, NUMBERS].map(int).to_vec();
    assert_eq!(
        r.next_on_first().await,
        Frame::Notify {
            method: METHOD_FAST,
            args
        }
    );
    put(&mut s, &[say(1, "stream")]).await;
    expect(&mut r.p.got, &["stream"]).await;
    r.datagram(5, &[say(4, "five")]).await;
    r.datagram(4, &[say(4, "older")]).await;
    r.datagram(5, &[say(4, "twice")]).await;
    r.datagram(6, &[say(1, "ID instead of the stream")]).await;
    r.datagram(7, &[say(8, "unknown stream")]).await;
    put(&mut s, &[say(1, "stream after the first datagram")]).await;
    // from somebody without the key
    let wrong = crate::datagram::datagram_sealer(&[9; 32]);
    let own = r
        .streams
        .datagrams
        .out
        .lock()
        .unwrap()
        .sealer
        .replace(wrong);
    r.datagram(100, &[say(4, "forged")]).await;
    r.streams.datagrams.out.lock().unwrap().sealer = own;
    r.datagram(8, &[say(4, "eight"), Frame::Pad(vec![0; 20])])
        .await;
    expect(&mut r.p.got, &["five", "eight"]).await;

    // answers come in datagrams, too, with the number of the stream
    let mut o = quic_datagram_opener(&r.streams).unwrap();
    for (i, want) in ["stream", "five", "eight"].into_iter().enumerate() {
        let b = timeout(SECOND, recv_datagram(&r.streams.datagrams))
            .await
            .unwrap();
        let (pt, n) = open_datagram(&mut o, &b).unwrap();
        assert_eq!((n, datagram_frame(&pt).unwrap()), (i as u64, say(4, want)));
    }

    // the input is closed: nothing more arrives, and the ID is free for another call
    put(&mut s, &[done(1, None)]).await;
    assert_eq!(answer_on(&mut s).await, done(1, Some(text("end"))));
    finish_quic(&mut s.send).unwrap();
    r.datagram(9, &[say(4, "late")]).await;
    let second = r.call(&[call(1, MOVES)]).await;
    r.datagram(10, &[say(4, "late, and the ID is in use again")])
        .await;
    r.datagram(11, &[say(second.id, "second call")]).await;
    expect(&mut r.p.got, &["second call"]).await;

    // NOTIFY: each one counts for itself, in any order
    let note = |method, v: Value| {
        [Frame::Notify {
            method,
            args: vec![v],
        }]
    };
    r.datagram(21, &note(NOTE, text("b"))).await;
    r.datagram(20, &note(NOTE, text("a"))).await;
    r.datagram(21, &note(NOTE, text("again"))).await;
    r.datagram(22, &note(METHOD_GOAWAY, int(1))).await;
    r.datagram(23, &note(99, int(1))).await;
    r.datagram(24, &note(METHOD_FAST, int(50))).await;
    expect(&mut r.p.notes, &["b", "a"]).await;
    let away = crate::goaway::going_away(&r.peer);
    assert!(
        !away && !peer_takes_fast(&r.peer, 50),
        "a datagram carries nothing of the protocol itself"
    );

    // a method without the word takes nothing from datagrams
    let mut sum = r.call(&[call(3, SUM), item(3, int(1))]).await;
    sleep(Duration::from_millis(20)).await;
    r.datagram(25, &[item(sum.id, int(100))]).await;
    put(&mut sum, &[item(3, int(2)), done(3, None)]).await;
    assert_eq!(answer_on(&mut sum).await, done(3, Some(int(3))));
}

/// Many datagrams at once: a handler that keeps up gets them all, because the reader gives way.
#[tokio::test]
async fn handlers_get_their_turn() {
    let mut r = raw().await;
    let mut s = r.call(&[call(1, MOVES)]).await;
    put(&mut s, &[item(1, int(100))]).await;
    assert_eq!(next(&mut r.p.got).await, int(100));
    for i in 0..60 {
        let b = encode_frames(&[item(s.id, int(i))]).unwrap();
        queue_datagram(&r.streams.datagrams, Some((s.id, 60)), b);
    }
    for i in 0..60 {
        assert_eq!(next(&mut r.p.got).await, int(i));
    }
}

#[tokio::test]
async fn wrong_datagram_ends_the_connection() {
    for frames in [
        vec![call(1, MOVES)],
        vec![say(4, "a"), say(4, "b")],
        vec![Frame::Pad(vec![])],
    ] {
        let r = raw().await;
        r.datagram(0, &frames).await;
        until("not closed", || quic_closed(&r.streams)).await;
    }
}

/// A wrong item of the input ends the call with 400, also from a datagram.
#[tokio::test]
async fn input_is_checked() {
    let mut r = raw().await;
    let mut s = r.call(&[call(1, NUMBERS)]).await;
    r.next_on_first().await; // $fast: the call has started
    r.datagram(0, &[item(s.id, int(1))]).await;
    r.datagram(1, &[say(s.id, "text")]).await;
    let f = answer_on(&mut s).await;
    assert!(
        matches!(
            f,
            Frame::Error {
                code: CODE_BAD_REQUEST,
                ..
            }
        ),
        "{f:?}"
    );
    until("the handler runs on", || r.p.ended.load(SeqCst)).await;
}

/// What the application does not fetch: the newest items stay, and they do not count twice.
#[tokio::test]
async fn receiver_keeps_the_newest() {
    let p = probe();
    let (c, _s, _open) = connected(Way::Quic, &p).await;
    let s = source(&c, "flood", vec![int(0)]).await.unwrap();
    for i in 0..100 {
        take_fast(&c, &s.e, i, int(i));
    }
    let buffered = || c.buffered.load(SeqCst);
    assert_eq!(buffered(), 16 * crate::value_size(&int(99)));
    for want in 84..100 {
        assert_eq!(stream_recv(&s).await, Ok(Some(int(want))));
    }
    assert_eq!(buffered(), 0);
}

#[test]
fn oldest_notify_goes() {
    let q = no_datagrams();
    queue_datagram(&q, Some((4, 1)), vec![100]);
    for i in 0..40 {
        queue_datagram(&q, None, vec![i]);
    }
    queue_datagram(&q, Some((4, 1)), vec![101]); // in the place of the first
    let out = &mut q.out.lock().unwrap();
    let got: Vec<u8> = std::iter::from_fn(|| take_next(out)).flatten().collect();
    assert_eq!(got, [vec![101], (8..40).collect()].concat());
}

/// A connection over which only fast NOTIFYs go is not idle.
#[tokio::test]
async fn notify_keeps_the_connection() {
    let mut p = probe();
    let (c, s, _open) = pair(Way::Quic, &p.svc).await;
    let _s = serve(s, Some(p.svc.clone()));
    let idle_timeout = Some(Duration::from_millis(300));
    let c = serve_rpc(
        c,
        None,
        RpcConfig {
            idle_timeout,
            ..RpcConfig::default()
        },
    );
    notify(&c, "note", vec![int(0)]).await.unwrap();
    next(&mut p.notes).await;
    until("no $fast", || peer_takes_fast(&c, NOTE)).await;
    for _ in 0..40 {
        notify(&c, "note", vec![int(1)])
            .await
            .expect("closed as idle");
        sleep(Duration::from_millis(20)).await;
    }
    until("never idle", || crate::goaway::going_away(&c)).await;
    close_rpc(&c);
}

/// Only the first `$fast` counts, and strange entries do no harm.
#[test]
fn fast_from_a_stranger() {
    let st = Mutex::new(FastState::default());
    let mut st = st.lock().unwrap();
    let strange = [int(5), text("x"), Value::Null, Value::Int(-1), int(6)];
    assert!(on_fast(&mut st, &strange));
    assert!(
        !on_fast(&mut st, &[int(7)]),
        "no reason to look at the calls"
    );
    assert_eq!(st.peer, Some(HashSet::from([5, 6])));
    let mut st = FastState::default();
    on_fast(&mut st, &(0..5000).map(int).collect::<Vec<_>>());
    assert_eq!(st.peer.unwrap().len(), MAX_FAST_METHODS);
}

/// At the end of a connection both sides overwrite its keys, over QUIC also those for its streams and
/// datagrams (SPEC 5.1).
#[tokio::test]
async fn the_keys_go_with_the_connection() {
    for way in WAYS {
        let p = probe();
        let (caller, node, _open) = connected(way, &p).await;
        let s = source(&caller, "ticks", vec![]).await.unwrap();
        number(stream_recv(&s).await.unwrap());
        for c in [&caller, &node] {
            assert_ne!(*c.transport.lock().unwrap().k1, [0; 32]);
        }
        close_rpc(&caller);
        for c in [&caller, &node] {
            timeout(SECOND, rpc_done(c)).await.unwrap();
            until("the keys are overwritten", || {
                let k = c.transport.lock().unwrap();
                *k.k1 == [0; 32] && *k.k2 == [0; 32]
            })
            .await;
            let Some(q) = &c.streams else { continue };
            until("those of the streams are gone", || {
                quic_datagram_opener(q).is_none()
            })
            .await;
            assert!(q.datagrams.out.lock().unwrap().sealer.is_none());
            assert!(open_quic_stream(q).await.is_err());
        }
    }
}

#[path = "fast_beside_tests.rs"]
mod beside;
#[path = "fast_order_tests.rs"]
mod order;
#[path = "fast_pace_ways_tests.rs"]
mod pace;
#[path = "fast_queue_ways_tests.rs"]
mod queue;
