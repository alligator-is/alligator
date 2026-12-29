//! Port forwarding (SPEC 12.6, PLANUNG PW): programs that do not know Alligator reach a TCP target
//! behind a node. The targets have names in `node.json` (`"forward": {"ssh": "127.0.0.1:22"}`); a
//! caller only gives a name. One TCP connection is one duplex call of `node.forward.open`; its
//! items are the bytes, an empty one ends one direction (as with the relay, 12.3). Same behaviour
//! as js/src/forward.ts and go/forward.go.

use crate::authorizer::authorizer_version;
use crate::cbor::Value;
use crate::manifest::KIND_DUPLEX;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_CANCELED, CODE_FORBIDDEN, CODE_NOT_FOUND, CODE_TIMEOUT, CODE_TOO_MANY,
    CODE_UNREACHABLE, Call, CallError, RpcConn, ServiceMethod, Stream, call_error,
    open_stream_name, stream_close_send, stream_handler, stream_recv, stream_result, stream_send,
};
use crate::rpc_access::{Right, right_to};
use crate::rpc_rights::{Undecided, audit_ended, goes_on_undecided};
use crate::schema::json_value;
use crate::transport::tune_tcp;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;

/// Name of the method that opens a target.
pub const FORWARD_OPEN: &str = "node.forward.open";
/// Its default ID (SPEC 7.1).
pub const FORWARD_OPEN_ID: u64 = 93;
/// Largest item of the byte stream.
pub const FORWARD_CHUNK: usize = 16 * 1024;

/// Limits and waiting times of the forwarding (SPEC 9.2, 12.6).
#[derive(Debug, Clone, Copy)]
pub struct ForwardLimits {
    /// Most connections to one target at the same time; above it `ERROR 429`.
    pub open: usize,
    /// The target must accept within this time.
    pub connect: Duration,
    /// One direction has ended and nothing more comes in the other for this long: the call ends.
    pub half: Duration,
    /// How often the node looks whether roots, group rights or revocations have changed.
    pub look: Duration,
    /// At the latest after this time it asks for the right again without a change.
    pub ask: Duration,
}

/// The limits of a node.
pub const FORWARD_LIMITS: ForwardLimits = ForwardLimits {
    open: 64,
    connect: Duration::from_secs(10),
    half: Duration::from_secs(300),
    look: Duration::from_secs(2),
    ask: Duration::from_secs(10),
};

fn err(code: u64, m: &str) -> CallError {
    call_error(code, Some(m))
}

/// The place of a connection to a target; free again when dropped.
struct Place(Arc<Mutex<HashMap<String, usize>>>, String);

impl Drop for Place {
    fn drop(&mut self) {
        let mut open = self.0.lock().unwrap();
        if let Some(n) = open.get_mut(&self.1) {
            *n -= 1;
            if *n == 0 {
                open.remove(&self.1);
            }
        }
    }
}

/// A TCP connection that ends with a reset when dropped, unless both directions have ended: the
/// program behind it must not take an error for a normal end.
struct HardEnd(TcpStream, bool);

impl Drop for HardEnd {
    fn drop(&mut self) {
        if !self.1 {
            let s = socket2::SockRef::from(&self.0);
            s.set_linger(Some(Duration::ZERO)).ok();
        }
    }
}

/// When bytes last moved, and whether one direction has ended.
struct Progress(Mutex<(Instant, bool)>);

impl Progress {
    fn new() -> Progress {
        Progress(Mutex::new((Instant::now(), false)))
    }
    fn moved(&self) {
        self.0.lock().unwrap().0 = Instant::now();
    }
    fn half(&self) {
        self.0.lock().unwrap().1 = true;
    }
}

/// Passes the bytes of a connection and the items of a call on, until both directions have ended;
/// `lost` is the error when the connection breaks.
async fn pass_bytes(
    s: &Stream,
    mut rd: impl AsyncRead + Unpin,
    mut wr: impl AsyncWrite + Unpin,
    p: &Progress,
    lost: fn() -> CallError,
) -> Result<(), CallError> {
    let up = async {
        loop {
            match stream_recv(s).await? {
                None => break,
                Some(Value::Bytes(b)) if b.is_empty() => break,
                Some(Value::Bytes(b)) => {
                    wr.write_all(&b).await.map_err(|_| lost())?;
                    // a buffered writer (standard output) shows it at once
                    wr.flush().await.map_err(|_| lost())?;
                }
                Some(_) => return Err(err(CODE_BAD_REQUEST, "bytes only")),
            }
            p.moved();
        }
        // all bytes are written: what goes wrong from here on loses none
        let _ = wr.shutdown().await;
        p.half();
        Ok(())
    };
    let down = async {
        let mut buf = vec![0u8; FORWARD_CHUNK];
        loop {
            let n = rd.read(&mut buf).await.map_err(|_| lost())?;
            stream_send(s, Value::Bytes(buf[..n].to_vec())).await?;
            if n == 0 {
                break;
            }
            p.moved();
        }
        p.half();
        Ok(())
    };
    tokio::try_join!(up, down).map(|_| ())
}

