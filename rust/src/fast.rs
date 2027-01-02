//! Fast data (SPEC 5.7): items and NOTIFYs of a method with `"delivery": "fast"`, of which only the newest
//! value counts, or with `queue` the newest few. Over QUIC they go in datagrams, otherwise over the connection
//! like all others; the sender never waits, a new item takes the place of one that still waits. Same behaviour
//! as go/fast.go and js/src/fast.ts. The items that wait: fast_queue.rs.

use crate::bundle::pad_message;
use crate::callstate::{CallEvent, STREAM_WINDOW, may_receive_item, may_send_item};
use crate::cbor::Value;
use crate::datagram::{DatagramOpener, datagram_frame, open_datagram};
use crate::fast_pace::{Pace, STEP, StreamLine, may_pace, pace_credit, paced, widens};
use crate::fast_queue::{
    MAX_FAST_ITEMS, MAX_FAST_QUEUE, Rule, fast_entry, fast_rule, keep, make_room, take,
};
use crate::frames::Frame;
use crate::goaway::value_size;
use crate::lanes::break_off;
use crate::manifest::METHOD_FAST;
use crate::outbox::{
    encode_fitting, has_room, queue_encoded, queue_failed, room_to_send, send_frame,
};
use crate::quic_datagram::{QuicDatagrams, queue_datagram, recv_datagram};
use crate::rpc::{
    CODE_BAD_REQUEST, Entry, EntryData, EntryRef, RpcConn, add_item, mark_received, rpc_done,
    step_encoded, step_entry,
};
use crate::rpc_inbound::{abort_handler, handle_notify, input_fault};
use crate::rpc_outbound::wait_live;
use crate::rpc_service::{CallError, call_error};
use crate::stream::{Stream, end_error};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Instant;

/// The only value of `delivery` in the description of a method (SPEC 7.2).
pub const DELIVERY_FAST: &str = "fast";
/// The largest frame of a fast item or NOTIFY; it is never split.
pub const MAX_FAST_FRAME: usize = 1024;
/// How many entries `$fast` has.
pub(crate) const MAX_FAST_METHODS: usize = 1024;

/// What a connection knows about fast data. Its lock is taken last.
#[derive(Default)]
pub(crate) struct FastState {
    /// own `$fast` sent
    pub(crate) told: bool,
    /// from `$fast` of the other side; `None`: none came
    pub(crate) peer: Option<HashSet<u64>>,
    /// from there, too: `queue` and `ordered` of its methods
    pub(crate) rules: HashMap<u64, Rule>,
    /// own items that wait, of all calls, where there are no datagrams
    pub(crate) bytes: usize,
    /// open calls by the number of their stream (QUIC)
    pub(crate) calls: HashMap<u64, EntryRef>,
}

/// An own item that waits for a credit or for room.
pub(crate) struct OwnItem {
    pub(crate) value: Value,
    pub(crate) frame: Vec<u8>,
    pub(crate) since: Instant,
}

/// What this side sends in a fast stream.
#[derive(Default)]
pub(crate) struct Own {
    /// those that wait, unless they go in datagrams
    items: VecDeque<OwnItem>,
    /// somebody sends them
    flushing: bool,
    /// how much may be under way (`stream_pace`)
    pub(crate) pace: Option<Pace>,
    /// so many items the other side lets come at once besides the initial window (its `widen`)
    wider: u64,
    /// a CREDIT has confirmed some
    credited: bool,
    /// one went in a datagram, so all others do, too
    in_datagrams: bool,
    /// never went out
    pub(crate) dropped: u64,
}

impl Own {
    pub(crate) fn line(&self, now: Instant) -> StreamLine {
        let since = |x: &OwnItem| now.duration_since(x.since);
        StreamLine {
            waiting: self.items.len(),
            waiting_bytes: self.items.iter().map(|x| x.frame.len()).sum(),
            waits: self.items.front().map(since).unwrap_or_default(),
            dropped: self.dropped,
            ..StreamLine::default()
        }
    }
}

/// So many items this side has sent without a CREDIT for them yet: of the initial window and of what came to it
/// (`widen`).
fn under_way(d: &EntryData) -> u64 {
    (STREAM_WINDOW + d.own.wider).saturating_sub(d.st.out)
}

