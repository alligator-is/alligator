//! Relay (SPEC 12.3, PLANUNG 67 step 4b.3, R1–R9): a node with `"relay": {"serve": true}`
//! connects two peers that cannot reach each other directly. The target holds
//! `node.relay.reserve` open; the caller calls `node.relay.connect`; the target takes the
//! wish with `node.relay.accept`. The relay passes the `bstr` items of both duplex calls on
//! unchanged; inside runs a complete Alligator connection, encrypted end to end.
//!
//! The byte stream over items (R7): chunks of at most 16 KiB, an empty `bstr` ends one
//! direction (like FIN in TCP).

use crate::Hello;
use crate::cbor::Value;
use crate::guests::{
    GUEST_LIMITS, GUEST_PLACE_WAIT, GuestBook, GuestLimits, NO_RESERVATION, NOT_ACCEPTED,
    RELAY_PEER_LIMITS, RELAY_REASON_WAIT, Relaying, guest_attempt, guest_book, guest_enter,
    guest_leave, open_relayed, relay_refusal, sweep_guests,
};
use crate::identity::{PeerId, parse_peer_id};
use crate::limits::{NodeShared, serve_conn_relayed};
use crate::manifest::{KIND_DUPLEX, KIND_OUTPUT, find_method};
use crate::noise::HandshakeConfig;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_NOT_FOUND, CODE_TIMEOUT, CODE_TOO_MANY, CODE_UNREACHABLE, Call,
    CallError, EntryRef, Input, Output, RpcConn, ServiceMethod, Stream, call_error, close_rpc,
    input_next, open_stream_name, output_send, remote_manifest, stream_close_send, stream_handler,
    stream_recv, stream_send,
};
use crate::rpc_access::rest_admission;
use crate::rpc_outbound::{cancel_entry, open_call_with};
use crate::schema::json_value;
use crate::transport::{BoxStream, SecureConn, TransportError, connect_hello_with};
use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

/// Default IDs (SPEC 7.1; 61 and 62 are for `node.nat.punch` and `node.nat.sync`).
pub const RELAY_RESERVE_ID: u64 = 63;
pub(crate) const RELAY_RESERVE: &str = "node.relay.reserve";
/// Default ID of `node.relay.connect [target]` (12.3): connect to a peer over the relay.
pub const RELAY_CONNECT_ID: u64 = 64;
/// Default ID of `node.relay.accept [conn-id]` (12.3): accept a connection request.
pub const RELAY_ACCEPT_ID: u64 = 65;
/// Limits of a relay (SPEC 9.2).
pub const RELAY_MAX_RESERVATIONS: usize = 128;
/// At most this many relayed connections at the same time, without those of guests.
pub const RELAY_MAX_CONNECTIONS: usize = 256;
/// Wishes that wait for the holder of a reservation; above it the caller gets `ERROR 429` (RL5).
pub const RELAY_WISHES: usize = 16;
/// A holder that takes no wish for this long loses its reservation (RL5).
pub const RELAY_TAKE: Duration = Duration::from_secs(10);
/// At most this many relayed connections a node takes from one relay at the same time (RL2, RL4).
pub const RELAY_ACCEPTS: usize = 56;
/// At most this many wishes a node takes from one relay per second; the others wait (RL2).
pub const RELAY_ACCEPT_RATE: u32 = 10;
/// How long a relayed connection that was dropped waits for the end of the other side (12.3).
const RELAY_LINGER: Duration = Duration::from_secs(2);
/// Bytes per second and direction of a relayed connection (R6).
pub const RELAY_RATE: f64 = 1_000_000.0;
/// A reservation ends after this long and is renewed (R3).
pub const RELAY_RESERVATION: Duration = Duration::from_secs(3600);
/// The target must accept within this time (R4).
pub const RELAY_ACCEPT_TIMEOUT: Duration = Duration::from_secs(10);
/// Waiting time after a failed reservation, doubling up to the maximum (PLANUNG U4).
pub const RELAY_RETRY_MIN: Duration = Duration::from_secs(10);
/// Longest waiting time before a new reservation attempt.
pub const RELAY_RETRY_MAX: Duration = Duration::from_secs(300);
/// The most addresses of the own record (SPEC 2).
pub const RECORD_MAX_ADDRS: usize = 16;
/// Largest item of the byte stream (R7).
pub const RELAY_CHUNK: usize = 16 * 1024;

