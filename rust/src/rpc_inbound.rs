//! Incoming frames (SPEC 6): the read loop, incoming CALLs with their handlers, NOTIFY.

use crate::callstate::{CallEvent, call_active, new_call_state};
use crate::cbor::Value;
use crate::frames::{Frame, decode_frames, encode_frames};
use crate::goaway::on_goaway;
use crate::manifest::{
    FIRST_APP_METHOD_ID, KIND_INPUT, KIND_NOTIFY, METHOD_DESCRIBE, METHOD_MANIFEST, METHOD_PRESENT,
    METHOD_TOKEN,
};
use crate::manifest::{
    KIND_OUTPUT, METHOD_GOAWAY, METHOD_INVITE, METHOD_LOOKUP, METHOD_PING, METHOD_REVOCATIONS,
};
use crate::noise::decrypt;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_CANCELED, CODE_FORBIDDEN, CODE_GOING_AWAY, CODE_INTERNAL,
    CODE_NOT_FOUND, CODE_TIMEOUT, CODE_TOO_MANY, Entry, EntryData, EntryRef, MESSAGE_MAX, RpcConn,
    close_rpc, own_id, rpc_closed, send_error, send_frame, step_entry,
};
use crate::rpc_access::{
    allowed, audit_conn, invite_answer, load_allowed, lookup_handler, present_answer,
    revocations_answer, token_answer,
};
use crate::rpc_service::{
    Call, CallError, Handler, Input, Output, call_error, handler, handler_kind, sendable_code,
    stream_handler,
};
use crate::stream::{Stream, check_result};
use crate::transport::BoxStream;
use crate::transport::{MAX_PLAINTEXT, TransportError, read_frame};
use std::collections::VecDeque;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::io::ReadHalf;
use tokio::sync::{OwnedSemaphorePermit, watch};

pub(crate) async fn read_loop(c: RpcConn, mut read: ReadHalf<BoxStream>) {
    loop {
        // Only protocol errors go into the audit log: length 0 or decryption
        // (transport), frames (protocol); not the end of the connection.
        let ct = match read_frame(&mut read).await {
            Ok(ct) => ct,
            Err(TransportError::Connection) => {
                audit_conn(&c, "conn", "transport");
                break;
            }
            Err(_) => break,
        };
        let Ok(pt) = decrypt(&mut c.transport.lock().unwrap(), &ct) else {
            audit_conn(&c, "conn", "transport");
            break;
        };
        c.live.send_replace(true); // lift the send block (B7)
        {
            let mut st = c.state.lock().unwrap();
            st.last = Instant::now();
            st.last_recv = st.last;
        }
        let Ok(frames) = decode_frames(&pt) else {
            audit_conn(&c, "conn", "protocol");
            break;
        }; // connection error (SPEC 5.1)
        if !frames.into_iter().all(|f| handle_frame(&c, f)) {
            audit_conn(&c, "conn", "protocol");
            break;
        }
        // Byte budget (SPEC 6.5): do not read on until the application has picked up.
        while c.buffered.load(Ordering::SeqCst) > c.max_buffered && !rpc_closed(&c) {
            c.buf_free.notified().await;
        }
    }
    close_rpc(&c);
}

/// false = connection error.
fn handle_frame(c: &RpcConn, f: Frame) -> bool {
    let (id, ev, message) = match f {
        Frame::Call { id, method, args } => return handle_call(c, id, method, args),
        Frame::Item { id, value } => (id, CallEvent::RecvItem(value), None),
        Frame::Done { id, result } => (id, CallEvent::RecvDone(result), None),
        Frame::Error { id, code, message } => (id, CallEvent::RecvError(code), message),
        Frame::Credit { id, n } => (id, CallEvent::RecvCredit(n), None),
        Frame::Notify { method, args } => {
            handle_notify(c, method, args);
            return true;
        }
        Frame::Pad(_) => return true,
    };
    let e = {
        let st = c.state.lock().unwrap();
        if own_id(c, id) {
            st.out.get(&id).cloned()
        } else {
            st.inbound.get(&id).cloned()
        }
    };
    if let Some(e) = e {
        // Items of the input stream against `input` from $describe (7.2): the first violation
        // ends the call with 400, the handler is aborted
        if let (CallEvent::RecvItem(v), Some(schema)) = (&ev, &e.input)
            && call_active(&e.data.lock().unwrap().st)
            && let Some(bad) = crate::schema::check_schema(schema, v)
        {
            let msg = format!(
                "{}: {}",
                crate::schema::schema_path_text("input", &bad.path),
                bad.reason
            );
            step_entry(c, &e, CallEvent::Fail(CODE_BAD_REQUEST), Some(msg));
            if let Some(t) = &e.data.lock().unwrap().task {
                t.abort();
            }
            return true;
        }
        step_entry(c, &e, ev, message); // unknown ID: ignore (SPEC 6.2)
    }
    true
}

