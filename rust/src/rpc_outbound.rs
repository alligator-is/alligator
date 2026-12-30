//! Own calls (SPEC 6): opening a call, `invoke`, NOTIFY, manifest and `$describe` of the
//! other side.

use crate::access::Access;
use crate::callstate::{CallEvent, call_active};
use crate::cbor::Value;
use crate::describe_text::STANDARD_LANG;
use crate::fast::{notify_fast, peer_takes_fast, widen};
use crate::frames::{Frame, MAX_FRAME_UINT, call_with_id};
use crate::goaway::going_away;
use crate::identity::PeerId;
use crate::lanes::{end_lane, lane_for_call, own_lanes, start_call};
use crate::manifest::{
    KIND_CALL, KIND_OUTPUT, METHOD_DESCRIBE, METHOD_MANIFEST, Method, cache_get, cache_put,
    find_method, verify_manifest,
};
use crate::outbox::{encode_fitting, queue_encoded, queue_failed, queue_frame, room_to_send};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_CANCELED, CODE_CONNECTION_LOST, CODE_GOING_AWAY, CODE_NOT_FOUND,
    EntryRef, RpcConn, close_rpc, rpc_closed, step_entry,
};
use crate::rpc_inbound::new_entry;
use crate::rpc_service::{CallError, call_error};
use crate::stream::described_schema;
use std::sync::Arc;

/// Why a CALL or NOTIFY cannot go out on a closed connection: 421 if it ended with `$goaway`, since
/// it surely did not run and may go elsewhere (VM11).
pub(crate) fn not_sent(c: &RpcConn) -> CallError {
    if going_away(c) {
        return call_error(CODE_GOING_AWAY, Some("connection going away"));
    }
    call_error(CODE_CONNECTION_LOST, None)
}

/// Waits until the responder may send (B7).
pub(crate) async fn wait_live(c: &RpcConn) -> Result<(), CallError> {
    let mut live = c.live.subscribe();
    let mut done = c.done.subscribe();
    tokio::select! {
        _ = live.wait_for(|l| *l) => Ok(()),
        _ = done.wait_for(|d| *d) => Err(not_sent(c)),
    }
}

/// Sends a NOTIFY to a method with kind 4 by its ID: no answer (SPEC 6).
/// For applications: `notify` (name or ID).
pub async fn notify_id(c: &RpcConn, method: u64, args: Vec<Value>) -> Result<(), CallError> {
    let f = Frame::Notify { method, args };
    let Some(b) = encode_fitting(&f) else {
        return Err(call_error(CODE_BAD_REQUEST, Some("NOTIFY not encodable")));
    };
    wait_live(c).await?;
    let fast = peer_takes_fast(c, method);
    if !fast {
        room_to_send(c, &c.lane).await; // not more than the peer takes (6.5)
    }
    if going_away(c) || rpc_closed(c) {
        return Err(not_sent(c));
    }
    if fast {
        return notify_fast(c, &f, b);
    }
    let sent = queue_encoded(c, &mut c.state.lock().unwrap(), &c.lane, &f, b);
    if !sent {
        queue_failed(c);
    }
    Ok(())
}

/// Assigns an ID and sends CALL. The responder first waits until the send block
/// is lifted (B7); at most `max_outbound` own calls are open (SPEC 6.5).
pub(crate) async fn open_call(
    c: &RpcConn,
    method: u64,
    kind: u8,
    args: Vec<Value>,
) -> Result<EntryRef, CallError> {
    open_call_with(c, method, kind, args, true, false).await
}