/// The accepting side hands its input and output over and waits for the end.
type Handover = (Input, Output, oneshot::Sender<Result<(), CallError>>);

struct Pending {
    target: PeerId,
    tx: oneshot::Sender<Handover>,
}

/// The reservation of a target. A newer one takes its place: then `replaced` is dropped.
struct Reservation {
    generation: u64,
    wishes: mpsc::Sender<(u64, PeerId)>,
    _replaced: oneshot::Sender<()>,
}

pub(crate) struct RelayState {
    reservations: HashMap<PeerId, Reservation>,
    pending: HashMap<u64, Pending>,
    next: u64,
    guests: GuestBook,
    /// the same for the peers with the right (RL3)
    peers: GuestBook,
}

type Shared = Arc<Mutex<RelayState>>;

/// The empty state of a relay with these limits for guests.
pub(crate) fn relay_state(guests: GuestLimits) -> Arc<Mutex<RelayState>> {
    Arc::new(Mutex::new(RelayState {
        reservations: HashMap::new(),
        pending: HashMap::new(),
        next: 0,
        guests: guest_book(guests),
        peers: guest_book(RELAY_PEER_LIMITS),
    }))
}

/// Removes what limits the guests and the peers with the right no more (13.3).
pub(crate) fn sweep_relay(state: &Mutex<RelayState>, now: Instant) {
    let mut s = state.lock().unwrap();
    sweep_guests(&mut s.guests, now);
    sweep_guests(&mut s.peers, now);
}

/// Where the calls of guests or those of peers with the right count.
fn book(s: &mut RelayState, guest: bool) -> &mut GuestBook {
    if guest { &mut s.guests } else { &mut s.peers }
}

/// Removes a reservation when its call ends, unless a newer one replaced it.
struct ReservationGuard(Shared, PeerId, u64);
impl Drop for ReservationGuard {
    fn drop(&mut self) {
        let mut s = self.0.lock().unwrap();
        if s.reservations
            .get(&self.1)
            .is_some_and(|r| r.generation == self.2)
        {
            s.reservations.remove(&self.1);
        }
    }
}

/// Frees the place of a relayed connection, that of its source and target, and a pending wish.
struct ConnGuard {
    state: Shared,
    id: u64,
    guest: bool,
    source: String,
    target: PeerId,
}
impl Drop for ConnGuard {
    fn drop(&mut self) {
        let mut s = self.state.lock().unwrap();
        guest_leave(book(&mut s, self.guest), &self.source, &self.target);
        s.pending.remove(&self.id);
    }
}

fn err(code: u64, m: &str) -> CallError {
    call_error(code, Some(m))
}

async fn reserve(state: Shared, call: Call, o: Output) -> Result<Value, CallError> {
    if !call.args.is_empty() {
        return Err(err(CODE_BAD_REQUEST, "no arguments"));
    }
    let peer = call
        .peer
        .clone()
        .ok_or_else(|| err(CODE_BAD_REQUEST, "no peer"))?;
    let (tx, mut rx) = mpsc::channel(RELAY_WISHES);
    let (replaced_tx, mut replaced) = oneshot::channel();
    let generation = {
        let mut s = state.lock().unwrap();
        if !s.reservations.contains_key(&peer) && s.reservations.len() >= RELAY_MAX_RESERVATIONS {
            return Err(err(CODE_TOO_MANY, "reservations"));
        }
        s.next += 1;
        let g = s.next;
        // a new reservation replaces the old one, which ends with DONE
        let new = Reservation {
            generation: g,
            wishes: tx,
            _replaced: replaced_tx,
        };
        s.reservations.insert(peer.clone(), new);
        g
    };
    let _guard = ReservationGuard(state, peer.clone(), generation);
    let end = tokio::time::sleep(RELAY_RESERVATION);
    tokio::pin!(end);
    // the first item confirms the reservation (PLANUNG U2); conn-id 0 is never a wish
    let mut next = (0, peer);
    loop {
        let item = Value::Array(vec![Value::Int(next.0 as i128), Value::Bytes(next.1.0)]);
        // neither the end of the reservation nor its time waits for a holder that takes nothing (RL5)
        tokio::select! {
            sent = output_send(&o, item) => sent?,
            _ = tokio::time::sleep(RELAY_TAKE) => return Err(err(CODE_TIMEOUT, "wishes not taken")),
            _ = &mut replaced => return Ok(Value::Null),
            _ = &mut end => return Ok(Value::Null),
        }
        next = tokio::select! {
            wish = rx.recv() => match wish {
                Some(w) => w,
                None => return Ok(Value::Null),
            },
            _ = &mut replaced => return Ok(Value::Null),
            _ = &mut end => return Ok(Value::Null),
        };
    }
}