pub(crate) fn new_entry(
    id: u64,
    callee: bool,
    kind: u8,
    slot: Option<OwnedSemaphorePermit>,
    input: Option<Value>,
) -> EntryRef {
    Arc::new(Entry {
        id,
        callee,
        input,
        data: Mutex::new(EntryData {
            st: new_call_state(callee, kind, id),
            items: VecDeque::new(),
            sizes: VecDeque::new(),
            held: 0,
            result: None,
            in_done: false,
            task: None,
            item_schema: None,
            result_schema: None,
            out_fault: None,
            slot,
            send_timeout: None,
            quiet: false,
            load: false,
        }),
        changed: watch::Sender::new(0),
    })
}

pub(crate) fn handle_call(c: &RpcConn, id: u64, method: u64, args: Vec<Value>) -> bool {
    let reject = {
        let mut st = c.state.lock().unwrap();
        if own_id(c, id) || st.inbound.contains_key(&id) || st.pending.iter().any(|p| p.0 == id) {
            return false; // wrong parity or ID active (SPEC 5.1)
        }
        if st.goaway_sent {
            drop(st);
            send_error(c, id, CODE_GOING_AWAY); // not run: may go elsewhere (VM11)
            return true;
        }
        let full = st.inbound.len() + st.notes.len() + st.pending.len() >= c.max_inbound;
        let open_method = method == METHOD_TOKEN
            || method == METHOD_PRESENT
            || method == METHOD_PING
            || method == METHOD_INVITE;
        if !full && st.refused && !st.admitted && !open_method {
            drop(st);
            send_error(c, id, CODE_FORBIDDEN);
            return true;
        }
        // Closed mode (8.10): until admission only $token and $present.
        if !full && (!st.admitted || st.hello_load) && !open_method {
            st.pending.push((id, method, args));
            return true;
        }
        full
    };
    if reject {
        send_error(c, id, CODE_TOO_MANY);
        return true;
    }
    let token_method =
        method == METHOD_TOKEN || method == METHOD_PRESENT || method == METHOD_INVITE;
    let found: Option<(String, Handler)> = match method {
        METHOD_MANIFEST => {
            let b = c.service.manifest_bytes.clone();
            Some((
                "$manifest".into(),
                handler(move |_| std::future::ready(Ok(Value::Bytes(b.clone())))),
            ))
        }
        METHOD_DESCRIBE => {
            let d = c.service.describe.clone();
            Some((
                "$describe".into(),
                handler(move |_| std::future::ready(Ok(d.clone()))),
            ))
        }
        METHOD_TOKEN => Some((
            "$token".into(),
            handler(|call: Call| async move { token_answer(&call.conn, &call.args) }),
        )),
        METHOD_REVOCATIONS if c.revocations.is_some() => Some((
            "$revocations".into(),
            stream_handler(KIND_OUTPUT, |call: Call, _i, o: Output| async move {
                revocations_answer(&call.conn, &call.args, &o).await
            }),
        )),
        METHOD_LOOKUP if c.lookup.is_some() => Some((
            "$lookup".into(),
            handler(|call: Call| async move { lookup_handler(&call.conn, &call.args).await }),
        )),
        METHOD_PRESENT => Some((
            "$present".into(),
            handler(|call: Call| async move { present_answer(&call.conn, &call.args).await }),
        )),
        // the token comes with it (EL9); only over the network and with invite
        METHOD_INVITE if c.invite.is_some() && c.invite_from.is_some() && c.peer.is_some() => {
            Some((
                "$invite".into(),
                handler(|call: Call| async move { invite_answer(&call.conn, call.args).await }),
            ))
        }
        // always answered, also before admission, without rights (SPEC 4, PLANUNG LB2)
        METHOD_PING => Some((
            "$ping".into(),
            handler(|_| std::future::ready(Ok(Value::Null))),
        )),
        _ => c.service.handlers.get(&method).cloned(),
    };
    let Some((name, h)) = found else {
        send_error(c, id, CODE_NOT_FOUND);
        return true;
    };
    if (method < FIRST_APP_METHOD_ID
        && !token_method
        && method != METHOD_REVOCATIONS
        && method != METHOD_LOOKUP
        && !args.is_empty())
        || matches!(h, Handler::Notify(_))
    {
        send_error(c, id, CODE_BAD_REQUEST); // CALL to kind 4: 400 (SPEC 6.2)
        return true;
    }
    let permitted = || {
        if crate::load::is_load_method(&name) {
            load_allowed(c, &name, handler_kind(&h))
        } else if crate::invites::is_free_method(&name) {
            true // every admitted peer (13.2, EL17)
        } else {
            allowed(c, &name, handler_kind(&h), &args)
        }
    };
    if method >= FIRST_APP_METHOD_ID && !permitted() {
        audit_conn(c, "forbidden", &name);
        send_error(c, id, CODE_FORBIDDEN); // SPEC 8.5
        return true;
    }
    // Arguments against the schema from $describe (7.2, 9.3), only after the authorization
    let (args, bad) = check_args(c, method, args);
    if let Some(e) = bad {
        send_frame(
            c,
            &Frame::Error {
                id,
                code: CODE_BAD_REQUEST,
                message: Some(crate::schema::schema_message(&e)),
            },
        );
        return true;
    }
    let name2 = name.clone();
    let call = Call {
        peer: c.peer.clone(),
        method: name,
        args,
        conn: c.clone(),
    };
    let e = new_entry(
        id,
        true,
        handler_kind(&h),
        None,
        c.service.inputs.get(&method).cloned(),
    );
    if c.check_output {
        let mut d = e.data.lock().unwrap();
        d.item_schema = c.service.items.get(&method).cloned();
        d.result_schema = c.service.results.get(&method).cloned();
    }
    // Maximum duration (PLANUNG LB3): `timeoutS` of the method, otherwise the default of
    // the node for calls; streams may run long (watch, terminal). Blocked sending (LB4):
    // only with `timeoutS` of the method, since a reader may pause (video, download).
    let limit = c.service.timeouts.get(&method).copied();
    let deadline = limit.unwrap_or(match h {
        Handler::Stream(..) => None,
        _ => c.handler_timeout,
    });
    {
        let mut d = e.data.lock().unwrap();
        d.send_timeout = limit.flatten();
        // an open hold triggers no $ping (PLANUNG VM10)
        d.quiet = c.service.quiet.contains(&method);
        d.load = crate::load::counts_as_load(&name2);
    }
    // The handler runs in its own task: cancellation via its AbortHandle, a crash
    // (panic) results in 500.
    let fut = match h {
        Handler::Call(f) | Handler::Notify(f) => f(call),
        Handler::Stream(kind, f) => {
            let s = || Stream {
                c: c.clone(),
                e: e.clone(),
            };
            let input = Input {
                s: s(),
                active: kind & KIND_INPUT != 0,
            };
            f(call, input, Output { s: s() })
        }
    };
    let mut st = c.state.lock().unwrap();
    let inner = tokio::spawn(fut);
    e.data.lock().unwrap().task = Some(inner.abort_handle());
    st.inbound.insert(id, e.clone());
    drop(st);
    let c2 = c.clone();
    tokio::spawn(async move {
        let mut inner = inner;
        let joined = match deadline {
            None => (&mut inner).await,
            Some(d) => match tokio::time::timeout(d, &mut inner).await {
                Ok(j) => j,
                Err(_) => {
                    inner.abort(); // too long: cancelled, ERROR 504 (SPEC 4)
                    Ok(Err(call_error(CODE_TIMEOUT, None)))
                }
            },
        };
        let res = match joined {
            Ok(r) => r,
            Err(j) if j.is_panic() => {
                // text only to the hook; 500 goes out without details (SPEC 9.3)
                report_handler_error(&c2, &name2, &panic_error(j));
                Err(call_error(CODE_INTERNAL, None))
            }
            Err(_) => Err(call_error(CODE_CANCELED, None)), // cancelled: gets dropped
        };
        finish_call(&c2, &e, &name2, res);
    });
    true
}

