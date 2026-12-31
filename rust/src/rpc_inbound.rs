//! Incoming frames (SPEC 6): the read loop, incoming CALLs with their handlers, NOTIFY.

use crate::callstate::{CallEvent, call_active, new_call_state};
use crate::cbor::Value;
use crate::describe_text::{describe_lang, descriptions_in};
use crate::fast::{Own, on_credit, on_fast, tell_fast, widen};
use crate::fast_queue::{late_item, tells_fast};
use crate::frames::{Frame, decode_frames};
use crate::goaway::{on_goaway, refuse_hopeless};
use crate::lanes::{LaneRef, break_off, end_soon, on_lane, own_lanes, wait_for_room};
use crate::manifest::{
    FIRST_APP_METHOD_ID, KIND_INPUT, KIND_NOTIFY, METHOD_DESCRIBE, METHOD_MANIFEST, METHOD_PRESENT,
    METHOD_TOKEN,
};
use crate::manifest::{
    KIND_OUTPUT, METHOD_FAST, METHOD_GOAWAY, METHOD_INVITE, METHOD_LOOKUP, METHOD_PING,
    METHOD_REVOCATIONS,
};
use crate::noise::decrypt;
use crate::outbox::{encode_fitting, send_all};
use crate::quic::quic_closed;
use crate::reset::RunningStream;
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_CANCELED, CODE_FORBIDDEN, CODE_GOING_AWAY, CODE_INTERNAL,
    CODE_NOT_FOUND, CODE_TIMEOUT, CODE_TOO_MANY, Entry, EntryData, EntryRef, RpcConn, close_rpc,
    mark_received, own_id, rpc_closed, step_done, step_encoded, step_entry, step_locked,
};
use crate::rpc_access::{
    Right, audit_call, check_admission, guest_from, invite_answer, lookup_handler, may_fetch,
    present_answer, refuse_right, revocations_answer, right_to, runs_unadmitted, token_answer,
};
use crate::rpc_rights::{RightWatch, is_watched, right_ends, right_now, rights_version};
use crate::rpc_service::{
    Call, CallError, Handler, Input, Output, Service, call_error, first_step, handler,
    handler_kind, sendable_code, stream_handler,
};
use crate::stream::{Stream, check_result};
use crate::transport::{TransportError, read_frame};
use crate::waiting::{hold_call, hold_frame, take_waiting};
use std::any::Any;
use std::collections::VecDeque;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex};
use std::task::Poll;
use tokio::io::ReadHalf;
use tokio::sync::watch;

/// Next message; `None`: the connection has ended, or ends soon. Only protocol errors go into the audit
/// log: length 0 or decryption (transport), frames (protocol); not the end of the connection.
async fn next_message(c: &RpcConn, read: &mut ReadHalf<RunningStream>) -> Option<Vec<u8>> {
    let pt = match read_frame(read).await {
        Ok(ct) => decrypt(&mut c.transport.lock().unwrap(), &ct).ok(),
        Err(TransportError::Connection) => None,
        Err(_) => {
            if c.streams.as_ref().is_some_and(|s| !quic_closed(s)) {
                end_soon(c); // answers may still be on their way on the other streams
            } else {
                close_rpc(c);
            }
            return None;
        }
    };
    if rpc_closed(c) {
        return None; // meanwhile, by this side; its keys are gone, and the message is no error
    }
    if pt.is_none() {
        break_off(c, "transport");
    }
    pt
}

/// `first`: the message that has been read already (`SecureConn::first`).
pub(crate) async fn read_loop(
    c: RpcConn,
    mut read: ReadHalf<RunningStream>,
    mut first: Option<Vec<u8>>,
) {
    loop {
        let pt = match first.take() {
            Some(pt) => pt,
            None => match next_message(&c, &mut read).await {
                Some(pt) => pt,
                None => return,
            },
        };
        if !receive(&c, &c.lane, &pt) {
            return;
        }
        // Byte budget (SPEC 6.5): do not read on until the application has picked up. Over QUIC
        // every call does this for itself (lanes.rs).
        wait_for_room(&c, || !own_lanes(&c)).await;
    }
}