/// The connection of a guest has used up its bytes or its time (RF3).
fn guest_limit() -> CallError {
    err(CODE_TOO_MANY, "guest limit")
}

/// Passes the items of one direction on, at most `RELAY_RATE` bytes per second (R6); `budget`:
/// the bytes a guest has left.
async fn pump(from: &Input, to: &Output, budget: Option<&AtomicI64>) -> Result<(), CallError> {
    let ended = |code| err(code, "relayed connection");
    let mut pace = pace(Instant::now());
    loop {
        match input_next(from).await {
            Ok(None) => return Ok(()),
            Ok(Some(Value::Bytes(b))) => {
                let n = b.len() as i64;
                if budget.is_some_and(|l| l.fetch_sub(n, Ordering::Relaxed) < n) {
                    return Err(guest_limit());
                }
                // back pressure by reading slower
                brake(&mut pace, b.len()).await;
                output_send(to, Value::Bytes(b))
                    .await
                    .map_err(|_| ended(CODE_UNREACHABLE))?;
            }
            Ok(Some(_)) => return Err(ended(CODE_BAD_REQUEST)),
            Err(_) => return Err(ended(CODE_UNREACHABLE)),
        }
    }
}

/// Takes a place for a connection; false without a free one. The [`ConnGuard`] gives it back.
fn take_place(
    state: &Shared,
    guest: bool,
    source: &str,
    target: &PeerId,
) -> Result<bool, CallError> {
    let mut s = state.lock().unwrap();
    if !s.reservations.contains_key(target) {
        return Err(err(CODE_UNREACHABLE, NO_RESERVATION));
    }
    Ok(guest_enter(book(&mut s, guest), source, target))
}

async fn connect(
    state: Shared,
    call: Call,
    input: Input,
    output: Output,
) -> Result<Value, CallError> {
    let [Value::Bytes(t)] = call.args.as_slice() else {
        return Err(err(CODE_BAD_REQUEST, "one peer ID"));
    };
    let target = parse_peer_id(t).map_err(|_| err(CODE_BAD_REQUEST, "one peer ID"))?;
    let from = call
        .peer
        .clone()
        .ok_or_else(|| err(CODE_BAD_REQUEST, "no peer"))?;
    if target == from {
        return Err(err(CODE_BAD_REQUEST, "not to oneself"));
    }
    // guests have their own places, so they never take one from a peer with the right (RF4);
    // every attempt counts, so that asking who has a reservation is slow (RF8)
    let guest = call.guest.is_some();
    let source =
        (call.guest.clone()).unwrap_or_else(|| crate::limits::invite_key_relayed(Some(&from)));
    let too_many = || {
        let what = ["relayed connections", "guests"][guest as usize];
        err(CODE_TOO_MANY, what)
    };
    let (limits, left) = {
        let mut s = state.lock().unwrap();
        let book = book(&mut s, guest);
        if !guest_attempt(book, &source, Instant::now()) {
            return Err(too_many());
        }
        (guest.then_some(book.limits), book.left.clone())
    };
    // the admission deadline of a guest rests while its connection runs (8.10)
    let _rest = limits.map(|l| rest_admission(&call.conn, RELAY_ACCEPT_TIMEOUT + l.time));
    let late = tokio::time::Instant::now() + GUEST_PLACE_WAIT;
    loop {
        let mut freed = std::pin::pin!(left.notified());
        freed.as_mut().enable(); // counts from here on, before the look at the places
        if take_place(&state, guest, &source, &target)? {
            break;
        }
        if tokio::time::timeout_at(late, freed).await.is_err() {
            return Err(too_many());
        }
    }
    let (tx, rx) = oneshot::channel();
    let _guard = {
        let mut s = state.lock().unwrap();
        s.next += 1;
        let id = s.next;
        let wishes = s.reservations.get(&target).map(|r| r.wishes.clone());
        let to = target.clone();
        s.pending.insert(id, Pending { target, tx });
        drop(s);
        let guard = ConnGuard {
            state,
            id,
            guest,
            source,
            target: to,
        };
        match wishes.map(|w| w.try_send((id, from))) {
            Some(Ok(())) => guard,
            Some(Err(mpsc::error::TrySendError::Full(_))) => return Err(too_many()),
            _ => return Err(err(CODE_UNREACHABLE, NO_RESERVATION)),
        }
    };
    let (b_in, b_out, done) = match tokio::time::timeout(RELAY_ACCEPT_TIMEOUT, rx).await {
        Ok(Ok(h)) => h,
        _ => return Err(err(CODE_UNREACHABLE, NOT_ACCEPTED)),
    };
    let budget = limits.map(|l| AtomicI64::new(l.bytes as i64));
    let time_up = async {
        match limits {
            Some(l) => tokio::time::sleep(l.time).await,
            None => std::future::pending().await,
        }
    };
    // the end of one side ends both (R6)
    let r = tokio::select! {
        r = pump(&input, &b_out, budget.as_ref()) => r,
        r = pump(&b_in, &output, budget.as_ref()) => r,
        _ = time_up => Err(guest_limit()),
    };
    drop((b_in, b_out));
    let _ = done.send(r.clone());
    r.map(|_| Value::Null)
}

