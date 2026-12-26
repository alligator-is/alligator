//! The ways of the frames (SPEC 5.6). Over TCP, WebSocket and the local transport there is one lane for
//! everything. Over QUIC every call has a stream of its own, so that a lost packet or a slow reader
//! only holds up its own call; the first stream carries the NOTIFYs, with `$goaway` among them.
//! Same behaviour as go/lanes.go.

use crate::bundle::pad_message;
use crate::callstate::CallEvent;
use crate::frames::{Frame, encode_frames};
use crate::goaway::{DEFAULT_DRAIN_GRACE, going_away_hook};
use crate::noise::encrypt;
use crate::quic::{
    QUIC_LINGER, QUIC_STREAMS, QuicRecv, QuicSend, QuicStreams, accept_quic_stream, break_quic,
    close_quic, finish_quic, open_quic_stream, quic_closed, recv_quic, send_quic,
};
use crate::rpc::{EntryRef, RpcConn, State, close_rpc, own_id, rpc_closed, rpc_done};
use crate::rpc::{step_done, step_locked};
use crate::rpc_access::audit_conn;
use crate::rpc_inbound::receive;
use crate::rpc_outbound::not_sent;
use crate::rpc_service::CallError;
use crate::transport::{BoxStream, MAX_PLAINTEXT, TransportError, write_frame};
use crate::waiting::take_waiting;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncWriteExt, WriteHalf};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

/// One way for frames: that of the connection or, over QUIC, that of one call.
pub(crate) struct Lane {
    /// encoded frames for the writer (batching, SPEC 5)
    queue: mpsc::UnboundedSender<Vec<u8>>,
    /// belongs to a single call, on a stream of its own
    single: bool,
    /// only for a single call: nothing follows what is in the queue
    ending: watch::Sender<bool>,
    /// only for a single call; locked after the state of the connection
    s: Mutex<LaneState>,
}

#[derive(Default)]
struct LaneState {
    /// of the CALL that went or came over it
    id: Option<u64>,
    /// so did the last frame of the callee: DONE or ERROR
    answered: bool,
    /// the writer has ended, further frames go nowhere
    over: bool,
    /// frames in the queue
    unwritten: usize,
}

pub(crate) type LaneRef = Arc<Lane>;

/// Where the writer of a lane writes.
pub(crate) enum Out {
    Conn(WriteHalf<BoxStream>),
    Call(QuicSend),
}

/// The largest number of own open calls over QUIC (SPEC 6.5). The rest of the streams the other side
/// allows is for the first one and for `$ping`: s2n-quic only gives streams back once a tenth of
/// them has ended.
pub const QUIC_CALLS: usize = QUIC_STREAMS as usize - 32;

/// Does every call have a stream of its own?
pub(crate) fn own_lanes(c: &RpcConn) -> bool {
    c.streams.is_some()
}

pub(crate) fn create_lane(single: bool) -> (LaneRef, mpsc::UnboundedReceiver<Vec<u8>>) {
    let (queue, rx) = mpsc::unbounded_channel();
    let lane = Lane {
        queue,
        single,
        ending: watch::Sender::new(false),
        s: Mutex::default(),
    };
    (Arc::new(lane), rx)
}

fn new_call_lane(c: &RpcConn, send: QuicSend) -> LaneRef {
    let (l, rx) = create_lane(true);
    tokio::spawn(write_loop(c.clone(), l.clone(), rx, Out::Call(send)));
    l
}

/// The lane for a new own call, with what to read from over QUIC ([`start_call`]). There it waits while
/// the other side allows no further stream. A lane that is not used after all needs [`end_lane`].
pub(crate) async fn lane_for_call(c: &RpcConn) -> Result<(LaneRef, Option<QuicRecv>), CallError> {
    let Some(streams) = &c.streams else {
        return Ok((c.lane.clone(), None));
    };
    let s = open_quic_stream(streams).await.map_err(|_| not_sent(c))?;
    Ok((new_call_lane(c, s.send), Some(s.recv)))
}

/// The CALL with this ID goes over the lane; `counts`: `$goaway` tells the other side about it.
pub(crate) fn start_call(
    c: &RpcConn,
    st: &mut State,
    l: &LaneRef,
    recv: Option<QuicRecv>,
    id: u64,
    counts: bool,
) {
    let Some(recv) = recv else { return };
    l.s.lock().unwrap().id = Some(id);
    st.called += u64::from(counts);
    tokio::spawn(read_call(c.clone(), l.clone(), recv));
}