/// `slot = false` only for `$ping`; `quiet`: the open call triggers no `$ping` (a hold,
/// PLANUNG VM10).
pub(crate) async fn open_call_with(
    c: &RpcConn,
    method: u64,
    kind: u8,
    args: Vec<Value>,
    slot: bool,
    quiet: bool,
) -> Result<EntryRef, CallError> {
    wait_live(c).await?;
    // encoded once, with the longest ID; the real one follows below
    let f = Frame::Call {
        id: MAX_FRAME_UINT,
        method,
        args,
    };
    let Some(b) = encode_fitting(&f) else {
        return Err(call_error(CODE_BAD_REQUEST, Some("call not encodable")));
    };
    let slot = if slot {
        let mut done = c.done.subscribe();
        Some(tokio::select! {
            p = c.slots.clone().acquire_owned() => p.map_err(|_| not_sent(c))?,
            _ = done.wait_for(|d| *d) => return Err(not_sent(c)),
        })
    } else {
        None
    };
    let (lane, recv) = lane_for_call(c).await?;
    // The CALL is queued with the state locked: the own $goaway never overtakes it.
    let (e, sent) = {
        let mut st = c.state.lock().unwrap();
        if st.closed {
            drop(st);
            end_lane(&lane);
            return Err(not_sent(c));
        }
        if slot.is_some() && (st.goaway_sent || st.goaway_recv.is_some() || st.ending_soon) {
            end_lane(&lane);
            // not sent (VM11); the $ping still goes
            return Err(call_error(CODE_GOING_AWAY, Some("connection going away")));
        }
        let mut id = if c.initiator { 1 } else { 0 };
        while st.out.contains_key(&id) {
            id += 2; // smallest free ID (SPEC 6.1)
        }
        start_call(c, &mut st, &lane, recv, id, slot.is_some());
        let e = new_entry(lane.clone(), id, method, kind, None);
        e.data.lock().unwrap().slot = slot.is_some();
        slot.into_iter().for_each(|p| p.forget()); // `free_slot` gives it back
        e.data.lock().unwrap().quiet = quiet;
        st.out.insert(id, e.clone());
        if lane.single {
            c.fast.lock().unwrap().calls.insert(lane.number, e.clone());
        }
        if own_lanes(c) && c.initiator && !st.greeted {
            // the other side takes streams only after a message on the first one (5.6)
            queue_frame(c, &mut st, &c.lane, &Frame::Pad(Vec::new()));
        }
        let sent = queue_encoded(c, &mut st, &lane, &f, call_with_id(&b, id));
        (e, sent)
    };
    if !sent {
        queue_failed(c);
    }
    if kind & KIND_OUTPUT != 0 {
        widen(c, &e);
    }
    Ok(e)
}

/// Cancels an own call if it is still running (ERROR 499); the ID stays taken
/// until the other side sends DONE or ERROR (SPEC 6.1).
pub(crate) fn cancel_entry(c: &RpcConn, e: &EntryRef) {
    if !e.callee && call_active(&e.data.lock().unwrap().st) {
        step_entry(c, e, CallEvent::Cancel, None);
    }
}

/// Sends ERROR 499 when a call is dropped before its answer has arrived.
pub(crate) struct AbortGuard {
    pub(crate) c: RpcConn,
    pub(crate) e: EntryRef,
}

impl Drop for AbortGuard {
    fn drop(&mut self) {
        cancel_entry(&self.c, &self.e);
    }
}

/// Waits for the result of an own call.
pub(crate) async fn result_of(e: &EntryRef) -> Result<Value, CallError> {
    loop {
        let mut rx = e.changed.subscribe();
        {
            let d = e.data.lock().unwrap();
            if let Some(r) = &d.result {
                return r.clone();
            }
            if !call_active(&d.st) {
                return Err(call_error(CODE_CANCELED, None));
            }
        }
        let _ = rx.changed().await;
    }
}

/// Calls a method with kind 0 by its ID. The responder first waits until the
/// send block is lifted (B7). If the future is dropped (cancellation, timeout),
/// ERROR 499 goes out.
pub async fn invoke(c: &RpcConn, method: u64, args: Vec<Value>) -> Result<Value, CallError> {
    let e = open_call(c, method, KIND_CALL, args).await?;
    let guard = AbortGuard { c: c.clone(), e };
    result_of(&guard.e).await
}

