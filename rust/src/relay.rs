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
    GUEST_LIMITS, GuestBook, GuestLimits, NO_RESERVATION, NOT_ACCEPTED, RELAY_REASON_WAIT,
    Relaying, guest_attempt, guest_book, guest_enter, guest_leave, open_relayed, relay_refusal,
    sweep_guests,
};
use crate::identity::{PeerId, parse_peer_id};
use crate::limits::{NodeShared, serve_conn_relayed};
use crate::manifest::{KIND_DUPLEX, KIND_OUTPUT, find_method};
use crate::noise::HandshakeConfig;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_NOT_FOUND, CODE_TOO_MANY, CODE_UNREACHABLE, Call, CallError, EntryRef,
    Input, Output, RpcConn, ServiceMethod, Stream, call_error, close_rpc, input_next,
    open_stream_name, output_send, remote_manifest, stream_close_send, stream_handler, stream_recv,
    stream_send,
};
use crate::rpc_access::rest_admission;
use crate::rpc_outbound::{cancel_entry, open_call_with};
use crate::schema::json_value;
use crate::transport::{BoxStream, SecureConn, TransportError, connect_hello_with};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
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
/// At most this many relayed connections at the same time.
pub const RELAY_MAX_CONNECTIONS: usize = 256;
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

pub(crate) struct RelayState {
    /// per target: generation and the channel to its `node.relay.reserve`
    reservations: HashMap<PeerId, (u64, mpsc::UnboundedSender<(u64, PeerId)>)>,
    pending: HashMap<u64, Pending>,
    next: u64,
    /// without those of guests
    connections: usize,
    guests: GuestBook,
}

type Shared = Arc<Mutex<RelayState>>;

/// The empty state of a relay with these limits for guests.
pub(crate) fn relay_state(guests: GuestLimits) -> Arc<Mutex<RelayState>> {
    Arc::new(Mutex::new(RelayState {
        reservations: HashMap::new(),
        pending: HashMap::new(),
        next: 0,
        connections: 0,
        guests: guest_book(guests),
    }))
}

/// Removes what limits the guests no more (13.3).
pub(crate) fn sweep_relay(state: &Mutex<RelayState>, now: Instant) {
    sweep_guests(&mut state.lock().unwrap().guests, now);
}

/// Removes a reservation when its call ends, unless a newer one replaced it.
struct ReservationGuard(Shared, PeerId, u64);
impl Drop for ReservationGuard {
    fn drop(&mut self) {
        let mut s = self.0.lock().unwrap();
        if s.reservations
            .get(&self.1)
            .is_some_and(|(g, _)| *g == self.2)
        {
            s.reservations.remove(&self.1);
        }
    }
}