/// Nothing follows what is in the queue; not for the lane of the connection.
pub(crate) fn end_lane(l: &LaneRef) {
    if l.single {
        l.ending.send_replace(true);
    }
}

/// Queues a frame for the writer of a lane. Frames that accumulate until then go out batched in one
/// Noise message.
pub(crate) fn send_frame(c: &RpcConn, l: &LaneRef, f: &Frame) {
    if rpc_closed(c) {
        return;
    }
    let sent = queue_frame(c, &mut c.state.lock().unwrap(), l, f);
    if !sent {
        queue_failed(c);
    }
}

/// `send_frame` with the state of the connection locked; `queue_failed` follows after unlocking if
/// it gives false.
pub(crate) fn queue_frame(c: &RpcConn, st: &mut State, l: &LaneRef, f: &Frame) -> bool {
    let b = match encode_frames(std::slice::from_ref(f)) {
        Ok(b) if b.len() <= MAX_PLAINTEXT => b,
        _ => return false,
    };
    let last = match f {
        Frame::Done { id, .. } | Frame::Error { id, .. } => l.single && !own_id(c, *id),
        _ => false,
    };
    if l.single {
        let mut s = l.s.lock().unwrap();
        // The call has ended meanwhile. A handler may still send an ITEM while the other side
        // cancels, and nothing may follow the answer.
        if s.over || s.answered {
            return true;
        }
        s.unwritten += 1;
        st.unwritten += 1;
        s.answered = last; // before it is queued: the caller may end its side at once
    }
    let sent = l.queue.send(b).is_ok();
    if last {
        end_lane(l);
    }
    if sent {
        st.last = Instant::now();
    }
    sent
}

pub(crate) fn queue_failed(c: &RpcConn) {
    if !*c.closing.borrow() {
        close_rpc(c); // after a graceful close nothing more goes out
    }
}

/// Sends frames of steps of one call that were counted in `unsent`.
pub(crate) fn send_all(c: &RpcConn, l: &LaneRef, fs: &[Frame]) {
    if fs.is_empty() {
        return;
    }
    fs.iter().for_each(|f| send_frame(c, l, f));
    c.state.lock().unwrap().unsent -= fs.len();
}

/// Counts frames that no longer wait for the writer of a call.
fn wrote(c: &RpcConn, l: &LaneRef, n: usize) {
    if l.single {
        let mut st = c.state.lock().unwrap();
        let mut s = l.s.lock().unwrap();
        s.unwritten -= n;
        st.unwritten -= n;
    }
}

/// Encrypts and sends one message on a lane.
async fn send_message(c: &RpcConn, out: &mut Out, msg: &[u8]) -> bool {
    match out {
        Out::Call(s) => send_quic(s, msg).await.is_ok(),
        Out::Conn(w) => {
            let ct = encrypt(&mut c.transport.lock().unwrap(), msg);
            match ct {
                Ok(ct) => write_frame(w, &ct).await.is_ok(),
                Err(_) => false,
            }
        }
    }
}

/// Takes a frame, lets other tasks run briefly and then drains the channel with
/// `try_recv`. Whatever fits together into 65519 bytes becomes one message (padded at
/// level 1 per 5.3).
pub(crate) async fn write_loop(
    c: RpcConn,
    l: LaneRef,
    mut rx: mpsc::UnboundedReceiver<Vec<u8>>,
    mut out: Out,
) {
    let mut done = c.done.subscribe();
    // of the connection: a graceful close
    let mut ending = if l.single { &l.ending } else { &c.closing }.subscribe();
    let mut carry: Option<Vec<u8>> = None;
    loop {
        let mut msg = match carry.take() {
            Some(m) => m,
            None => {
                let m = tokio::select! {
                    m = rx.recv() => m,
                    _ = done.wait_for(|d| *d) => None,
                    // what is still queued, then the end of the write side
                    _ = ending.wait_for(|d| *d) => rx.try_recv().ok(),
                };
                let Some(m) = m else { break };
                tokio::task::yield_now().await;
                m
            }
        };
        let mut n = 1;
        while let Ok(b) = rx.try_recv() {
            if msg.len() + b.len() > MAX_PLAINTEXT {
                carry = Some(b);
                break;
            }
            msg.extend(b);
            n += 1;
        }
        let pt = pad_message(msg, c.level);
        // count before writing: otherwise the answer can arrive before it is counted
        c.sent_messages.fetch_add(1, Ordering::Relaxed);
        c.sent_frames.fetch_add(n as u64, Ordering::Relaxed);
        if !send_message(&c, &mut out, &pt).await {
            if !l.single || c.streams.as_ref().is_none_or(|s| quic_closed(s)) {
                close_rpc(&c);
            } else {
                lost(&c, &l); // somebody ended this one stream
            }
            break;
        }
        wrote(&c, &l, n);
    }
    end_writing(&c, &l, out).await;
}