/// A CREDIT for what this side sends; before the step of the call, and under the same lock: if an item went out in
/// between, `under_way` would count items that are not there.
pub(crate) fn on_credit(c: &RpcConn, e: &Entry, d: &mut EntryData, n: u64) {
    let known = e.callee || c.fast.lock().unwrap().peer.is_some();
    let queue = known.then(|| fast_rule(c, e).queue);
    if widens(n, under_way(d), STREAM_WINDOW + d.own.wider, queue) {
        d.own.wider = (d.own.wider + n).min(MAX_FAST_QUEUE as u64);
        return;
    }
    d.own.credited = true;
    if let Some(p) = &mut d.own.pace {
        pace_credit(p, Instant::now(), n);
    }
}

/// Does fast data go in datagrams on this connection? Over QUIC, if the other side takes them. Without
/// them a program works just the same, only later values may have to wait for earlier ones.
pub fn has_datagrams(c: &RpcConn) -> bool {
    datagrams(c).is_some()
}

pub(crate) fn datagrams(c: &RpcConn) -> Option<&Arc<QuicDatagrams>> {
    let d = c.streams.as_ref().map(|s| &s.datagrams);
    d.filter(|d| d.taken)
}

/// Where the own items of this call go, if it is in datagrams. With `stream_pace` they go over its stream, unless
/// the other side turns out to be one that lets no more than 16 come at once (SPEC 5.7).
pub(crate) fn in_datagrams<'a>(
    c: &'a RpcConn,
    d: &EntryData,
    queue: usize,
) -> Option<&'a Arc<QuicDatagrams>> {
    let own = &d.own;
    let wide = queue as u64 > STREAM_WINDOW && (own.wider > 0 || !own.credited);
    let stream = own.pace.is_some() && wide && !own.in_datagrams;
    datagrams(c).filter(|_| !stream)
}

/// Is a description that of a method for fast data?
pub(crate) fn is_fast(describe: Option<&Value>) -> bool {
    let Some(Value::Map(d)) = describe else {
        return false;
    };
    let text = |v: &Value, t: &str| matches!(v, Value::Text(x) if x == t);
    d.iter()
        .any(|(k, v)| text(k, "delivery") && text(v, DELIVERY_FAST))
}

/// Says once which methods take fast data, as soon as the other side may use one of them.
pub(crate) fn tell_fast(c: &RpcConn) {
    if std::mem::replace(&mut c.fast.lock().unwrap().told, true) {
        return;
    }
    let f = Frame::Notify {
        method: METHOD_FAST,
        args: c.service.fast_args.clone(),
    };
    send_frame(c, &c.lane, &f);
}

/// `$fast` of the other side. `false`: it was not the first one, and is ignored.
pub(crate) fn on_fast(st: &mut FastState, args: &[Value]) -> bool {
    if st.peer.is_some() {
        return false;
    }
    let args = &args[..args.len().min(MAX_FAST_METHODS)];
    let ids = args.iter().filter_map(|a| match a {
        Value::Int(n) => u64::try_from(*n).ok(),
        _ => None,
    });
    st.peer = Some(ids.collect());
    st.rules = args.iter().filter_map(fast_entry).collect();
    true
}

/// Lets the other side of a fast stream send as many items ahead as may wait, if that is more than the initial
/// window (SPEC 5.7). Otherwise a burst comes in pieces of 16, one for each time there and back. Once per call,
/// also where there are datagrams: the other side may still send over the stream (`stream_pace`). At the caller
/// only after the CALL. A CREDIT for 8 items would look like one for items that have come, so with a queue of 24 it
/// is two for 4.
pub(crate) fn widen(c: &RpcConn, e: &EntryRef) {
    let n = (fast_rule(c, e).queue as u64).saturating_sub(STREAM_WINDOW);
    if n == 0 {
        return;
    }
    if std::mem::replace(&mut e.data.lock().unwrap().widened, true) {
        return;
    }
    let parts = if n == STEP { 2 } else { 1 };
    let n = n / parts;
    for _ in 0..parts {
        if let Some(b) = encode_fitting(&Frame::Credit { id: e.id, n }) {
            step_encoded(c, e, CallEvent::Widen(n), b);
        }
    }
}