/// Error for the hook when a handler crashes (panic).
fn panic_error(j: tokio::task::JoinError) -> CallError {
    let p = j.into_panic();
    let text = p
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_default();
    call_error(CODE_INTERNAL, Some(&format!("handler crashed: {text}")))
}

/// Calls the hook `on_handler_error`; a crash in the hook itself is swallowed.
fn report_handler_error(c: &RpcConn, method: &str, err: &CallError) {
    if let Some(h) = &c.on_handler_error {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h(method, err)));
    }
}

fn finish_call(c: &RpcConn, e: &EntryRef, method: &str, res: Result<Value, CallError>) {
    let res = {
        let d = e.data.lock().unwrap();
        match (&d.out_fault, &d.result_schema, res) {
            (Some(f), _, _) => Err(f.clone()), // an item was wrong: the call ends with 500
            (None, Some(s), Ok(v)) => check_result(Some(s), v),
            (None, _, res) => res,
        }
    };
    let res = res.and_then(|v| {
        let f = Frame::Done {
            id: e.id,
            result: Some(v.clone()),
        };
        match encode_frames(std::slice::from_ref(&f)) {
            Ok(b) if b.len() <= MAX_PLAINTEXT => Ok(v),
            _ => Err(call_error(CODE_INTERNAL, None)),
        }
    });
    // after cancellation: result dropped (Appendix E)
    match res {
        Ok(v) => step_entry(c, e, CallEvent::Finish(v), None),
        Err(err) if sendable_code(err.code) => step_entry(
            c,
            e,
            CallEvent::Fail(err.code),
            err.message.map(|m| truncate(&m, MESSAGE_MAX)),
        ),
        Err(err) => {
            if call_active(&e.data.lock().unwrap().st) {
                report_handler_error(c, method, &err); // only goes out as 500
            }
            step_entry(c, e, CallEvent::Fail(CODE_INTERNAL), None) // no details (9.3)
        }
    };
}

