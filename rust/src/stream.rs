//! Calls with streams (SPEC 6.2, 6.5): sending, receiving, credits and the schema checks
//! of the output (9.3).

use crate::callstate::{CallEvent, CallPhase, LocalError, call_active};
use crate::cbor::Value;
use crate::fast::{send_fast, sends_fast};
use crate::frames::Frame;
use crate::goaway::release_bytes;
use crate::manifest::{KIND_DUPLEX, KIND_INPUT, find_method};
use crate::outbox::{encode_fitting, has_room, room_to_send};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_CANCELED, CODE_NOT_FOUND, CODE_SCHEMA, CODE_TIMEOUT, Entry, EntryData,
    EntryRef, RpcConn, step_encoded, step_entry,
};
use crate::rpc_outbound::{cancel_entry, manifest_of, open_call, result_of};
use crate::rpc_service::{CallError, call_error};

/// A running call with a stream, the same structure on both sides. On the caller,
/// `stream_send` writes the input and `stream_recv` reads the output; on the
/// callee it is the other way round. If the caller's stream is dropped while the call
/// is running, ERROR 499 goes out.
pub struct Stream {
    pub(crate) c: RpcConn,
    pub(crate) e: EntryRef,
}

impl Drop for Stream {
    fn drop(&mut self) {
        cancel_entry(&self.c, &self.e);
    }
}

/// Calls a method with kind 1 to 3 by its ID.
pub async fn open_stream(
    c: &RpcConn,
    method: u64,
    kind: u8,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    if !(KIND_INPUT..=KIND_DUPLEX).contains(&kind) {
        return Err(call_error(CODE_BAD_REQUEST, Some("not a stream")));
    }
    let e = open_call(c, method, kind, args).await?;
    Ok(Stream { c: c.clone(), e })
}

/// Calls a method with a stream by its name.
pub async fn open_stream_name(
    c: &RpcConn,
    name: &str,
    args: Vec<Value>,
) -> Result<Stream, CallError> {
    let ms = manifest_of(c).await?;
    let m = find_method(&ms, name).ok_or_else(|| call_error(CODE_NOT_FOUND, Some(name)))?;
    open_stream(c, m.id, m.kind, args).await
}

/// Error when an action is no longer possible: the error of the call, after cancellation 499,
/// otherwise 400 "stream closed".
pub(crate) fn end_error(e: &Entry, d: &EntryData) -> CallError {
    match &d.result {
        Some(Err(err)) => err.clone(),
        _ if !call_active(&d.st) && (e.callee || d.st.phase == CallPhase::Aborting) => {
            call_error(CODE_CANCELED, None)
        }
        _ => call_error(CODE_BAD_REQUEST, Some("stream closed")),
    }
}

/// Sends an ITEM. Without credit it waits until the other side sends CREDIT (SPEC 6.3). Items of a method
/// with `"delivery": "fast"` never wait: a newer one takes the place of one that could not go out yet, unless
/// `queue` lets some more wait (SPEC 5.7, fast.rs).
/// The callee checks the item against `item` first (9.3); after a violation every send
/// returns the same error.
pub async fn stream_send(s: &Stream, value: Value) -> Result<(), CallError> {
    {
        let mut d = s.e.data.lock().unwrap();
        if let Some(f) = &d.out_fault {
            return Err(f.clone());
        }
        if s.e.callee
            && let Some(schema) = &d.item_schema
            && let Some(bad) = crate::schema::check_schema(schema, &value)
        {
            let f = schema_error("item", &bad);
            d.out_fault = Some(f.clone());
            return Err(f);
        }
    }
    let item = Frame::Item { id: s.e.id, value };
    let Some(b) = encode_fitting(&item) else {
        return Err(call_error(CODE_BAD_REQUEST, Some("item not encodable")));
    };
    let Frame::Item { value, .. } = item else {
        unreachable!()
    };
    if sends_fast(&s.c, &s.e) {
        return send_fast(s, value, b);
    }
    // callee: waiting for credits longer than the maximum duration ends the call (LB4)
    let until = if s.e.callee {
        s.e.data
            .lock()
            .unwrap()
            .send_timeout
            .map(|d| tokio::time::Instant::now() + d)
    } else {
        None
    };
    loop {
        let mut rx = s.e.changed.subscribe();
        // the peer may give credits and still not take what waits already (6.5)
        let full = !has_room(&s.c, &s.e.lane);
        if !full {
            let r = step_encoded(&s.c, &s.e, CallEvent::SendItem(value.clone()), b.clone());
            match r.local {
                None => return Ok(()),
                Some(LocalError::Invalid) => {
                    return Err(end_error(&s.e, &s.e.data.lock().unwrap()));
                }
                Some(LocalError::Blocked) => (),
            }
        }
        let wait = async {
            tokio::select! {
                _ = rx.changed() => (),
                _ = room_to_send(&s.c, &s.e.lane), if full => (),
            }
        };
        match until {
            None => wait.await,
            Some(t) => {
                if tokio::time::timeout_at(t, wait).await.is_err() {
                    step_entry(&s.c, &s.e, CallEvent::Fail(CODE_TIMEOUT), None);
                    return Err(call_error(CODE_TIMEOUT, None));
                }
            }
        }
    }
}

/// Closes the input with DONE (only callers with the input bit).
pub fn stream_close_send(s: &Stream) -> Result<(), CallError> {
    match step_entry(&s.c, &s.e, CallEvent::SendDone, None).local {
        None => Ok(()),
        Some(_) => Err(end_error(&s.e, &s.e.data.lock().unwrap())),
    }
}