async fn accept(
    state: Shared,
    call: Call,
    input: Input,
    output: Output,
) -> Result<Value, CallError> {
    let [Value::Int(id)] = call.args.as_slice() else {
        return Err(err(CODE_BAD_REQUEST, "one conn-id"));
    };
    let pending = {
        let mut s = state.lock().unwrap();
        let mine = u64::try_from(*id).ok().filter(|id| {
            s.pending
                .get(id)
                .is_some_and(|p| Some(&p.target) == call.peer.as_ref())
        });
        mine.and_then(|id| s.pending.remove(&id))
    };
    // R5: not the own reservation, already taken or unknown: 404 either way
    let p = pending.ok_or_else(|| err(CODE_NOT_FOUND, "conn-id"))?;
    let (done_tx, done_rx) = oneshot::channel();
    if p.tx.send((input, output, done_tx)).is_err() {
        return Err(err(CODE_UNREACHABLE, "caller gone"));
    }
    match done_rx.await {
        Ok(Ok(())) => Ok(Value::Null),
        Ok(Err(e)) => Err(e),
        Err(_) => Err(err(CODE_UNREACHABLE, "caller gone")),
    }
}

fn describe(name: &str) -> Value {
    json_value(&match name {
        "node.relay.reserve" => serde_json::json!({
            "desc": "holds a reservation: every connection wish comes as an item [conn-id, from]; ends after 1 h (12.3)",
            "args": {"t": "tuple", "elems": []},
            "item": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "peer-id"}]},
            "result": {"t": "null"}}),
        "node.relay.connect" => serde_json::json!({
            "desc": "connects to a peer with a reservation; items are the bytes of the inner connection (12.3)",
            "args": {"t": "tuple", "elems": [{"t": "peer-id"}]},
            "input": {"t": "bytes", "max": RELAY_CHUNK}, "item": {"t": "bytes"}, "result": {"t": "null"}}),
        _ => serde_json::json!({
            "desc": "takes a connection wish of the own reservation (12.3)",
            "args": {"t": "tuple", "elems": [{"t": "uint"}]},
            "input": {"t": "bytes", "max": RELAY_CHUNK}, "item": {"t": "bytes"}, "result": {"t": "null"}}),
    })
}

/// `node.relay.reserve`, `node.relay.connect` and `node.relay.accept` (R1) for a node with
/// `"relay": {"serve": true}`.
pub fn relay_methods() -> Vec<ServiceMethod> {
    relay_methods_with(GUEST_LIMITS)
}

/// `relay_methods` with other limits for guests (tests); guests come in only with
/// [`create_service_with`](crate::rpc::create_service_with) and [`RELAY_CONNECT_ID`] (RF1).
pub fn relay_methods_with(guests: GuestLimits) -> Vec<ServiceMethod> {
    relay_methods_of(relay_state(guests))
}