/// The end of the writer: the write side of its stream, or of the connection.
async fn end_writing(c: &RpcConn, l: &LaneRef, out: Out) {
    let mut w = match out {
        Out::Conn(w) => w,
        Out::Call(mut s) => {
            {
                let mut st = c.state.lock().unwrap();
                let mut ls = l.s.lock().unwrap();
                ls.over = true;
                st.unwritten -= std::mem::take(&mut ls.unwritten);
            }
            if rpc_closed(c) {
                break_quic(&mut s); // whoever waits on the other side learns it at once
            } else {
                finish_quic(&mut s).ok();
            }
            return;
        }
    };
    end_calls(c).await;
    w.shutdown().await.ok();
    // A named pipe cannot close only its write side; what is written still arrives, so on a
    // graceful close it ends whole once the queue is out (SPEC 6.6).
    if *c.closing.borrow() && !half_close(c) {
        close_rpc(c);
    }
}

/// Can the connection close only its write side? Not the local transport on Windows (named
/// pipe; `remote_addr` is `None` there, 11.1).
fn half_close(c: &RpcConn) -> bool {
    !(cfg!(windows) && c.remote_addr.is_none())
}

/// Before the first stream ends, what is queued for the calls goes out, and calls that are still open end.
/// So the other side learns at once that nothing follows.
async fn end_calls(c: &RpcConn) {
    while own_lanes(c) && !rpc_closed(c) {
        {
            let st = c.state.lock().unwrap();
            if st.unwritten == 0 {
                let entries = st.out.values().chain(st.inbound.values()).map(|e| &e.lane);
                let waiting = st.pending.iter().map(|w| &w.lane);
                entries.chain(waiting).for_each(end_lane);
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

/// Ends a connection over QUIC after the call layer: once the first stream is out, or a moment later.
pub(crate) async fn end_quic(c: RpcConn, streams: Arc<QuicStreams>, writer: JoinHandle<()>) {
    rpc_done(&c).await;
    let _ = tokio::time::timeout(QUIC_LINGER, writer).await;
    close_quic(&streams);
}

/// Takes the streams of the other side, one for each of its calls.
pub(crate) async fn accept_lanes(c: RpcConn, streams: Arc<QuicStreams>) {
    while let Ok(s) = accept_quic_stream(&streams).await {
        let l = new_call_lane(&c, s.send);
        tokio::spawn(read_call(c.clone(), l, s.recv));
    }
    close_rpc(&c);
}

/// Reads the stream of one call until both sides have ended it.
async fn read_call(c: RpcConn, l: LaneRef, mut recv: QuicRecv) {
    let mut done = c.done.subscribe();
    loop {
        let msg = tokio::select! {
            m = recv_quic(&mut recv) => m,
            _ = done.wait_for(|d| *d) => break,
        };
        match msg {
            Ok(Some(msg)) => {
                if !receive(&c, &l, &msg) {
                    break;
                }
            }
            Err(TransportError::Connection) => {
                break_off(&c, "transport");
                break;
            }
            _ => {
                if c.streams.as_ref().is_none_or(|s| quic_closed(s)) {
                    close_rpc(&c);
                } else {
                    lost(&c, &l);
                }
                break;
            }
        }
        // The budget (SPEC 6.5) holds up only calls that wait for the application themselves.
        wait_for_room(&c, || held_by(&c, &l) > 0).await;
        let s = l.s.lock().unwrap();
        let answered = s.answered && s.id.is_some_and(|id| own_id(&c, id));
        drop(s);
        if answered {
            end_lane(&l);
        }
    }
    end_lane(&l);
}

/// Waits until the application has picked up enough (SPEC 6.5), as long as `held` says so.
pub(crate) async fn wait_for_room(c: &RpcConn, held: impl Fn() -> bool) {
    loop {
        let free = c.buf_free.notified();
        tokio::pin!(free);
        free.as_mut().enable(); // first, so that nothing is missed
        if c.buffered.load(Ordering::SeqCst) <= c.max_buffered || rpc_closed(c) || !held() {
            return;
        }
        free.await;
    }
}

/// The running call of a lane that belongs to a single one.
fn entry_on(c: &RpcConn, st: &State, l: &LaneRef) -> Option<EntryRef> {
    let id = l.s.lock().unwrap().id?;
    let map = if own_id(c, id) { &st.out } else { &st.inbound };
    map.get(&id).filter(|e| Arc::ptr_eq(&e.lane, l)).cloned()
}

/// Bytes of a call that the application has not picked up.
fn held_by(c: &RpcConn, l: &LaneRef) -> usize {
    let st = c.state.lock().unwrap();
    if let Some(e) = entry_on(c, &st, l) {
        return e.data.lock().unwrap().held;
    }
    let waiting = st.pending.iter().find(|w| Arc::ptr_eq(&w.lane, l));
    waiting.map_or(0, |w| w.held)
}

/// Checks a frame against the rules for lanes; false = connection error (SPEC 5.6).
pub(crate) fn on_lane(c: &RpcConn, l: &LaneRef, f: &Frame) -> bool {
    if !own_lanes(c) || matches!(f, Frame::Pad(_)) {
        return true;
    }
    let mut s = l.s.lock().unwrap();
    match f {
        Frame::Notify { .. } => !l.single,
        _ if !l.single => false,
        Frame::Call { id, .. } => s.id.replace(*id).is_none(),
        Frame::Item { id, .. }
        | Frame::Done { id, .. }
        | Frame::Error { id, .. }
        | Frame::Credit { id, .. } => {
            if s.id != Some(*id) {
                return false;
            }
            if own_id(c, *id) {
                if s.answered {
                    return false; // nothing follows the answer
                }
                s.answered = matches!(f, Frame::Done { .. } | Frame::Error { .. });
            }
            true
        }
        Frame::Pad(_) => true,
    }
}

/// Ends the connection after an error of the other side, at once and without a further message
/// (SPEC 5.1).
pub(crate) fn break_off(c: &RpcConn, why: &str) {
    audit_conn(c, "conn", why);
    if let Some(s) = &c.streams {
        close_quic(s);
    }
    close_rpc(c);
}

/// The stream of a call has ended. Usually the call has too. If not, somebody in the middle cut it off, or
/// the other side closes with calls open: the call is lost, never finished (SPEC 5.6).
fn lost(c: &RpcConn, l: &LaneRef) {
    let step = {
        let mut st = c.state.lock().unwrap();
        let (id, answered) = {
            let s = l.s.lock().unwrap();
            (s.id, s.answered)
        };
        let Some(id) = id.filter(|_| !answered) else {
            return; // a stream without any frame was opened for a call that did not start
        };
        let e = entry_on(c, &st, l);
        let on = |w: &crate::waiting::WaitingCall| Arc::ptr_eq(&w.lane, l) && !w.started;
        if e.is_none() && st.pending.iter().any(on) {
            take_waiting(c, &mut st, id);
        }
        e.map(|e| {
            let r = step_locked(c, &mut st, &e, CallEvent::ConnLost, &None);
            (e, r)
        })
    };
    if let Some((e, r)) = step {
        step_done(c, &e, &r, None);
    }
    end_soon(c);
}

/// Nothing new comes from the other side. Answers that are still on their way on other streams have a
/// moment, then the connection ends; new own calls go elsewhere.
pub(crate) fn end_soon(c: &RpcConn) {
    let first = {
        let mut st = c.state.lock().unwrap();
        if st.ending_soon || st.closed {
            return;
        }
        st.ending_soon = true;
        st.draining = true;
        !st.goaway_sent && st.goaway_recv.is_none()
    };
    if first {
        going_away_hook(c);
    }
    let c = c.clone();
    tokio::spawn(async move {
        let end = Instant::now() + DEFAULT_DRAIN_GRACE;
        while Instant::now() < end && !rpc_closed(&c) {
            if c.state.lock().unwrap().out.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        close_rpc(&c);
    });
}
