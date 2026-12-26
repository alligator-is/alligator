//! Calls that wait until their peer is admitted and its tokens are loaded (SPEC 8.7, 8.10).
//! What arrives for them meanwhile is kept and handled right after the call: a caller may send
//! the first items of its stream at once (6.3) and does not know that the call is waiting.

use crate::cbor::Value;
use crate::frames::Frame;
use crate::goaway::value_size;
use crate::lanes::LaneRef;
use crate::outbox::send_all;
use crate::rpc::{CODE_CANCELED, CODE_TOO_MANY, RpcConn, State};
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// A waiting call with what arrived for it; `held` counts in the byte budget of the connection
/// (6.5). `started`: its turn has come, it stays here until it runs or is refused.
pub(crate) struct WaitingCall {
    pub lane: LaneRef,
    pub id: u64,
    pub method: u64,
    pub args: Vec<Value>,
    pub frames: Vec<Frame>,
    pub held: usize,
    pub started: bool,
}

/// What a kept frame counts besides its values, so that many small ones do not pass for free.
const FRAME_BYTES: usize = 128;

/// Lets a call wait. false: its arguments no longer fit into the byte budget (6.5), and it is to be
/// refused. Reading no further, as for items, would also keep away the tokens it is waiting for.
pub(crate) fn hold_call(
    c: &RpcConn,
    st: &mut State,
    l: &LaneRef,
    id: u64,
    method: u64,
    args: Vec<Value>,
) -> bool {
    let held = FRAME_BYTES + args.iter().map(value_size).sum::<usize>();
    if c.buffered.load(Ordering::SeqCst) + held > c.max_buffered {
        return false;
    }
    c.buffered.fetch_add(held, Ordering::SeqCst);
    st.pending.push(WaitingCall {
        lane: l.clone(),
        id,
        method,
        args,
        frames: Vec::new(),
        held,
        started: false,
    });
    true
}

/// Keeps a frame of the caller for the waiting call `id`. Gives the frame back if none waits,
/// otherwise what to send after unlocking (`send_all`).
pub(crate) fn hold_frame(
    c: &RpcConn,
    st: &mut State,
    l: &LaneRef,
    id: u64,
    f: Frame,
) -> Result<Option<Frame>, Frame> {
    let found = |w: &&mut WaitingCall| w.id == id && Arc::ptr_eq(&w.lane, l);
    let Some(w) = st.pending.iter_mut().find(found) else {
        return Err(f);
    };
    let n = FRAME_BYTES
        + match &f {
            Frame::Item { value, .. } => value_size(value),
            Frame::Done { result, .. } => result.as_ref().map_or(0, value_size),
            _ => 0,
        };
    let canceled = matches!(f, Frame::Error { .. });
    let full = c.buffered.load(Ordering::SeqCst) + n > c.max_buffered;
    if (canceled || full) && !w.started {
        // cancelled by the caller, or too much for the byte budget: it never runs, the answer
        // frees the ID (6.2)
        take_waiting(c, st, id);
        st.unsent += 1;
        return Ok(Some(Frame::Error {
            id,
            code: match canceled {
                true => CODE_CANCELED,
                false => CODE_TOO_MANY,
            },
            message: None,
        }));
    }
    w.frames.push(f);
    w.held += n;
    c.buffered.fetch_add(n, Ordering::SeqCst);
    Ok(None)
}

/// Takes all calls off the waiting ones whose turn has not come. They need [`refuse_waiting`] after
/// unlocking.
pub(crate) fn take_all_waiting(c: &RpcConn, st: &mut State) -> Vec<(LaneRef, u64)> {
    let waiting = st.pending.iter().filter(|w| !w.started);
    let taken: Vec<_> = waiting.map(|w| (w.lane.clone(), w.id)).collect();
    for (_, id) in &taken {
        take_waiting(c, st, *id);
    }
    st.unsent += taken.len();
    taken
}

/// Answers calls that never ran with an ERROR each.
pub(crate) fn refuse_waiting(c: &RpcConn, taken: Vec<(LaneRef, u64)>, code: u64) {
    for (l, id) in taken {
        let message = None;
        send_all(c, &l, &[Frame::Error { id, code, message }]);
    }
}

/// Takes a call off the waiting ones, frees its bytes in the budget and gives what arrived for it.
pub(crate) fn take_waiting(c: &RpcConn, st: &mut State, id: u64) -> Vec<Frame> {
    let Some(i) = st.pending.iter().position(|w| w.id == id) else {
        return Vec::new();
    };
    let w = st.pending.remove(i);
    c.buffered.fetch_sub(w.held, Ordering::SeqCst);
    c.buf_free.notify_waiters();
    w.frames
}