pub(crate) fn peer_takes_fast(c: &RpcConn, method: u64) -> bool {
    let st = c.fast.lock().unwrap();
    st.peer.as_ref().is_some_and(|p| p.contains(&method))
}

/// Do the own items of this call go fast?
pub(crate) fn sends_fast(c: &RpcConn, e: &EntryRef) -> bool {
    if e.callee {
        return e.fast;
    }
    peer_takes_fast(c, e.method)
}

fn too_large() -> CallError {
    call_error(CODE_BAD_REQUEST, Some("fast data of more than 1024 bytes"))
}

/// Sends an item of a fast stream; it never waits. `b` is the frame.
pub(crate) fn send_fast(s: &Stream, value: Value, b: Vec<u8>) -> Result<(), CallError> {
    if b.len() > MAX_FAST_FRAME {
        return Err(too_large());
    }
    let queue = fast_rule(&s.c, &s.e).queue;
    let mut data = s.e.data.lock().unwrap();
    let d = &mut *data;
    if !may_send_item(&d.st) {
        return Err(end_error(&s.e, d));
    }
    // while somebody still sends an older one over the stream, this one waits behind it
    if in_datagrams(&s.c, d, queue).is_some() && !d.own.flushing {
        let sent = item_in_datagram(&s.c, &s.e, d, queue, value);
        return sent.ok_or_else(|| call_error(CODE_BAD_REQUEST, Some("item not encodable")));
    }
    {
        let waiting = &mut s.c.fast.lock().unwrap().bytes;
        let item = OwnItem {
            value,
            frame: b,
            since: Instant::now(),
        };
        let gone = keep(&mut d.own.items, item, queue, waiting);
        d.own.dropped += gone;
        if let Some(p) = d.own.pace.as_mut().filter(|_| gone > 0) {
            p.dropped_at = Some(Instant::now());
        }
    }
    if std::mem::replace(&mut d.own.flushing, true) {
        return Ok(());
    }
    drop(data);
    if flush_fast(&s.c, &s.e) != Flushed::All {
        tokio::spawn(wait_fast(s.c.clone(), s.e.clone()));
    }
    Ok(())
}

/// `None`: not encodable.
fn item_in_datagram(
    c: &RpcConn,
    e: &EntryRef,
    d: &mut EntryData,
    queue: usize,
    value: Value,
) -> Option<()> {
    let (q, id) = (datagrams(c)?, e.lane.number);
    let b = encode_fitting(&Frame::Item { id, value })?;
    d.own.in_datagrams = true;
    d.own.dropped += queue_datagram(q, Some((id, queue)), pad_message(b, c.level));
    Some(())
}

#[derive(PartialEq)]
enum Flushed {
    All,
    NoCredit,
    NoRoom,
}

/// Sends the items that wait over the connection as far as they may go now. Only one at a time per call
/// (`flushing`), so that the order stays.
fn flush_fast(c: &RpcConn, e: &EntryRef) -> Flushed {
    let queue = fast_rule(c, e).queue;
    loop {
        let room = has_room(c, &e.lane);
        let item = {
            let d = &mut *e.data.lock().unwrap();
            let datagrams = in_datagrams(c, d, queue).is_some();
            let waiting = &mut c.fast.lock().unwrap().bytes;
            if !may_send_item(&d.st) {
                while take(&mut d.own.items, waiting).is_some() {} // nobody takes them any more
            }
            if datagrams {
                // an older node: from now on like without `stream_pace`
                while let Some(x) = take(&mut d.own.items, waiting) {
                    item_in_datagram(c, e, d, queue, x.value);
                }
            }
            let now = Instant::now();
            if !d.own.items.is_empty() {
                let full = d.own.pace.as_ref().is_some_and(|p| !may_pace(p, now));
                if d.st.out == 0 || full {
                    return Flushed::NoCredit; // both end with the next CREDIT
                }
                if !room {
                    return Flushed::NoRoom;
                }
            }
            let Some(item) = take(&mut d.own.items, waiting) else {
                d.own.flushing = false;
                return Flushed::All;
            };
            let (under_way, more) = (under_way(d), !d.own.items.is_empty());
            if let Some(p) = &mut d.own.pace {
                paced(p, now, item.frame.len(), under_way, more);
            }
            item
        };
        step_encoded(c, e, CallEvent::SendItem(item.value), item.frame);
    }
}