/// Handles a message that came on a lane; false: the connection has ended with an error.
pub(crate) fn receive(c: &RpcConn, l: &LaneRef, msg: &[u8]) -> bool {
    c.live.send_replace(true); // lift the send block (B7)
    mark_received(c);
    let ok = decode_frames(msg).is_ok_and(|frames| {
        let mut frames = frames.into_iter();
        frames.all(|f| on_lane(c, l, &f) && handle_frame(c, l, f))
    });
    if !ok {
        break_off(c, "protocol"); // connection error (SPEC 5.1)
    }
    ok
}

/// false = connection error.
fn handle_frame(c: &RpcConn, l: &LaneRef, f: Frame) -> bool {
    let id = match f {
        Frame::Call { id, method, args } => return handle_call(c, l, id, method, args, false),
        Frame::Notify { method, args } => {
            handle_notify(c, method, args);
            return true;
        }
        Frame::Pad(_) => return true,
        Frame::Item { id, .. }
        | Frame::Done { id, .. }
        | Frame::Error { id, .. }
        | Frame::Credit { id, .. } => id,
    };
    let found = {
        let mut st = c.state.lock().unwrap();
        if own_id(c, id) {
            st.answered |= matches!(f, Frame::Done { .. } | Frame::Error { .. });
            Ok((st.out.get(&id).cloned(), f))
        } else {
            match hold_frame(c, &mut st, l, id, f) {
                Ok(answer) => Err(answer),
                Err(f) => Ok((st.inbound.get(&id).cloned(), f)),
            }
        }
    };
    match found {
        Ok((Some(e), f)) if Arc::ptr_eq(&e.lane, l) => {
            if matches!(&f, Frame::Item { value, .. } if !late_item(c, &e, value)) {
                return true;
            }
            let (ev, message) = frame_event(c, &e, f);
            let failed = matches!(ev, CallEvent::Fail(_));
            step_entry(c, &e, ev, message);
            if failed {
                abort_handler(&e);
            }
        }
        Ok(_) => {} // unknown or finished ID: ignore (SPEC 6.2)
        Err(answer) => send_all(c, l, answer.as_slice()),
    }
    true
}

/// What ITEM, DONE, ERROR or CREDIT of the peer means for a call. Items of the input stream
/// are checked against `input` from $describe (7.2): the first violation ends the call with
/// 400, then the handler is to be aborted.
fn frame_event(c: &RpcConn, e: &EntryRef, f: Frame) -> (CallEvent, Option<String>) {
    match f {
        Frame::Item { value, .. } => {
            if call_active(&e.data.lock().unwrap().st)
                && let Some(msg) = input_fault(e, &value)
            {
                return (CallEvent::Fail(CODE_BAD_REQUEST), Some(msg));
            }
            (CallEvent::RecvItem(value), None)
        }
        Frame::Done { result, .. } => (CallEvent::RecvDone(result), None),
        Frame::Error { code, message, .. } => (CallEvent::RecvError(code), message),
        Frame::Credit { n, .. } => {
            on_credit(c, e, n);
            (CallEvent::RecvCredit(n), None)
        }
        Frame::Call { .. } | Frame::Notify { .. } | Frame::Pad(_) => {
            (CallEvent::RecvCredit(0), None)
        }
    }
}

/// What is wrong with an item of the input stream according to `input` from $describe (7.2).
pub(crate) fn input_fault(e: &EntryRef, value: &Value) -> Option<String> {
    let bad = crate::schema::check_schema(e.input.as_ref()?, value)?;
    let place = crate::schema::schema_path_text("input", &bad.path);
    Some(format!("{place}: {}", bad.reason))
}

pub(crate) fn abort_handler(e: &EntryRef) {
    if let Some(t) = &e.data.lock().unwrap().task {
        t.abort();
    }
}