/// `relay_methods` with a state of its own, for a node that removes from it what is over (13.3).
pub(crate) fn relay_methods_of(state: Arc<Mutex<RelayState>>) -> Vec<ServiceMethod> {
    let (s1, s2, s3) = (state.clone(), state.clone(), state);
    vec![
        ServiceMethod {
            name: RELAY_RESERVE.into(),
            id: RELAY_RESERVE_ID,
            describe: Some(describe(RELAY_RESERVE)),
            handler: stream_handler(KIND_OUTPUT, move |call: Call, _i: Input, o: Output| {
                reserve(s1.clone(), call, o)
            }),
        },
        ServiceMethod {
            name: "node.relay.connect".into(),
            id: RELAY_CONNECT_ID,
            describe: Some(describe("node.relay.connect")),
            handler: stream_handler(KIND_DUPLEX, move |call: Call, i: Input, o: Output| {
                connect(s2.clone(), call, i, o)
            }),
        },
        ServiceMethod {
            name: "node.relay.accept".into(),
            id: RELAY_ACCEPT_ID,
            describe: Some(describe("node.relay.accept")),
            handler: stream_handler(KIND_DUPLEX, move |call: Call, i: Input, o: Output| {
                accept(s3.clone(), call, i, o)
            }),
        },
    ]
}

/// A byte stream over the items of an own duplex call (R7), for a handshake on it.
pub fn relay_stream(s: Stream) -> BoxStream {
    relay_stream_heard(s, Arc::default())
}

/// How many bytes one direction may pass on at once, as of `at`.
struct Pace {
    at: Instant,
    credit: f64,
}

fn pace(at: Instant) -> Pace {
    let credit = RELAY_RATE;
    Pace { at, credit }
}

/// How long `n` bytes wait. Whoever sends nothing saves up one second at most (RL6).
fn pace_wait(p: &mut Pace, now: Instant, n: usize) -> Duration {
    let saved = p.credit + now.duration_since(p.at).as_secs_f64() * RELAY_RATE;
    p.at = now;
    p.credit = saved.min(RELAY_RATE) - n as f64;
    Duration::from_secs_f64((-p.credit / RELAY_RATE).max(0.0))
}

/// Waits so long, and not at all below the rate: even a sleep of no length ends only with the next tick of the
/// clock, which is 16 ms under Windows.
async fn brake(p: &mut Pace, n: usize) {
    let wait = pace_wait(p, Instant::now(), n);
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
    }
}

/// The end of a relayed connection that its user holds; `_held` tells the tasks behind it once it is dropped.
struct RelayStream {
    app: tokio::io::DuplexStream,
    _held: oneshot::Sender<()>,
}

impl AsyncRead for RelayStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.app).poll_read(cx, buf)
    }
}

impl AsyncWrite for RelayStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.app).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.app).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.app).poll_shutdown(cx)
    }
}