/// Returns the next ITEM or `None` at the end (`stream_result` returns the result);
/// after an error, the error of the call. Every ITEM picked up counts as processed;
/// after 8, CREDIT goes out. A caller with `validate` checks each item against `item`
/// (9.3): the first violation cancels the call and is returned from then on.
pub async fn stream_recv(s: &Stream) -> Result<Option<Value>, CallError> {
    loop {
        let mut rx = s.e.changed.subscribe();
        let (item, credits) = {
            let mut d = s.e.data.lock().unwrap();
            if let Some(f) = &d.out_fault {
                return Err(f.clone());
            }
            let item = match d.items.pop_front() {
                Some(v) => {
                    let n = d.about.pop_front().map_or(0, |x| x.size);
                    release_bytes(&s.c, &mut d, n);
                    Some(v)
                }
                None => {
                    let ended = if s.e.callee {
                        d.in_done
                    } else {
                        matches!(d.result, Some(Ok(_)))
                    };
                    if ended {
                        return Ok(None);
                    }
                    if !call_active(&d.st) {
                        return Err(end_error(&s.e, &d));
                    }
                    None
                }
            };
            (item, d.last_datagram.is_none())
        };
        if let Some(v) = item {
            if credits {
                step_entry(&s.c, &s.e, CallEvent::Consumed, None); // not for datagrams
            }
            if !s.e.callee {
                let fault = {
                    let mut d = s.e.data.lock().unwrap();
                    let bad = d
                        .item_schema
                        .as_ref()
                        .and_then(|schema| crate::schema::check_schema(schema, &v));
                    if let Some(bad) = bad {
                        d.out_fault = Some(schema_error("item", &bad));
                    }
                    d.out_fault.clone()
                };
                if let Some(f) = fault {
                    cancel_entry(&s.c, &s.e); // do not trust the rest (9.3)
                    return Err(f);
                }
            }
            return Ok(Some(v));
        }
        let _ = rx.changed().await;
    }
}

/// Waits until an item is there or the call has ended; the call's error if it ended with one
/// before any item (so that a refusal can still go to another provider, 12.5).
pub async fn stream_wait_first(s: &Stream) -> Result<(), CallError> {
    loop {
        let mut rx = s.e.changed.subscribe();
        {
            let d = s.e.data.lock().unwrap();
            if !d.items.is_empty() {
                return Ok(());
            }
            if let Some(r) = &d.result {
                return r.clone().map(|_| ());
            }
            if !call_active(&d.st) {
                return Err(end_error(&s.e, &d));
            }
        }
        let _ = rx.changed().await;
    }
}

/// The end of a stream without holding it: its result or error (499 when it was dropped).
pub fn stream_end(
    s: &Stream,
) -> impl std::future::Future<Output = Result<Value, CallError>> + Send + 'static {
    let e = s.e.clone();
    async move { result_of(&e).await }
}

/// Waits for the result of an own call; ITEMs not picked up are dropped. With `validate`
/// the result is checked against `result`; after a wrong item it is that item's error.
pub async fn stream_result(s: &Stream) -> Result<Value, CallError> {
    if s.e.callee {
        return Err(call_error(CODE_BAD_REQUEST, Some("only for own calls")));
    }
    let res = result_of(&s.e).await;
    let d = s.e.data.lock().unwrap();
    if let Some(f) = &d.out_fault {
        return Err(f.clone()); // also when the call ended with the cancellation
    }
    check_result(d.result_schema.as_ref(), res?)
}

/// Error `CODE_SCHEMA` for a violation of an output schema; `root` is `item` or `result`.
fn schema_error(root: &str, bad: &crate::schema::SchemaError) -> CallError {
    let text = format!(
        "{}: {}",
        crate::schema::schema_path_text(root, &bad.path),
        bad.reason
    );
    call_error(CODE_SCHEMA, Some(&text))
}

/// Checks a result against `result` (9.3): `CODE_SCHEMA` with the place, e.g.
/// `result.total: type`. Without a schema the value passes.
pub fn check_result(schema: Option<&Value>, v: Value) -> Result<Value, CallError> {
    match schema.and_then(|s| crate::schema::check_schema(s, &v)) {
        Some(bad) => Err(schema_error("result", &bad)),
        None => Ok(v),
    }
}

/// One schema from a method description (`args`, `item`, `input`, `result`; 7.2).
pub fn described_schema(d: Option<&Value>, key: &str) -> Option<Value> {
    let Some(Value::Map(d)) = d else { return None };
    d.iter()
        .find(|(k, _)| matches!(k, Value::Text(t) if t == key))
        .map(|(_, s)| s.clone())
}

/// Caller with `validate`: check the items and the result of this stream against the
/// method description `d` from `$describe` (9.3).
pub fn validate_stream(s: &Stream, d: Option<&Value>) {
    let mut e = s.e.data.lock().unwrap();
    e.item_schema = described_schema(d, "item");
    e.result_schema = described_schema(d, "result");
}

/// Cancels an own call (ERROR 499, SPEC 6.2). The same happens when the
/// stream is dropped.
pub fn stream_cancel(s: &Stream) {
    cancel_entry(&s.c, &s.e);
}

/// Has the call ended (result or error present, or no longer active)?
pub fn stream_ended(s: &Stream) -> bool {
    let d = s.e.data.lock().unwrap();
    d.result.is_some() || !call_active(&d.st)
}

/// Unread ITEMs (for tests: the buffer stays within the credit window).
pub fn stream_buffered(s: &Stream) -> usize {
    s.e.data.lock().unwrap().items.len()
}
