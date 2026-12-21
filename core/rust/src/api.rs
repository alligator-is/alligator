//! Call API for applications (SPEC 6, shape of the libraries; phase 2, step 2.5r):
//! one function per kind of method.
//!
//! ```ignore
//! let n = call(&conn, "add", vec![1.into(), 2.into()]).await?;          // kind 0
//! notify(&conn, "log", vec!["hi".into()]).await?;                      // kind 4
//! let s = source(&conn, "count", vec![10.into()]).await?;              // kind 2
//! while let Some(v) = stream_recv(&s).await? { … }
//! let r = stream_result(&s).await?;
//! let sum = sink(&conn, "sum", vec![], items).await?;                  // kind 1
//! let d = duplex(&conn, "pipe", vec![]).await?;                        // kind 3:
//! // stream_send, stream_close_send, stream_recv, stream_result
//! ```
//!
//! The method is its name (from the remote side's manifest) or its ID. Via the name the
//! library checks the kind and rejects a wrong call locally with 400, without
//! sending. Cancellation via `drop`: a dropped call or stream sends ERROR 499.

use crate::cbor::Value;
use crate::frames::MAX_FRAME_UINT;
use crate::manifest::{KIND_CALL, KIND_DUPLEX, KIND_INPUT, KIND_NOTIFY, KIND_OUTPUT, find_method};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_NOT_FOUND, CallError, RpcConn, Stream, call_error, invoke, notify_id,
    open_stream, remote_manifest, stream_close_send, stream_ended, stream_result, stream_send,
};

/// A method: its name or its ID.
#[derive(Clone, Debug, PartialEq)]
pub enum MethodRef {
    Name(String),
    Id(u64),
}

impl From<&str> for MethodRef {
    fn from(s: &str) -> Self {
        MethodRef::Name(s.into())
    }
}

impl From<String> for MethodRef {
    fn from(s: String) -> Self {
        MethodRef::Name(s)
    }
}

impl From<u64> for MethodRef {
    fn from(id: u64) -> Self {
        MethodRef::Id(id)
    }
}

/// For numbers without a type annotation (`call(&conn, 10, …)`); negative IDs do not exist.
impl From<i32> for MethodRef {
    fn from(id: i32) -> Self {
        MethodRef::Id(u64::try_from(id).unwrap_or(u64::MAX))
    }
}

fn kind_name(kind: u8) -> &'static str {
    match kind {
        KIND_CALL => "call",
        KIND_INPUT => "sink",
        KIND_OUTPUT => "source",
        KIND_DUPLEX => "duplex",
        KIND_NOTIFY => "notify",
        _ => "?",
    }
}

/// Resolves name or ID and checks the kind via the name (SPEC 6.2).
async fn method_id(c: &RpcConn, m: MethodRef, kind: u8) -> Result<u64, CallError> {
    let name = match m {
        MethodRef::Id(id) if id <= MAX_FRAME_UINT => return Ok(id),
        MethodRef::Id(_) => return Err(call_error(CODE_BAD_REQUEST, Some("invalid ID"))),
        MethodRef::Name(n) => n,
    };
    let ms = remote_manifest(c).await?;
    let found = find_method(&ms, &name).ok_or_else(|| call_error(CODE_NOT_FOUND, Some(&name)))?;
    if found.kind != kind {
        let text = format!(
            "{name} is {}, not {}",
            kind_name(found.kind),
            kind_name(kind)
        );
        return Err(call_error(CODE_BAD_REQUEST, Some(&text)));
    }
    Ok(found.id)
}

/// Calls a method with kind 0 and waits for the result.
pub async fn call(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<Value, CallError> {
    let id = method_id(c, m.into(), KIND_CALL).await?;
    invoke(c, id, args).await
}

/// Sends a NOTIFY (kind 4): no reply; the sender does not learn whether it arrives.
pub async fn notify(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<(), CallError> {
    let id = method_id(c, m.into(), KIND_NOTIFY).await?;
    notify_id(c, id, args).await
}

async fn open(c: &RpcConn, m: MethodRef, kind: u8, args: Vec<Value>) -> Result<Stream, CallError> {
    let id = method_id(c, m, kind).await?;
    open_stream(c, id, kind, args).await
}

/// Calls a method with kind 2: items with `stream_recv`, result with
/// `stream_result`. `drop` of the stream cancels (ERROR 499).
pub async fn source(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    open(c, m.into(), KIND_OUTPUT, args).await
}

/// Calls a method with kind 3: `stream_send` and `stream_close_send` for the
/// input, `stream_recv` for the output, `stream_result` for the result. Sending and
/// reading work concurrently (both take `&Stream`).
pub async fn duplex(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    open(c, m.into(), KIND_DUPLEX, args).await
}

/// Calls a method with kind 1: sends all items from `input`, closes the input
/// and returns the result. If the callee ends earlier (SPEC 6.2), sending stops
/// and its result counts. For input that only arises bit by bit: `sink_open`
/// … `stream_send` … `stream_close_send`.
pub async fn sink(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
    input: impl IntoIterator<Item = Value>,
) -> Result<Value, CallError> {
    let s = sink_open(c, m, args).await?;
    for v in input {
        if stream_ended(&s) {
            break;
        }
        if let Err(err) = stream_send(&s, v).await {
            if stream_ended(&s) {
                break; // the callee has already replied
            }
            return Err(err); // drop of the stream cancels
        }
    }
    if !stream_ended(&s) {
        stream_close_send(&s)?;
    }
    stream_result(&s).await
}

/// Opens a method with kind 1 without sending any items yet.
pub async fn sink_open(
    c: &RpcConn,
    m: impl Into<MethodRef>,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    open(c, m.into(), KIND_INPUT, args).await
}