async fn wait_fast(c: RpcConn, e: EntryRef) {
    loop {
        let mut rx = e.changed.subscribe(); // before the look
        let no_room = match flush_fast(&c, &e) {
            Flushed::All => return,
            f => f == Flushed::NoRoom,
        };
        tokio::select! {
            _ = rx.changed() => {} // a credit, or the end
            () = room_to_send(&c, &e.lane), if no_room => {}
            () = rpc_done(&c) => return,
        }
    }
}

/// Sends a fast NOTIFY; it never waits. `b` is the frame.
pub(crate) fn notify_fast(c: &RpcConn, f: &Frame, b: Vec<u8>) -> Result<(), CallError> {
    if b.len() > MAX_FAST_FRAME {
        return Err(too_large());
    }
    if let Some(q) = datagrams(c) {
        c.state.lock().unwrap().last = Instant::now(); // the connection is in use (9.2)
        queue_datagram(q, None, pad_message(b, c.level));
    } else if has_room(c, &c.lane) {
        let sent = queue_encoded(c, &mut c.state.lock().unwrap(), &c.lane, f, b);
        if !sent {
            queue_failed(c);
        }
    }
    Ok(())
}

/// Takes the datagrams of the other side, after its first message on the first stream (SPEC 5.6).
pub(crate) async fn read_datagrams(c: RpcConn, q: Arc<QuicDatagrams>, mut o: DatagramOpener) {
    if wait_live(&c).await.is_err() {
        return;
    }
    for i in 1usize.. {
        let b = tokio::select! {
            b = recv_datagram(&q) => b,
            () = rpc_done(&c) => return,
        };
        if let Some((pt, n)) = open_datagram(&mut o, &b)
            && !receive_datagram(&c, n, &pt)
        {
            return break_off(&c, "protocol");
        }
        if i.is_multiple_of(MAX_FAST_ITEMS) {
            // no more than a call keeps: tokio may have the handler wait for this task, and with a fast peer the
            // next datagram is always there
            tokio::task::yield_now().await;
        }
    }
}

/// Handles the content of a datagram with the counter `n`; false = connection error.
fn receive_datagram(c: &RpcConn, n: u64, pt: &[u8]) -> bool {
    let Some(f) = datagram_frame(pt) else {
        return false;
    };
    mark_received(c);
    match f {
        Frame::Notify { method, args } if c.service.fast.contains(&method) => {
            handle_notify(c, method, args);
        }
        Frame::Item { id, value } => {
            let e = c.fast.lock().unwrap().calls.get(&id).cloned();
            if let Some(e) = e {
                take_fast(c, &e, n, value);
            }
        }
        _ => {}
    }
    true
}

/// Hands an item from a datagram to its call.
pub(crate) fn take_fast(c: &RpcConn, e: &EntryRef, n: u64, value: Value) {
    let rule = fast_rule(c, e);
    let bad = {
        let mut d = e.data.lock().unwrap();
        let late = d.last_datagram.is_some_and(|last| n <= last);
        if !may_receive_item(&d.st) || (e.callee && !e.fast) || (late && rule.ordered) {
            return;
        }
        d.last_datagram = d.last_datagram.max(Some(n)); // items that still come over the stream are older
        let bad = input_fault(e, &value);
        if bad.is_none() {
            if !make_room(c, &mut d, rule, n + 1, value_size(&value)) {
                return;
            }
            add_item(c, &mut d, value, n + 1);
        }
        bad
    };
    if bad.is_some() {
        step_entry(c, e, CallEvent::Fail(CODE_BAD_REQUEST), bad);
        abort_handler(e);
    } else {
        e.changed.send_modify(|v| *v += 1);
    }
}

#[cfg(test)]
#[path = "fast_tests.rs"]
mod tests;
