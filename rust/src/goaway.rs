//! Byte budget and draining (SPEC 5.2, 6.5), `$goaway` (PLANUNG VM11).

use crate::cbor::Value;
use crate::frames::Frame;
use crate::manifest::METHOD_GOAWAY;
use crate::rpc::{
    CODE_GOING_AWAY, EntryData, RpcConn, State, close_rpc_gracefully, send_error, send_frame,
};
use crate::rpc_outbound::wait_live;
use crate::waiting::take_all_waiting;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

/// Number of own open calls (including cancelled ones whose ID is still taken).
pub fn outbound_len(c: &RpcConn) -> usize {
    c.state.lock().unwrap().out.len()
}

/// Estimated encoded size of a value in bytes; for the byte budget (SPEC 6.5) the
/// order of magnitude is enough.
pub fn value_size(v: &Value) -> usize {
    match v {
        Value::Bytes(b) => b.len() + 3,
        Value::Text(s) => s.len() + 3,
        Value::Array(a) => a.iter().map(value_size).sum::<usize>() + 3,
        Value::Map(m) => {
            m.iter()
                .map(|(k, x)| value_size(k) + value_size(x))
                .sum::<usize>()
                + 3
        }
        _ => 9,
    }
}

/// Releases bytes of a call in the budget and wakes the read loop.
pub(crate) fn release_bytes(c: &RpcConn, d: &mut EntryData, n: usize) {
    let n = n.min(d.held);
    if n == 0 {
        return;
    }
    d.held -= n;
    let now = c.buffered.fetch_sub(n, Ordering::SeqCst) - n;
    if now <= c.max_buffered {
        c.buf_free.notify_one();
    }
}

/// Bytes of ITEMs not picked up on the connection (SPEC 6.5).
pub fn buffered_bytes(c: &RpcConn) -> usize {
    c.buffered.load(Ordering::SeqCst)
}

/// Grace period before a draining connection without open calls closes (SPEC 5.2).
pub const DEFAULT_DRAIN_GRACE: Duration = Duration::from_secs(2);

/// Open calls in both directions, NOTIFY handlers and calls that wait for the admission (8.10)
/// included.
pub fn open_calls(c: &RpcConn) -> usize {
    open_in(&c.state.lock().unwrap())
}

fn open_in(st: &State) -> usize {
    st.inbound.len() + st.out.len() + st.notes.len() + st.pending.len()
}

/// Open incoming calls of the application, for `open` in `node.load.*` (13.5, PLANUNG BA7):
/// without protocol methods, `admin.…` and `node.…`, without own calls and notify handlers.
pub fn load_calls(c: &RpcConn) -> usize {
    let st = c.state.lock().unwrap();
    st.inbound
        .values()
        .filter(|e| e.data.lock().unwrap().load)
        .count()
}

/// Open calls in both directions that trigger no `$ping` (holds, PLANUNG VM10).
pub fn quiet_calls(c: &RpcConn) -> usize {
    let st = c.state.lock().unwrap();
    st.inbound
        .values()
        .chain(st.out.values())
        .filter(|e| e.data.lock().unwrap().quiet)
        .count()
}

/// Is the connection being drained?
pub fn rpc_draining(c: &RpcConn) -> bool {
    c.state.lock().unwrap().draining
}

/// Drains a connection (SPEC 5.2): it stays open until no calls are open any more
/// and nothing came or went for `grace`; then it closes. The grace period catches
/// calls that the peer still sends before it has switched over itself.
pub fn drain_rpc(c: &RpcConn, grace: Duration) {
    {
        let st = c.state.lock().unwrap();
        if st.closed || st.draining {
            return;
        }
    }
    goaway_rpc(c, GOAWAY_DUPLICATE, grace, None);
}

/// Reasons of `$goaway` (PLANUNG VM11); unknown ones count like [`GOAWAY_END`].
pub const GOAWAY_END: u64 = 0;
/// Idle timeout (9.2).
pub const GOAWAY_IDLE: u64 = 1;
/// The other connection is preferred (5.2).
pub const GOAWAY_DUPLICATE: u64 = 2;
/// A limit forces the close.
pub const GOAWAY_LIMIT: u64 = 3;
/// Switch from a relay to a direct connection.
pub const GOAWAY_DIRECT: u64 = 4;

/// Sends `$goaway` once (NOTIFY to ID 2^20): from now on CALLs of the other side get 421, also
/// those that wait for the admission, and no new own calls start. The responder sends it only once the initiator is live (B7).
pub fn send_goaway(c: &RpcConn, reason: u64) {
    let waiting = {
        let mut st = c.state.lock().unwrap();
        if st.closed || st.goaway_sent {
            return;
        }
        st.goaway_sent = true;
        st.goaway_sent_reason = Some(reason);
        let first = st.goaway_recv.is_none();
        let waiting = take_all_waiting(c, &mut st);
        drop(st);
        if first {
            going_away_hook(c);
        }
        waiting
    };
    for id in waiting {
        send_error(c, id, CODE_GOING_AWAY); // did not run: may go elsewhere (VM11)
    }
    let f = Frame::Notify {
        method: METHOD_GOAWAY,
        args: vec![Value::Int(reason as i128)],
    };
    if *c.live.borrow() {
        send_frame(c, &f);
        return;
    }
    let c = c.clone();
    tokio::spawn(async move {
        if wait_live(&c).await.is_ok() {
            send_frame(&c, &f);
        }
    });
}

