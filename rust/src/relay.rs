//! Relay (SPEC 13.3, PLANUNG 67 step 4b.3, R1–R9): a node with `"relay": {"serve": true}`
//! connects two peers that cannot reach each other directly. The target holds
//! `node.relay.reserve` open; the caller calls `node.relay.connect`; the target takes the
//! wish with `node.relay.accept`. The relay passes the `bstr` items of both duplex calls on
//! unchanged; inside runs a complete Alligator connection, encrypted end to end.
//!
//! The byte stream over items (R7): chunks of at most 16 KiB, an empty `bstr` ends one
//! direction (like FIN in TCP).

use crate::Hello;
use crate::cbor::Value;
use crate::identity::{PeerId, parse_peer_id};
use crate::limits::{NodeShared, serve_conn_relayed};
use crate::manifest::{KIND_DUPLEX, KIND_OUTPUT};
use crate::noise::HandshakeConfig;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_NOT_FOUND, CODE_TOO_MANY, CODE_UNREACHABLE, Call, CallError, Input,
    Output, RpcConn, ServiceMethod, Stream, call_error, close_rpc, input_next, open_stream_name,
    output_send, stream_close_send, stream_handler, stream_recv, stream_send,
};
use crate::schema::json_value;
use crate::transport::{BoxStream, SecureConn, TransportError, connect_hello_with};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

/// Default IDs (SPEC 7.1; 61 and 62 are for `node.nat.punch` and `node.nat.sync`).
pub const RELAY_RESERVE_ID: u64 = 63;
/// Default ID of `node.relay.connect [target]` (13.3): connect to a peer over the relay.
pub const RELAY_CONNECT_ID: u64 = 64;
/// Default ID of `node.relay.accept [conn-id]` (13.3): accept a connection request.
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
type Handover = (Input, Output, oneshot::Sender<Result<(), u64>>);

struct Pending {
    target: PeerId,
    tx: oneshot::Sender<Handover>,
}

#[derive(Default)]
struct RelayState {
    /// per target: generation and the channel to its `node.relay.reserve`
    reservations: HashMap<PeerId, (u64, mpsc::UnboundedSender<(u64, PeerId)>)>,
    pending: HashMap<u64, Pending>,
    next: u64,
    connections: usize,
}

type Shared = Arc<Mutex<RelayState>>;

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