/// `own`: the service at the callee.
pub(crate) fn new_entry(
    lane: LaneRef,
    id: u64,
    method: u64,
    kind: u8,
    own: Option<&Service>,
) -> EntryRef {
    let callee = own.is_some();
    Arc::new(Entry {
        lane,
        id,
        callee,
        method,
        fast: own.is_some_and(|s| s.fast.contains(&method)),
        rule: own
            .and_then(|s| s.rules.get(&method).copied())
            .unwrap_or_default(),
        input: own.and_then(|s| s.inputs.get(&method).cloned()),
        data: Mutex::new(EntryData {
            st: new_call_state(callee, kind, id),
            items: VecDeque::new(),
            about: VecDeque::new(),
            held: 0,
            result: None,
            in_done: false,
            task: None,
            item_schema: None,
            result_schema: None,
            out_fault: None,
            slot: false,
            canceled: false,
            send_timeout: None,
            quiet: false,
            load: false,
            own: Own::default(),
            last_datagram: None,
            widened: false,
        }),
        changed: watch::Sender::new(0),
    })
}

/// Starts an incoming call or refuses it. `waited`: it was held back until now and is still
/// among the waiting ones; what arrived for it follows before anything new for this call.
pub(crate) fn handle_call(
    c: &RpcConn,
    l: &LaneRef,
    id: u64,
    method: u64,
    args: Vec<Value>,
    waited: bool,
) -> bool {
    let refused = |code: u64, message: Option<String>| {
        {
            let mut st = c.state.lock().unwrap();
            if waited {
                take_waiting(c, &mut st, id);
            }
            st.starting.retain(|x| *x != id); // before the answer, which frees the ID
            st.unsent += 1;
        }
        send_all(c, l, &[Frame::Error { id, code, message }]);
        true
    };
    check_admission(c);
    // asked before the lock of the connection; token_answer asks again
    let shown = method == METHOD_TOKEN && may_fetch(c, &args);
    let reject = {
        let mut st = c.state.lock().unwrap();
        if own_id(c, id)
            || st.inbound.contains_key(&id)
            || st.starting.contains(&id)
            || (!waited && st.pending.iter().any(|w| w.id == id))
        {
            return false; // wrong parity or ID active (SPEC 5.1)
        }
        if st.closed {
            return true; // its waiting calls are gone too
        }
        if !waited {
            st.arrived += u64::from(method != METHOD_PING);
        }
        if st.goaway_sent {
            drop(st);
            return refused(CODE_GOING_AWAY, None); // not run: may go elsewhere (VM11)
        }
        let waiting = st.pending.len() - usize::from(waited);
        let open_calls = st.inbound.len() + st.starting.len() + st.notes.len() + waiting;
        let full = open_calls >= c.max_inbound;
        let open_method = (method == METHOD_TOKEN && shown)
            || method == METHOD_PRESENT
            || method == METHOD_PING
            || method == METHOD_INVITE
            || (method == METHOD_REVOCATIONS && st.lapsed);
        // a relay with guests answers them without admission, once their tokens are loaded (RF2)
        let open = st.admitted || runs_unadmitted(c, method);
        if !full && st.refused && !open && !open_method {
            drop(st);
            return refused(CODE_FORBIDDEN, None);
        }
        // Closed mode (8.10): until admission only $present, and $token for a peer that may see the token.
        if !waited && !full && (!open || st.hello_load) && !open_method {
            let fits = hold_call(c, &mut st, l, id, method, args);
            drop(st);
            if !fits {
                return refused(CODE_TOO_MANY, None);
            }
            refuse_hopeless(c);
            return true;
        }
        if !waited && !full {
            st.starting.push(id); // until it is in `inbound` or refused
        }
        full
    };
    if reject {
        return refused(CODE_TOO_MANY, None);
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
            // one text at each place, in the language the caller names (7.2)
            Some((
                "$describe".into(),
                handler(|call: Call| async move {
                    match describe_lang(&call.args) {
                        Some(lang) => Ok(descriptions_in(&call.conn.service.describe, lang)),
                        None => Err(call_error(CODE_BAD_REQUEST, None)),
                    }
                }),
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
        return refused(CODE_NOT_FOUND, None);
    };
    if (method < FIRST_APP_METHOD_ID
        && !token_method
        && method != METHOD_REVOCATIONS
        && method != METHOD_LOOKUP
        && method != METHOD_DESCRIBE
        && !args.is_empty())
        || matches!(h, Handler::Notify(_))
    {
        return refused(CODE_BAD_REQUEST, None); // CALL to kind 4: 400 (SPEC 6.2)
    }
    let version = rights_version(c);
    let right = right_now(c, method, &name, handler_kind(&h), &args);
    // with the right it is no guest
    let guest = match (right, guest_from(c, method)) {
        (Right::Allow, _) => None,
        (Right::Deny, Some(from)) => Some(from),
        _ => {
            let e = refuse_right(c, right, &name); // SPEC 8.5
            return refused(e.code, e.message);
        }
    };
    // Arguments against the schema from $describe (7.2, 9.3), only after the authorization
    let (args, bad) = check_args(c, method, args);
    if let Some(e) = bad {
        return refused(CODE_BAD_REQUEST, Some(crate::schema::schema_message(&e)));
    }
    audit_call(c, &name);
    let name2 = name.clone();
    // Maximum duration (PLANUNG LB3): `timeoutS` of the method, otherwise the default of
    // the node for calls; streams may run long (watch, terminal). Blocked sending (LB4):
    // only with `timeoutS` of the method, since a reader may pause (video, download).
    let limit = c.service.timeouts.get(&method).copied();
    let stream = matches!(h, Handler::Stream(..));
    let deadline = limit.unwrap_or(if stream { None } else { c.handler_timeout });
    // a call without a maximum duration as well: nothing else would end it (RE11)
    let endless = stream || deadline.is_none();
    let watched = right == Right::Allow && endless && is_watched(c, method, &name);
    let watch = watched.then(|| RightWatch {
        method,
        name: name.clone(),
        kind: handler_kind(&h),
        args: args.clone(),
        version,
    });
    let call = Call {
        peer: c.peer.clone(),
        method: name,
        args,
        conn: c.clone(),
        node: Default::default(),
        guest,
    };
    let kind = handler_kind(&h);
    let e = new_entry(l.clone(), id, method, kind, Some(&c.service));
    if c.check_output {
        let mut d = e.data.lock().unwrap();
        d.item_schema = c.service.items.get(&method).cloned();
        d.result_schema = c.service.results.get(&method).cloned();
    }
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
    if st.closed {
        drop(st);
        return true; // nobody would cancel the handler any more
    }
    let inner = tokio::spawn(fut);
    e.data.lock().unwrap().task = Some(inner.abort_handle());
    st.starting.retain(|x| *x != id);
    st.inbound.insert(id, e.clone());
    if l.single {
        c.fast.lock().unwrap().calls.insert(l.number, e.clone());
    }
    let mut steps = Vec::new();
    if waited {
        for f in take_waiting(c, &mut st, id) {
            let (ev, message) = frame_event(c, &e, f);
            let failed = matches!(ev, CallEvent::Fail(_));
            let r = step_locked(c, &mut st, &e, ev, &message);
            if failed {
                abort_handler(&e);
            }
            steps.push((r, if failed { message } else { None }));
        }
    }
    drop(st);
    if e.fast && tells_fast(kind, e.rule) {
        tell_fast(c);
    }
    widen(c, &e);
    for (r, message) in steps {
        step_done(c, &e, &r, message);
    }
    let c2 = c.clone();
    tokio::spawn(async move {
        let mut inner = inner;
        let too_long = async {
            match deadline {
                None => std::future::pending().await,
                Some(d) => tokio::time::sleep(d).await,
            }
        };
        let joined = tokio::select! {
            biased;
            j = &mut inner => j,
            _ = too_long => {
                inner.abort(); // cancelled, ERROR 504 (SPEC 4)
                Ok(Err(call_error(CODE_TIMEOUT, None)))
            }
            _ = right_ends(&c2, watch) => {
                inner.abort(); // the caller may no longer call it (8.8)
                Ok(Err(call_error(CODE_FORBIDDEN, None)))
            }
        };
        let res = match joined {
            Ok(r) => r,
            Err(j) if j.is_panic() => {
                // text only to the hook; 500 goes out without details (SPEC 9.3)
                report_handler_error(&c2, &name2, &panic_error(j.into_panic()));
                Err(call_error(CODE_INTERNAL, None))
            }
            Err(_) => Err(call_error(CODE_CANCELED, None)), // cancelled: gets dropped
        };
        finish_call(&c2, &e, &name2, res);
    });
    true
}

/// Error for the hook when a handler crashes (panic).
fn panic_error(p: Box<dyn Any + Send>) -> CallError {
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
            result: Some(v),
        };
        match (encode_fitting(&f), f) {
            (
                Some(b),
                Frame::Done {
                    result: Some(v), ..
                },
            ) => Ok((v, b)),
            _ => Err(call_error(CODE_INTERNAL, None)),
        }
    });
    // after cancellation: result dropped (Appendix E)
    match res {
        Ok((v, b)) => step_encoded(c, e, CallEvent::Finish(v), b),
        Err(err) if sendable_code(err.code) => {
            step_entry(c, e, CallEvent::Fail(err.code), err.message)
        }
        Err(err) => {
            if call_active(&e.data.lock().unwrap().st) {
                report_handler_error(c, method, &err); // only goes out as 500
            }
            step_entry(c, e, CallEvent::Fail(CODE_INTERNAL), None) // no details (9.3)
        }
    };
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