/// Ends a connection cleanly (VM11, VM12): `$goaway`, running calls finish; once nothing is
/// open and the other side has sent its `$goaway` too, or nothing came or went for `grace`
/// (a peer without `$goaway`), the graceful close. With `max_wait` it closes after that time
/// at the latest. Returns at once; [`rpc_done`](crate::rpc::rpc_done) tells the end.
pub fn goaway_rpc(c: &RpcConn, reason: u64, grace: Duration, max_wait: Option<Duration>) {
    send_goaway(c, reason);
    start_closing(c, grace, max_wait);
}

/// Has one side sent `$goaway`? Then no new own calls.
pub fn going_away(c: &RpcConn) -> bool {
    let st = c.state.lock().unwrap();
    st.goaway_sent || st.goaway_recv.is_some()
}

/// Waits until one side has said `$goaway` (e.g. a hold ends then, PLANUNG VM10); never
/// returns for a connection that ends without one.
pub async fn rpc_away(c: &RpcConn) {
    let mut rx = c.away.subscribe();
    let _ = rx.wait_for(|a| *a).await;
}

/// Reason of the `$goaway` of a connection that goes away: the other side's if it came,
/// else the own one (e.g. for the connection manager, PLANUNG VM9).
pub fn goaway_reason(c: &RpcConn) -> Option<u64> {
    let st = c.state.lock().unwrap();
    st.goaway_recv.or(st.goaway_sent_reason)
}

/// Reason of the other side's `$goaway`, if it came.
pub fn goaway_received(c: &RpcConn) -> Option<u64> {
    c.state.lock().unwrap().goaway_recv
}

/// The other side goes away: close once nothing is open.
pub(crate) fn on_goaway(c: &RpcConn, args: &[Value]) {
    let reason = match args.first() {
        Some(Value::Int(r)) if *r >= 0 && *r <= u64::MAX as i128 => *r as u64,
        _ => GOAWAY_END,
    };
    {
        let mut st = c.state.lock().unwrap();
        if st.goaway_recv.is_some() {
            return;
        }
        st.goaway_recv = Some(reason);
        if !st.goaway_sent {
            drop(st);
            going_away_hook(c);
        }
    }
    start_closing(c, DEFAULT_DRAIN_GRACE, None);
}

/// Calls the hook of the connection manager once one side has said `$goaway`.
fn going_away_hook(c: &RpcConn) {
    c.away.send_replace(true);
    let f = c.on_going_away.lock().unwrap().clone();
    if let Some(f) = f {
        f();
    }
}

/// Sets the hook called once when one side says `$goaway` (for the connection manager); it
/// may run while other locks are held, so it should not block.
pub fn set_on_going_away(c: &RpcConn, f: Arc<dyn Fn() + Send + Sync>) {
    *c.on_going_away.lock().unwrap() = Some(f);
}

/// Does the connection run over a relay? Both sides know it, without an IP address (VM6b).
pub fn rpc_relayed(c: &RpcConn) -> bool {
    c.relayed.load(Ordering::SeqCst)
}

/// Marks an accepted connection as one over a relay (the listener of a reservation, U5).
pub fn mark_relayed(c: &RpcConn) {
    c.relayed.store(true, Ordering::SeqCst);
}

/// Watches a connection that goes away and closes it gracefully as soon as nothing is open
/// (see [`goaway_rpc`]). A watch with `max_wait` is added to one without.
fn start_closing(c: &RpcConn, grace: Duration, max_wait: Option<Duration>) {
    let start = Instant::now();
    {
        let mut st = c.state.lock().unwrap();
        if st.closed {
            return;
        }
        if st.watching && max_wait.is_none() {
            // already watched: after $goaway on both sides with nothing open, at once
            let now = st.goaway_sent && st.goaway_recv.is_some() && open_in(&st) == 0;
            drop(st);
            if now {
                let c = c.clone();
                tokio::spawn(async move { close_rpc_gracefully(&c, DEFAULT_DRAIN_GRACE).await });
            }
            return;
        }
        st.draining = true;
        st.watching = true;
        st.last = start;
    }
    let step = max_wait.map_or(grace, |m| grace.min(m)) / 4;
    let c = c.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(step.max(Duration::from_millis(5)));
        loop {
            tick.tick().await;
            let close = {
                let st = c.state.lock().unwrap();
                if st.closed {
                    return;
                }
                let quiet =
                    open_in(&st) == 0 && (st.goaway_recv.is_some() || st.last.elapsed() >= grace);
                quiet || max_wait.is_some_and(|m| start.elapsed() >= m)
            };
            if close {
                close_rpc_gracefully(&c, DEFAULT_DRAIN_GRACE).await;
                return;
            }
        }
    });
}