/// `node.forward.open` for a node with `"forward"` in `node.json`: the targets from there, already
/// checked. While a connection runs, the node keeps asking whether the caller still has the right.
pub fn forward_methods(targets: &BTreeMap<String, String>) -> Vec<ServiceMethod> {
    forward_methods_with(targets, FORWARD_LIMITS)
}

/// `forward_methods` with other limits (for tests).
pub fn forward_methods_with(
    targets: &BTreeMap<String, String>,
    limits: ForwardLimits,
) -> Vec<ServiceMethod> {
    let targets = Arc::new(targets.clone());
    let open: Arc<Mutex<HashMap<String, usize>>> = Arc::default();
    vec![ServiceMethod {
        name: FORWARD_OPEN.into(),
        id: FORWARD_OPEN_ID,
        describe: Some(json_value(&serde_json::json!({
            "desc": "opens a TCP connection to a named target of the node; items are its bytes, an empty one ends one direction (12.6)",
            "args": {"t": "tuple", "elems": [{"t": "str", "desc": "name of the target"}]},
            "input": {"t": "bytes", "max": FORWARD_CHUNK},
            "item": {"t": "bytes"},
            "result": {"t": "null"}}))),
        handler: stream_handler(KIND_DUPLEX, move |call: Call, input, _out| {
            let (targets, open) = (targets.clone(), open.clone());
            async move {
                let [Value::Text(name)] = call.args.as_slice() else {
                    return Err(err(CODE_BAD_REQUEST, "one name"));
                };
                let target = targets
                    .get(name)
                    .ok_or_else(|| err(CODE_NOT_FOUND, "no such target"))?;
                let _place = {
                    let mut o = open.lock().unwrap();
                    let n = o.entry(name.clone()).or_default();
                    if *n >= limits.open {
                        return Err(err(CODE_TOO_MANY, "forwarded connections"));
                    }
                    *n += 1;
                    drop(o);
                    Place(open, name.clone())
                };
                let p = Progress::new();
                tokio::select! {
                    r = to_target(target, &limits, &input.s, &p) => r.map(|()| Value::Null),
                    e = right_gone(&call, &limits, &p) => Err(e),
                }
            }
        }),
    }]
}

async fn to_target(
    target: &str,
    limits: &ForwardLimits,
    s: &Stream,
    p: &Progress,
) -> Result<(), CallError> {
    let tcp = match tokio::time::timeout(limits.connect, TcpStream::connect(target)).await {
        Ok(Ok(tcp)) => tcp,
        _ => return Err(err(CODE_UNREACHABLE, "target not reachable")),
    };
    p.moved();
    tune_tcp(&tcp);
    let mut tcp = HardEnd(tcp, false);
    let lost = || err(CODE_UNREACHABLE, "target connection lost");
    let (rd, wr) = tcp.0.split();
    pass_bytes(s, rd, wr, p, lost).await?;
    tcp.1 = true;
    Ok(())
}

/// Waits until the caller has the right no more (12.6) or a half open connection has stayed
/// silent (9.2); returns the error the call then ends with.
async fn right_gone(call: &Call, limits: &ForwardLimits, p: &Progress) -> CallError {
    let version = || {
        let a = call.conn.access.as_ref()?;
        Some(authorizer_version(&a.authorizer.lock().unwrap()))
    };
    let (mut known, mut asked) = (version(), Instant::now());
    let mut undecided = Undecided::default();
    loop {
        tokio::time::sleep(limits.look).await;
        let (at, half) = *p.0.lock().unwrap();
        if half && at.elapsed() >= limits.half {
            return err(CODE_TIMEOUT, "half open");
        }
        let seen = version();
        if seen.is_none() || (seen == known && asked.elapsed() < limits.ask) {
            continue;
        }
        match right_to(&call.conn, FORWARD_OPEN, KIND_DUPLEX, &call.args) {
            r if goes_on_undecided(&mut undecided, r) => {}
            Right::Allow => (known, asked) = (seen, Instant::now()),
            r => {
                audit_ended(&call.conn, r, FORWARD_OPEN);
                return call_error(CODE_FORBIDDEN, None);
            }
        }
    }
}

/// Opens the target `name` of another node and passes bytes there and back, e.g. from standard
/// input and to standard output, until both directions have ended.
pub async fn forward_to(
    conn: &RpcConn,
    name: &str,
    rd: impl AsyncRead + Unpin,
    wr: impl AsyncWrite + Unpin,
) -> Result<(), CallError> {
    let s = open_stream_name(conn, FORWARD_OPEN, vec![Value::Text(name.into())]).await?;
    let lost = || err(CODE_CANCELED, "connection of the program lost");
    pass_bytes(&s, rd, wr, &Progress::new(), lost).await?;
    let _ = stream_close_send(&s); // the other side may have been faster
    stream_result(&s).await.map(|_| ())
}

/// `forward_to` for a TCP connection, which is reset with an error (of the call or its own). A
/// listener for programs of this computer calls it for each connection: who can reach it uses the
/// rights of this node.
pub async fn forward_tcp(conn: &RpcConn, name: &str, tcp: TcpStream) -> Result<(), CallError> {
    tune_tcp(&tcp);
    let mut tcp = HardEnd(tcp, false);
    let (rd, wr) = tcp.0.split();
    forward_to(conn, name, rd, wr).await?;
    tcp.1 = true;
    Ok(())
}