pub(crate) fn handle_notify(c: &RpcConn, method: u64, args: Vec<Value>) {
    if method == METHOD_GOAWAY {
        return on_goaway(c, &args); // protocol: always, also before admission
    }
    if method == METHOD_FAST {
        on_fast(&mut c.fast.lock().unwrap(), &args);
        // an own call is there once its CALL is on its way
        let calls: Vec<_> = c.state.lock().unwrap().out.values().cloned().collect();
        return calls.iter().for_each(|e| widen(c, e)); // those that did not wait for it
    }
    let Some((name, Handler::Notify(f))) = c.service.handlers.get(&method).cloned() else {
        return;
    };
    check_admission(c);
    {
        let st = c.state.lock().unwrap();
        if !st.admitted || st.goaway_sent {
            return; // before admission or after the own $goaway: drop silently (8.10, VM11)
        }
    }
    // node.nat.* without a right also as NOTIFY (12.2, 12.4; finding in 4b.6)
    if !crate::invites::is_free_method(&name) {
        let right = right_to(c, &name, KIND_NOTIFY, &args);
        if right != Right::Allow {
            refuse_right(c, right, &name); // drop silently, but log (8.5, 9.3)
            return;
        }
    }
    let (args, bad) = check_args(c, method, args);
    if bad.is_some() {
        return; // wrong arguments: drop silently (6.2, 9.3)
    }
    let n = {
        let mut st = c.state.lock().unwrap();
        if st.closed || st.inbound.len() + st.starting.len() + st.notes.len() >= c.max_inbound {
            return;
        }
        let n = st.next_note;
        st.next_note += 1;
        st.notes.insert(n, None);
        n
    };
    let call = Call {
        peer: c.peer.clone(),
        method: name.clone(),
        args,
        conn: c.clone(),
        node: Default::default(),
        guest: None,
    };
    audit_call(c, &name);
    if c.service.fast.contains(&method) {
        tell_fast(c);
    }
    // Here and not in the task, as far as it comes without waiting, so that the order stays (NO1, NO5).
    // Without the lock, because the handler may ask the connection for something; its crash must not end the
    // task that reads.
    let begun = catch_unwind(AssertUnwindSafe(|| {
        let mut fut = f(call);
        match first_step(&mut fut) {
            Poll::Pending => Ok(fut),
            Poll::Ready(r) => Err(r.err()),
        }
    }));
    let (fut, err) = match begun {
        Ok(Ok(fut)) => (Some(fut), None),
        Ok(Err(err)) => (None, err),
        Err(p) => (None, Some(panic_error(p))),
    };
    if let Some(err) = err {
        report_handler_error(c, &name, &err);
    }
    let Some(fut) = fut else {
        c.state.lock().unwrap().notes.remove(&n);
        return;
    };
    let task = tokio::spawn(fut);
    {
        let mut st = c.state.lock().unwrap();
        if st.closed {
            return task.abort();
        }
        st.notes.insert(n, Some(task.abort_handle()));
    }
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
            Err(j) if j.is_panic() => {
                report_handler_error(&c2, &name, &panic_error(j.into_panic()))
            }
            _ => {}
        }
        c2.state.lock().unwrap().notes.remove(&n);
    });
}