/// Description of one method of the other side, from `$describe` once per connection
/// (on error it is fetched again next time). `None` without one.
pub async fn remote_description(c: &RpcConn, name: &str) -> Result<Option<Value>, CallError> {
    if let Some(all) = c.described.lock().unwrap().as_ref() {
        return Ok(described_schema(Some(all), name));
    }
    let all = describe(c).await?;
    let d = described_schema(Some(&all), name);
    *c.described.lock().unwrap() = Some(all);
    Ok(d)
}

/// Manifest of the other side, see [`manifest_of`].
pub async fn remote_manifest(c: &RpcConn) -> Result<Vec<Method>, CallError> {
    Ok(manifest_of(c).await?.to_vec())
}

/// Manifest of the other side, once per connection: from the cache of the node (SPEC 7) or via
/// `$manifest`, checked against the hash from the HELLO.
pub(crate) async fn manifest_of(c: &RpcConn) -> Result<Arc<Vec<Method>>, CallError> {
    if let Some((ms, _)) = c.manifest.get() {
        return Ok(ms.clone());
    }
    let hash = c
        .remote_hello
        .as_ref()
        .map(|h| h.manifest_hash.clone())
        .unwrap_or_default();
    let peer = c.peer.clone().unwrap_or(PeerId(vec![]));
    let cache = c.cache.as_ref();
    let cached = cache.and_then(|x| cache_get(&mut x.lock().unwrap(), &peer, &hash));
    if let Some(ms) = cached {
        let _ = c.manifest.set((ms.clone(), true));
        return Ok(ms);
    }
    let res = invoke(c, METHOD_MANIFEST, vec![]).await?;
    match verify_manifest(&res, &hash) {
        Ok(ms) => {
            let ms = Arc::new(ms);
            if let Some(x) = cache {
                cache_put(&mut x.lock().unwrap(), &peer, &hash, ms.clone());
            }
            let _ = c.manifest.set((ms.clone(), false));
            Ok(ms)
        }
        Err(_) => {
            close_rpc(c); // wrong manifest: the other side misbehaves
            Err(call_error(
                CODE_BAD_REQUEST,
                Some("manifest does not match the hash"),
            ))
        }
    }
}

/// Calls a method by its name (loads the manifest if needed).
pub async fn invoke_name(c: &RpcConn, name: &str, args: Vec<Value>) -> Result<Value, CallError> {
    let ms = manifest_of(c).await?;
    let m = find_method(&ms, name).ok_or_else(|| call_error(CODE_NOT_FOUND, Some(name)))?;
    if m.kind != KIND_CALL {
        return Err(call_error(
            CODE_BAD_REQUEST,
            Some("method is not a simple call"),
        ));
    }
    invoke(c, m.id, args).await
}

/// Calls `$describe` of the other side: every description in its standard text.
pub async fn describe(c: &RpcConn) -> Result<Value, CallError> {
    invoke(c, METHOD_DESCRIBE, vec![]).await
}

/// Like [`describe`], with the texts in `lang` (e.g. `de` or `de-CH`) where the other side has them.
/// Only for people who look at the methods: the language says something about them (SPEC 13.2). `en`
/// and "" ask without a language, which gives the same texts. An older node refuses a language
/// with 400: then the standard texts.
pub async fn describe_in(c: &RpcConn, lang: &str) -> Result<Value, CallError> {
    if lang.is_empty() || lang.eq_ignore_ascii_case(STANDARD_LANG) {
        return describe(c).await;
    }
    match invoke(c, METHOD_DESCRIBE, vec![Value::Text(lang.into())]).await {
        Err(e) if e.code == CODE_BAD_REQUEST => describe(c).await,
        r => r,
    }
}

/// Access of the connection (node or tool with roots), if any (e.g. for groups, PLANUNG GZ12).
pub fn conn_access(c: &RpcConn) -> Option<Arc<Access>> {
    c.access.clone()
}