fn truncate(s: &str, max: usize) -> String {
    let mut end = s.len().min(max);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// Starts the handler of a method with kind 4. Everything else is silently dropped:
/// unknown method, kind ≠ 4, above the limit of open calls (SPEC 6.2, 6.5).
/// Checks the arguments against the schema of the method (without copying them).
fn check_args(
    c: &RpcConn,
    method: u64,
    args: Vec<Value>,
) -> (Vec<Value>, Option<crate::schema::SchemaError>) {
    let Some(s) = c.service.args.get(&method) else {
        return (args, None);
    };
    let v = Value::Array(args);
    let e = crate::schema::check_schema(s, &v);
    let Value::Array(args) = v else {
        unreachable!()
    };
    (args, e)
}

fn handle_notify(c: &RpcConn, method: u64, args: Vec<Value>) {
    if method == METHOD_GOAWAY {
        return on_goaway(c, &args); // protocol: always, also before admission
    }
    let Some((name, Handler::Notify(f))) = c.service.handlers.get(&method).cloned() else {
        return;
    };
    {
        let st = c.state.lock().unwrap();
        if !st.admitted || st.goaway_sent {
            return; // before admission or after the own $goaway: drop silently (8.10, VM11)
        }
    }
    // node.nat.* without a right also as NOTIFY (13.2, 13.4; finding in 4b.6)
    if !crate::invites::is_free_method(&name) && !allowed(c, &name, KIND_NOTIFY, &args) {
        audit_conn(c, "forbidden", &name); // drop silently, but log (8.5, 9.3)
        return;
    }
    let (args, bad) = check_args(c, method, args);
    if bad.is_some() {
        return; // wrong arguments: drop silently (6.2, 9.3)
    }
    let mut st = c.state.lock().unwrap();
    if st.closed || st.inbound.len() + st.notes.len() >= c.max_inbound {
        return;
    }
    let n = st.next_note;
    st.next_note += 1;
    let fut = f(Call {
        peer: c.peer.clone(),
        method: name.clone(),
        args,
        conn: c.clone(),
    });
    let task = tokio::spawn(fut);
    st.notes.insert(n, task.abort_handle());
    drop(st);
    let deadline = c
        .service
        .timeouts
        .get(&method)
        .copied()
        .unwrap_or(c.handler_timeout);
    // The end of the handler (also crash or cancellation) frees the slot; errors and
    // crashes only go to the hook, never to the other side (SPEC 6.2).
    let c2 = c.clone();
    tokio::spawn(async move {
        let mut task = task;
        let joined = match deadline {
            None => (&mut task).await,
            Some(d) => match tokio::time::timeout(d, &mut task).await {
                Ok(j) => j,
                Err(_) => {
                    task.abort(); // too long (SPEC 4): cancelled, only the hook hears of it
                    Ok(Err(call_error(CODE_TIMEOUT, None)))
                }
            },
        };
        match joined {
            Ok(Err(err)) => report_handler_error(&c2, &name, &err),
            Err(j) if j.is_panic() => report_handler_error(&c2, &name, &panic_error(j)),
            _ => {}
        }
        c2.state.lock().unwrap().notes.remove(&n);
    });
}