/// Frees the place of a relayed connection, for a guest that of its source and target, and a
/// pending wish.
struct ConnGuard(Shared, u64, Option<(String, PeerId)>);
impl Drop for ConnGuard {
    fn drop(&mut self) {
        let mut s = self.0.lock().unwrap();
        match &self.2 {
            Some((from, to)) => guest_leave(&mut s.guests, from, to),
            None => s.connections -= 1,
        }
        s.pending.remove(&self.1);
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
    let (tx, mut rx) = mpsc::unbounded_channel();
    let generation = {
        let mut s = state.lock().unwrap();
        if !s.reservations.contains_key(&peer) && s.reservations.len() >= RELAY_MAX_RESERVATIONS {
            return Err(err(CODE_TOO_MANY, "reservations"));
        }
        s.next += 1;
        let g = s.next;
        // a new reservation replaces the old one: its channel closes, it ends with DONE
        s.reservations.insert(peer.clone(), (g, tx));
        g
    };
    let _guard = ReservationGuard(state, peer.clone(), generation);
    // the first item confirms the reservation (PLANUNG U2); conn-id 0 is never a wish
    output_send(&o, Value::Array(vec![Value::Int(0), Value::Bytes(peer.0)])).await?;
    let end = tokio::time::sleep(RELAY_RESERVATION);
    tokio::pin!(end);
    loop {
        tokio::select! {
            wish = rx.recv() => match wish {
                Some((id, from)) => {
                    output_send(&o, Value::Array(vec![Value::Int(id as i128), Value::Bytes(from.0)])).await?;
                }
                None => return Ok(Value::Null),
            },
            _ = &mut end => return Ok(Value::Null),
        }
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
    let start = Instant::now();
    let mut bytes = 0f64;
    loop {
        match input_next(from).await {
            Ok(None) => return Ok(()),
            Ok(Some(Value::Bytes(b))) => {
                bytes += b.len() as f64;
                let n = b.len() as i64;
                if budget.is_some_and(|l| l.fetch_sub(n, Ordering::Relaxed) < n) {
                    return Err(guest_limit());
                }
                // one second of burst, then back pressure by reading slower
                let due = start + Duration::from_secs_f64((bytes / RELAY_RATE - 1.0).max(0.0));
                tokio::time::sleep_until(due.into()).await;
                output_send(to, Value::Bytes(b))
                    .await
                    .map_err(|_| ended(CODE_UNREACHABLE))?;
            }
            Ok(Some(_)) => return Err(ended(CODE_BAD_REQUEST)),
            Err(_) => return Err(ended(CODE_UNREACHABLE)),
        }
    }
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
    let guest = call.guest.clone();
    let mut limits = None;
    if let Some(source) = &guest {
        let mut s = state.lock().unwrap();
        if !guest_attempt(&mut s.guests, source, Instant::now()) {
            return Err(err(CODE_TOO_MANY, "guests"));
        }
        limits = Some(s.guests.limits);
    }
    // the admission deadline of a guest rests while its connection runs (8.10)
    let _rest = limits.map(|l| rest_admission(&call.conn, RELAY_ACCEPT_TIMEOUT + l.time));
    let (tx, rx) = oneshot::channel();
    let _guard = {
        let mut s = state.lock().unwrap();
        if guest.is_none() && s.connections >= RELAY_MAX_CONNECTIONS {
            return Err(err(CODE_TOO_MANY, "relayed connections"));
        }
        let Some((_, reservation)) = s.reservations.get(&target) else {
            return Err(err(CODE_UNREACHABLE, NO_RESERVATION));
        };
        let reservation = reservation.clone();
        if let Some(source) = &guest
            && !guest_enter(&mut s.guests, source, &target)
        {
            return Err(err(CODE_TOO_MANY, "guests"));
        }
        s.next += 1;
        let id = s.next;
        if guest.is_none() {
            s.connections += 1;
        }
        let place = guest.map(|source| (source, target.clone()));
        s.pending.insert(id, Pending { target, tx });
        drop(s);
        let guard = ConnGuard(state, id, place);
        if reservation.send((id, from)).is_err() {
            return Err(err(CODE_UNREACHABLE, NO_RESERVATION));
        }
        guard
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

/// `relay_stream`; `heard` is set with the first item of the other side.
fn relay_stream_heard(s: Stream, heard: Arc<AtomicBool>) -> BoxStream {
    let (app, pumps) = tokio::io::duplex(4 * RELAY_CHUNK);
    let (mut rd, mut wr) = tokio::io::split(pumps);
    let s = Arc::new(s);
    let (s1, s2) = (s.clone(), s.clone());
    let out = tokio::spawn(async move {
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
    let inb = tokio::spawn(async move {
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
        let _ = tokio::join!(out, inb);
        // both directions are at an end: close the own input (R7)
        let _ = stream_close_send(&s);
    });
    Box::new(app)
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
            let (relay, node) = (relay.clone(), node.clone());
            tokio::spawn(async move {
                if let Ok(s) = open_stream_name(&relay, "node.relay.accept", vec![id]).await {
                    serve_conn_relayed(&node, relay_stream(s), relay.peer.as_ref());
                }
            });
        }
        crate::rpc::stream_result(&r).await.map(|_| ())
    })
}