/// `relay_stream`; `heard` is set with the first item of the other side.
fn relay_stream_heard(s: Stream, heard: Arc<AtomicBool>) -> BoxStream {
    let (app, pumps) = tokio::io::duplex(4 * RELAY_CHUNK);
    let (held, dropped) = oneshot::channel::<()>();
    let (sending, sent) = oneshot::channel::<()>();
    let (mut rd, mut wr) = tokio::io::split(pumps);
    let s = Arc::new(s);
    let (s1, s2) = (s.clone(), s.clone());
    let mut out = tokio::spawn(async move {
        let _sending = sending;
        let mut buf = vec![0u8; RELAY_CHUNK];
        loop {
            match rd.read(&mut buf).await {
                Ok(n) if n > 0 => {
                    if stream_send(&s1, Value::Bytes(buf[..n].to_vec()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                // own end: an empty item ends this direction
                _ => {
                    let _ = stream_send(&s1, Value::Bytes(Vec::new())).await;
                    return;
                }
            }
        }
    });
    let mut inb = tokio::spawn(async move {
        loop {
            let item = stream_recv(&s2).await;
            if matches!(item, Ok(Some(_))) {
                heard.store(true, Ordering::Relaxed);
            }
            match item {
                Ok(Some(Value::Bytes(b))) if !b.is_empty() => {
                    if wr.write_all(&b).await.is_err() {
                        break;
                    }
                }
                // end of the other side, end of the call or error
                _ => break,
            }
        }
        let _ = wr.shutdown().await;
    });
    tokio::spawn(async move {
        let over = async {
            let _ = dropped.await;
            // what was written still goes out, if the other side takes it
            let _ = tokio::time::timeout(RELAY_TAKE, sent).await;
            tokio::time::sleep(RELAY_LINGER).await;
        };
        tokio::select! {
            // both directions are at an end: close the own input (R7)
            _ = async { tokio::join!(&mut out, &mut inb) } => {
                let _ = stream_close_send(&s);
            }
            // nobody is there any more, and the other side does not end: a hard end, else the call would stay
            // open as long as that side likes (RL4)
            _ = over => {
                out.abort();
                inb.abort();
                cancel_entry(&s.c, &s.e);
            }
        }
    });
    Box::new(RelayStream { app, _held: held })
}

/// Connects through a relay to `cfg.remote` (which must have a reservation there) and
/// returns the inner connection after the handshake with HELLOs (R8).
pub async fn relay_connect(
    relay: &RpcConn,
    cfg: &HandshakeConfig<'_>,
    hello: &Hello,
) -> Result<SecureConn, TransportError> {
    relay_connect_then(relay, cfg, hello, None).await
}

/// `relay_connect` over an own connection to the relay, which is closed with the inner
/// connection or on failure (PLANUNG U7).
pub async fn relay_connect_owned(
    relay: RpcConn,
    cfg: &HandshakeConfig<'_>,
    hello: &Hello,
) -> Result<SecureConn, TransportError> {
    let r2 = relay.clone();
    relay_connect_then(&relay, cfg, hello, Some(Box::new(move || close_rpc(&r2)))).await
}

type EndFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, CallError>> + Send>>;

/// The call of one attempt to connect through a relay.
struct Attempt {
    entry: EntryRef,
    end: EndFuture,
    /// anything came from the target
    heard: Arc<AtomicBool>,
}

/// `relay_connect`; `after` runs once when the attempt failed or its inner connection has
/// ended (PLANUNG U7, VM6c).
pub async fn relay_connect_then(
    relay: &RpcConn,
    cfg: &HandshakeConfig<'_>,
    hello: &Hello,
    after: Option<Box<dyn FnOnce() + Send>>,
) -> Result<SecureConn, TransportError> {
    let target = cfg.remote.ok_or(TransportError::Handshake)?.clone();
    // the last attempt, and how opening it went
    let open = Arc::new(Mutex::new(Relaying::Opening));
    let last: Arc<Mutex<Option<Attempt>>> = Arc::default();
    let r = connect_hello_with(
        || {
            let (relay, target) = (relay.clone(), target.clone());
            let (open, last) = (open.clone(), last.clone());
            async move {
                *open.lock().unwrap() = Relaying::Opening;
                *last.lock().unwrap() = None;
                // every attempt (pq: fetching the static key) is a new relayed connection
                let s = match open_relayed(&relay, &target).await {
                    Ok(s) => s,
                    Err(e) => {
                        *open.lock().unwrap() = Relaying::Failed(e);
                        return Err(TransportError::Connection);
                    }
                };
                *open.lock().unwrap() = Relaying::Open;
                let heard = Arc::<AtomicBool>::default();
                *last.lock().unwrap() = Some(Attempt {
                    entry: s.e.clone(),
                    end: Box::pin(crate::rpc::stream_end(&s)),
                    heard: heard.clone(),
                });
                Ok((relay_stream_heard(s, heard), None))
            }
        },
        cfg,
        hello,
    )
    .await;
    let mut last = last.lock().unwrap().take();
    let r = match r {
        Ok(sc) => Ok(sc),
        Err(e) => {
            // if the relay did not connect, the error says why (RF6), perhaps a moment later
            if let Some(a) = last.as_mut() {
                let wait = match a.heard.load(Ordering::Relaxed) {
                    true => Duration::ZERO,
                    false => RELAY_REASON_WAIT,
                };
                if let Ok(Err(e)) = tokio::time::timeout(wait, &mut a.end).await {
                    *open.lock().unwrap() = Relaying::Failed(e);
                }
                cancel_entry(relay, &a.entry); // hard end: the relay ends the other side too
            }
            let why = relay_refusal(relay, &open.lock().unwrap());
            Err(why.map_or(e, TransportError::Relay))
        }
    };
    if let Some(after) = after {
        match (&r, last) {
            (Ok(_), Some(a)) => {
                tokio::spawn(async move {
                    let _ = a.end.await;
                    after();
                });
            }
            _ => after(),
        }
    }
    r.map(|mut sc| {
        sc.relayed = true;
        sc.relay = relay.peer.clone();
        sc
    })
}

/// Calls `node.relay.reserve`, quiet from the start like a hold (VM10): nothing goes over an idle
/// connection to the relay.
async fn open_reservation(relay: &RpcConn) -> Result<Stream, CallError> {
    let ms = remote_manifest(relay).await?;
    let m = find_method(&ms, RELAY_RESERVE)
        .ok_or_else(|| call_error(CODE_NOT_FOUND, Some(RELAY_RESERVE)))?;
    let e = open_call_with(relay, m.id, KIND_OUTPUT, vec![], true, true).await?;
    Ok(Stream {
        c: relay.clone(),
        e,
    })
}

/// A running call of `node.relay.accept` over this connection to the relay.
struct Accepting(RpcConn);

/// Counts one more; `None`: there are [`RELAY_ACCEPTS`] already.
fn accepting(relay: &RpcConn) -> Option<Accepting> {
    let before = relay.accepting.fetch_add(1, Ordering::Relaxed);
    let one = Accepting(relay.clone());
    (before < RELAY_ACCEPTS).then_some(one)
}

impl Drop for Accepting {
    fn drop(&mut self) {
        self.0.accepting.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Holds a reservation at a relay and serves every accepted wish like an incoming
/// connection of `node` (limits, admission, rights; without IP, R8). `on_reserved` runs once
/// the relay confirms the reservation (U2). The task ends with the reservation (after 1 h,
/// replacement or error); the node renews it (U4).
pub fn relay_listen(
    relay: RpcConn,
    node: NodeShared,
    on_reserved: Option<Box<dyn Fn() + Send + Sync>>,
) -> JoinHandle<Result<(), CallError>> {
    tokio::spawn(async move {
        let r = open_reservation(&relay).await?;
        let mut second = (tokio::time::Instant::now(), 0);
        while let Some(item) = stream_recv(&r).await? {
            let Value::Array(a) = item else { continue };
            let Some(id) = a.first().cloned() else {
                continue;
            };
            if id == Value::Int(0) {
                if let Some(f) = &on_reserved {
                    f();
                }
                continue;
            }
            // a relay that lies gets no more calls and connections than one that does not (RL4)
            let Some(running) = accepting(&relay) else {
                continue;
            };
            // above the rate the wishes wait, first here and then at the relay (RL2)
            if second.0.elapsed() >= Duration::from_secs(1) {
                second = (tokio::time::Instant::now(), 0);
            }
            second.1 += 1;
            if second.1 > RELAY_ACCEPT_RATE {
                tokio::time::sleep_until(second.0 + Duration::from_secs(1)).await;
                second = (tokio::time::Instant::now(), 1);
            }
            let node = node.clone();
            tokio::spawn(async move {
                let relay = &running.0;
                if let Ok(s) = open_stream_name(relay, "node.relay.accept", vec![id]).await {
                    let end = crate::rpc::stream_end(&s);
                    serve_conn_relayed(&node, relay_stream(s), relay.peer.as_ref());
                    let _ = end.await;
                }
            });
        }
        crate::rpc::stream_result(&r).await.map(|_| ())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Below the rate an item goes on at once, without a tick of the clock.
    #[tokio::test]
    async fn no_wait_below_the_rate() {
        async fn at_once(p: &mut Pace, n: usize) -> bool {
            let mut f = std::pin::pin!(brake(p, n));
            std::future::poll_fn(|cx| Poll::Ready(f.as_mut().poll(cx).is_ready())).await
        }
        let mut p = pace(Instant::now());
        for _ in 0..5 {
            assert!(at_once(&mut p, 10_000).await);
        }
        assert!(!at_once(&mut p, RELAY_RATE as usize).await, "over the rate");
    }

    // RL6: a connection saves up one second at most.
    #[test]
    fn a_second_saved_up() {
        let start = Instant::now();
        let mut p = pace(start);
        let mut now = start + Duration::from_secs(3600);
        let mut passed = |until: Duration| {
            let mut n = 0;
            loop {
                let mut next = Pace { ..p };
                let wait = pace_wait(&mut next, now, 10_000);
                if now + wait > start + until {
                    return n;
                }
                (p, now, n) = (next, now + wait, n + 10_000);
            }
        };
        let hour = Duration::from_secs(3600);
        assert_eq!(
            passed(hour) as f64,
            RELAY_RATE,
            "after an hour without a byte"
        );
        let more = passed(hour + Duration::from_secs(1)) as f64;
        assert!(
            (more - RELAY_RATE).abs() <= 20_000.0,
            "{more} a second later"
        );
    }
}
