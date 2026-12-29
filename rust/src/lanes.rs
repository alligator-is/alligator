//! The ways of the frames (SPEC 5.6). Over TCP, WebSocket and the local transport there is one lane for
//! everything. Over QUIC every call has a stream of its own, so that a lost packet or a slow reader
//! only holds up its own call; the first stream carries the NOTIFYs, with `$goaway` among them.
//! Same behaviour as go/lanes.go.

use crate::callstate::CallEvent;
use crate::frames::Frame;
use crate::goaway::{DEFAULT_DRAIN_GRACE, going_away_hook};
use crate::noise::encrypt;
use crate::outbox::{
    MAX_WAITING, Queue, end_queue, finish_kept, unwritten, waiting_bytes, write_loop,
};
use crate::quic::{
    QUIC_LINGER, QUIC_STREAMS, QuicRecv, QuicSend, QuicStreams, accept_quic_stream, break_quic,
    close_quic, finish_quic, open_quic_stream, quic_closed, recv_quic, send_quic,
};
use crate::reset::RunningStream;
use crate::rpc::{EntryRef, RpcConn, State, close_rpc, own_id, rpc_closed, rpc_done};
use crate::rpc::{step_done, step_locked};
use crate::rpc_access::audit_conn;
use crate::rpc_inbound::receive;
use crate::rpc_outbound::not_sent;
use crate::rpc_service::CallError;
use crate::transport::{TransportError, write_frame};
use crate::waiting::take_waiting;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncWriteExt, WriteHalf};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::timeout;

/// A closed connection gets this long to end its transport in order.
const END_TIMEOUT: Duration = Duration::from_secs(1);

/// One way for frames: that of the connection or, over QUIC, that of one call.
pub(crate) struct Lane {
    /// frames for the writer (batching, SPEC 5)
    pub(crate) queue: Queue,
    /// belongs to a single call, on a stream of its own
    pub(crate) single: bool,
    /// the number of this stream
    pub(crate) number: u64,
    /// only for a single call: nothing follows what is in the queue
    pub(crate) ending: watch::Sender<bool>,
    /// only for a single call; locked after the state of the connection
    pub(crate) s: Mutex<LaneState>,
}

#[derive(Default)]
pub(crate) struct LaneState {
    /// of the CALL that went or came over it
    id: Option<u64>,
    /// so did the last frame of the callee: DONE or ERROR
    pub(crate) answered: bool,
}

pub(crate) type LaneRef = Arc<Lane>;

/// Where the writer of a lane writes.
pub(crate) enum Out {
    Conn(WriteHalf<RunningStream>),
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

/// `stream`: the number of the stream for a single call.
pub(crate) fn create_lane(stream: Option<u64>) -> LaneRef {
    Arc::new(Lane {
        queue: Queue::default(),
        single: stream.is_some(),
        number: stream.unwrap_or(0),
        ending: watch::Sender::new(false),
        s: Mutex::default(),
    })
}

fn new_call_lane(c: &RpcConn, stream: u64, send: QuicSend) -> LaneRef {
    let l = create_lane(Some(stream));
    tokio::spawn(write_loop(c.clone(), l.clone(), Out::Call(send)));
    l
}

/// The lane for a new own call, with what to read from over QUIC ([`start_call`]). There it waits while
/// the other side allows no further stream. A lane that is not used after all needs [`end_lane`].
pub(crate) async fn lane_for_call(c: &RpcConn) -> Result<(LaneRef, Option<QuicRecv>), CallError> {
    let Some(streams) = &c.streams else {
        return Ok((c.lane.clone(), None));
    };
    let s = open_quic_stream(streams).await.map_err(|_| not_sent(c))?;
    Ok((new_call_lane(c, s.id, s.send), Some(s.recv)))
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
    tokio::spawn(read_call(c.clone(), l.clone(), recv, None));
}

/// Nothing follows what is in the queue; not for the lane of the connection.
pub(crate) fn end_lane(l: &LaneRef) {
    if l.single {
        l.ending.send_replace(true);
    }
}

/// Encrypts and sends one message on a lane.
pub(crate) async fn send_message(c: &RpcConn, out: &mut Out, msg: &[u8]) -> bool {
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

/// The end of the writer: the write side of its stream, or of the connection. `kept`: see `finish_kept`.
pub(crate) async fn end_writing(c: &RpcConn, l: &LaneRef, out: Out, mut kept: usize) {
    if !l.single && !rpc_closed(c) {
        end_calls(c).await;
    }
    end_queue(c, l);
    let mut w = match out {
        Out::Conn(w) => w,
        Out::Call(mut s) => {
            if rpc_closed(c) {
                break_quic(&mut s); // whoever waits on the other side learns it at once
            } else {
                finish_kept(c, &mut s, &mut kept).await;
            }
            return;
        }
    };
    // the end after the last message, unless the peer does not even take that
    let limit = match rpc_closed(c) {
        true => END_TIMEOUT,
        false => c.outbox.timeout,
    };
    timeout(limit, w.shutdown()).await.ok();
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
            if unwritten(c) == 0 {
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
        let l = create_lane(Some(s.id));
        tokio::spawn(read_call(c.clone(), l, s.recv, Some(s.send)));
    }
    close_rpc(&c);
}

/// Reads the stream of one call until both sides have ended it. `send`: for the writer, which starts with the
/// CALL of the other side: that one opens many streams with one packet (PLANUNG QU6a).
async fn read_call(c: RpcConn, l: LaneRef, mut recv: QuicRecv, mut send: Option<QuicSend>) {
    let mut done = c.done.subscribe();
    loop {
        let msg = tokio::select! {
            m = recv_quic(&mut recv) => m,
            _ = done.wait_for(|d| *d) => break,
        };
        match msg {
            Ok(Some(msg)) => {
                let on = receive(&c, &l, &msg);
                if l.s.lock().unwrap().id.is_some()
                    && let Some(send) = send.take()
                {
                    tokio::spawn(write_loop(c.clone(), l.clone(), Out::Call(send)));
                }
                if !on {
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
    if let Some(mut s) = send {
        finish_quic(&mut s).ok(); // no call came over it
    }
    end_lane(&l);
}

/// Reads no further (SPEC 6.5) while the application has to pick up, as long as `held` says so, or the peer
/// to take what waits for it.
pub(crate) async fn wait_for_room(c: &RpcConn, held: impl Fn() -> bool) {
    let mut rests = false;
    loop {
        let free = c.buf_free.notified();
        tokio::pin!(free);
        free.as_mut().enable(); // first, so that nothing is missed
        let full = waiting_bytes(c) > MAX_WAITING;
        let over = || c.buffered.load(Ordering::SeqCst) > c.max_buffered && held();
        if rpc_closed(c) || !(full || over()) {
            break;
        }
        // over QUIC the budget holds up only the stream of a call, and the answer to a $ping has its own
        if full || !own_lanes(c) {
            c.state.lock().unwrap().paused = true;
            rests = true;
        }
        free.await;
    }
    if rests && waiting_bytes(c) <= MAX_WAITING {
        let mut st = c.state.lock().unwrap();
        st.paused = false;
        st.last_recv = Instant::now();
        st.last_pause = Some(st.last_recv);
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
pub(crate) fn lost(c: &RpcConn, l: &LaneRef) {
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