/// Frees the place of a relayed connection and a pending wish.
struct ConnGuard(Shared, u64);
impl Drop for ConnGuard {
    fn drop(&mut self) {
        let mut s = self.0.lock().unwrap();
        s.connections -= 1;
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

/// Passes the items of one direction on, at most `RELAY_RATE` bytes per second (R6).
async fn pump(from: &Input, to: &Output) -> Result<(), u64> {
    let start = Instant::now();
    let mut bytes = 0f64;
    loop {
        match input_next(from).await {
            Ok(None) => return Ok(()),
            Ok(Some(Value::Bytes(b))) => {
                bytes += b.len() as f64;
                // one second of burst, then back pressure by reading slower
                let due = start + Duration::from_secs_f64((bytes / RELAY_RATE - 1.0).max(0.0));
                tokio::time::sleep_until(due.into()).await;
                output_send(to, Value::Bytes(b))
                    .await
                    .map_err(|_| CODE_UNREACHABLE)?;
            }
            Ok(Some(_)) => return Err(CODE_BAD_REQUEST),
            Err(_) => return Err(CODE_UNREACHABLE),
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
    let (tx, rx) = oneshot::channel();
    let id = {
        let mut s = state.lock().unwrap();
        if s.connections >= RELAY_MAX_CONNECTIONS {
            return Err(err(CODE_TOO_MANY, "relayed connections"));
        }
        let Some((_, reservation)) = s.reservations.get(&target) else {
            return Err(err(CODE_UNREACHABLE, "no reservation"));
        };
        let reservation = reservation.clone();
        s.next += 1;
        let id = s.next;
        if reservation.send((id, from)).is_err() {
            return Err(err(CODE_UNREACHABLE, "no reservation"));
        }
        s.pending.insert(id, Pending { target, tx });
        s.connections += 1;
        id
    };
    let _guard = ConnGuard(state, id);
    let (b_in, b_out, done) = match tokio::time::timeout(RELAY_ACCEPT_TIMEOUT, rx).await {
        Ok(Ok(h)) => h,
        _ => return Err(err(CODE_UNREACHABLE, "not accepted")),
    };
    // the end of one side ends both (R6)
    let r = tokio::select! {
        r = pump(&input, &b_out) => r,
        r = pump(&b_in, &output) => r,
    };
    drop((b_in, b_out));
    let _ = done.send(r);
    match r {
        Ok(()) => Ok(Value::Null),
        Err(code) => Err(err(code, "relayed connection")),
    }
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
        Ok(Err(code)) => Err(err(code, "relayed connection")),
        Err(_) => Err(err(CODE_UNREACHABLE, "caller gone")),
    }
}

fn describe(name: &str) -> Value {
    json_value(&match name {
        "node.relay.reserve" => serde_json::json!({
            "desc": "holds a reservation: every connection wish comes as an item [conn-id, from]; ends after 1 h (13.3)",
            "args": {"t": "tuple", "elems": []},
            "item": {"t": "tuple", "elems": [{"t": "uint"}, {"t": "peer-id"}]},
            "result": {"t": "null"}}),
        "node.relay.connect" => serde_json::json!({
            "desc": "connects to a peer with a reservation; items are the bytes of the inner connection (13.3)",
            "args": {"t": "tuple", "elems": [{"t": "peer-id"}]},
            "input": {"t": "bytes", "max": RELAY_CHUNK}, "item": {"t": "bytes"}, "result": {"t": "null"}}),
        _ => serde_json::json!({
            "desc": "takes a connection wish of the own reservation (13.3)",
            "args": {"t": "tuple", "elems": [{"t": "uint"}]},
            "input": {"t": "bytes", "max": RELAY_CHUNK}, "item": {"t": "bytes"}, "result": {"t": "null"}}),
    })
}

/// `node.relay.reserve`, `node.relay.connect` and `node.relay.accept` (R1) for a node with
/// `"relay": {"serve": true}`.
pub fn relay_methods() -> Vec<ServiceMethod> {
    let state: Shared = Arc::default();
    let (s1, s2, s3) = (state.clone(), state.clone(), state);
    vec![
        ServiceMethod {
            name: "node.relay.reserve".into(),
            id: RELAY_RESERVE_ID,
            describe: Some(describe("node.relay.reserve")),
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
            match stream_recv(&s2).await {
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

fn peer_bytes(p: &PeerId) -> Value {
    Value::Bytes(p.0.clone())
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

/// `relay_connect`; `after` runs once when the attempt failed or its inner connection has
/// ended (PLANUNG U7, VM6c).
pub async fn relay_connect_then(
    relay: &RpcConn,
    cfg: &HandshakeConfig<'_>,
    hello: &Hello,
    after: Option<Box<dyn FnOnce() + Send>>,
) -> Result<SecureConn, TransportError> {
    let target = cfg.remote.ok_or(TransportError::Handshake)?.clone();
    let last: Arc<Mutex<Option<EndFuture>>> = Arc::default();
    let r = connect_hello_with(
        || {
            let (relay, target, last) = (relay.clone(), target.clone(), last.clone());
            async move {
                // every attempt (pq: fetching the static key) is a new relayed connection
                let s = open_stream_name(&relay, "node.relay.connect", vec![peer_bytes(&target)])
                    .await
                    .map_err(|_| TransportError::Connection)?;
                *last.lock().unwrap() = Some(Box::pin(crate::rpc::stream_end(&s)));
                Ok((relay_stream(s), None))
            }
        },
        cfg,
        hello,
    )
    .await;
    if let Some(after) = after {
        let end = last.lock().unwrap().take();
        match (&r, end) {
            (Ok(_), Some(end)) => {
                tokio::spawn(async move {
                    let _ = end.await;
                    after();
                });
            }
            _ => after(),
        }
    }
    r.map(|mut sc| {
        sc.relayed = true;
        sc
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
        let r = open_stream_name(&relay, "node.relay.reserve", vec![]).await?;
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
