//! What waits to go out on a connection (SPEC 5, 6.5): frames go bundled, and a peer that does not
//! take them can neither fill the memory nor stay for ever.
//!
//! - Sending never waits. Items of streams and NOTIFYs of the application wait in `room_to_send`
//!   while more than [`SEND_HIGH`] bytes wait already. Over QUIC, where every call has a stream
//!   (lanes.rs), then only the items of a call whose own stream has something waiting: a slow one
//!   holds up no other.
//! - Above [`MAX_WAITING`] nothing more is read: that much only a peer can cause that sends calls
//!   and does not take the answers.
//! - A peer that takes nothing for the write timeout is lost, and the connection closes.
//! - s2n-quic keeps what the peer has not confirmed, up to 4 MiB for each stream. For all streams of
//!   calls together there is the limit of [`MAX_WAITING`], too (`keep`).

use crate::bundle::pad_message;
use crate::frames::{Frame, encode_frames};
use crate::lanes::{LaneRef, Out, end_lane, end_writing, lost, own_lanes, send_message};
use crate::quic::{QUIC_STREAM_WINDOW, QuicSend, finish_quic, flush_quic, quic_closed};
use crate::rpc::{RpcConn, State, close_rpc, own_id, rpc_closed, rpc_done};
use crate::transport::MAX_PLAINTEXT;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// Above this the application waits before it sends more items and NOTIFYs.
pub const SEND_HIGH: usize = 1 << 20;
/// Above this nothing more is read from the connection. Who keeps the limit of 64 open calls never
/// gets there: 64 answers and 64 own calls of the largest size and what streams may send are less.
/// Otherwise two nodes could both stop reading and wait for each other.
pub const MAX_WAITING: usize = 16 << 20;
/// Something waits and the transport takes nothing for this long: the connection is lost.
pub const DEFAULT_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
/// What a waiting frame costs besides its bytes, so that many small ones do not pass for free.
const FRAME_COST: usize = 256;

/// What waits on all lanes of a connection. The lock is taken last, after that of a lane.
pub(crate) struct Outbox {
    all: Mutex<Waiting>,
    pub(crate) timeout: Duration,
}

struct Waiting {
    /// bytes of the waiting frames and of what is being written, with `FRAME_COST` each
    bytes: usize,
    /// how many of these frames are on the stream of a call (QUIC)
    of_calls: usize,
    /// what s2n-quic keeps for the streams of calls, at most
    kept: usize,
    /// nothing goes out anymore, and nobody waits
    closed: bool,
    /// something has waited since then, or the transport last took something then
    since: Instant,
}

/// The frames that wait on one lane, encoded. Locked after the state of the connection and of the lane.
#[derive(Default)]
pub(crate) struct Queue {
    list: Mutex<Frames>,
    /// something to write
    wake: Notify,
    /// there is room again
    room: Notify,
}

#[derive(Default)]
struct Frames {
    frames: VecDeque<Vec<u8>>,
    /// how many they are, and their bytes with `FRAME_COST` each, also of what is being written
    count: usize,
    bytes: usize,
    /// the writer has ended, further frames go nowhere
    over: bool,
}

pub(crate) fn new_outbox(timeout: Duration) -> Outbox {
    let all = Mutex::new(Waiting {
        bytes: 0,
        of_calls: 0,
        kept: 0,
        closed: false,
        since: Instant::now(),
    });
    Outbox { all, timeout }
}

/// Queues a frame for the writer of a lane; what accumulates goes out bundled in one Noise message
/// (SPEC 5).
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
    encode_fitting(f).is_some_and(|b| queue_encoded(c, st, l, f, b))
}

/// The bytes of a frame if it can be encoded and fits into one message.
pub(crate) fn encode_fitting(f: &Frame) -> Option<Vec<u8>> {
    let b = encode_frames(std::slice::from_ref(f)).ok()?;
    (b.len() <= MAX_PLAINTEXT).then_some(b)
}

/// `queue_frame` with the bytes of the frame, for those who have encoded it already to see whether it
/// fits.
pub(crate) fn queue_encoded(
    c: &RpcConn,
    st: &mut State,
    l: &LaneRef,
    f: &Frame,
    b: Vec<u8>,
) -> bool {
    let last = match f {
        Frame::Done { id, .. } | Frame::Error { id, .. } => l.single && !own_id(c, *id),
        _ => false,
    };
    if l.single {
        let mut s = l.s.lock().unwrap();
        if s.answered {
            return true; // nothing follows the answer: a handler may still send while the caller cancels
        }
        s.answered = last; // before it goes out: the caller may end its side at once
    } else {
        st.greeted = true;
    }
    {
        let mut q = l.queue.list.lock().unwrap();
        let mut all = c.outbox.all.lock().unwrap();
        if all.closed || q.over {
            return !all.closed && l.single; // only this call has ended
        }
        if all.bytes == 0 {
            all.since = Instant::now();
        }
        let cost = b.len() + FRAME_COST;
        q.bytes += cost;
        q.count += 1;
        all.bytes += cost;
        all.of_calls += usize::from(l.single);
        q.frames.push_back(b);
    }
    l.queue.wake.notify_one();
    if last {
        end_lane(l);
    }
    st.last = Instant::now();
    true
}

/// A frame that could not be queued ends the connection, but after a graceful close the write side
/// is over and only what is still under way counts.
pub(crate) fn queue_failed(c: &RpcConn) {
    if !*c.closing.borrow() {
        close_rpc(c);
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

/// Bytes that wait to go out (SPEC 6.5).
pub fn waiting_bytes(c: &RpcConn) -> usize {
    c.outbox.all.lock().unwrap().bytes
}

/// Frames that wait on the streams of calls (QUIC).
pub(crate) fn unwritten(c: &RpcConn) -> usize {
    c.outbox.all.lock().unwrap().of_calls
}

/// May the application send more items and NOTIFYs on this lane?
pub(crate) fn has_room(c: &RpcConn, l: &LaneRef) -> bool {
    let q = l.queue.list.lock().unwrap();
    q.over || (own_lanes(c) && q.bytes == 0) || waiting_bytes(c) <= SEND_HIGH
}

/// Waits until the peer has taken enough for that.
pub(crate) async fn room_to_send(c: &RpcConn, l: &LaneRef) {
    loop {
        let room = l.queue.room.notified();
        tokio::pin!(room);
        room.as_mut().enable(); // before the look: what becomes free from now on wakes
        if has_room(c, l) {
            return;
        }
        room.await;
    }
}

/// As many frames as fit together into one message, with their number and what `written` gives back.
fn take_message(l: &LaneRef) -> Option<(Vec<u8>, usize, usize)> {
    let mut q = l.queue.list.lock().unwrap();
    let mut msg = q.frames.pop_front()?;
    let mut n = 1;
    while let Some(b) = q.frames.front()
        && msg.len() + b.len() <= MAX_PLAINTEXT
    {
        msg.extend(b);
        q.frames.pop_front();
        n += 1;
    }
    let cost = msg.len() + n * FRAME_COST;
    Some((msg, n, cost))
}

/// `n` frames of a lane no longer wait. `taken`: the transport has them.
fn take_off(c: &RpcConn, l: &LaneRef, q: &mut Frames, n: usize, cost: usize, taken: bool) {
    q.count -= n;
    q.bytes -= cost;
    let mut all = c.outbox.all.lock().unwrap();
    if all.closed {
        return;
    }
    let before = all.bytes;
    all.bytes -= cost;
    if l.single {
        all.of_calls -= n;
    }
    if taken {
        all.since = Instant::now();
    }
    if before > MAX_WAITING && all.bytes <= MAX_WAITING {
        c.buf_free.notify_waiters();
    }
}

/// The transport has taken a message of `n` frames.
fn written(c: &RpcConn, l: &LaneRef, n: usize, cost: usize) {
    take_off(c, l, &mut l.queue.list.lock().unwrap(), n, cost, true);
    if has_room(c, l) {
        l.queue.room.notify_waiters();
    }
}

/// The writer of a lane has ended: nothing more goes out there, and nobody waits for room.
pub(crate) fn end_queue(c: &RpcConn, l: &LaneRef) {
    {
        let mut q = l.queue.list.lock().unwrap();
        let (n, cost) = (q.count, q.bytes);
        take_off(c, l, &mut q, n, cost, false);
        q.over = true;
        q.frames.clear();
    }
    l.queue.room.notify_waiters();
}

/// The connection is closed. The writers of the lanes end by themselves ([`end_queue`]).
pub(crate) fn drop_outbox(c: &RpcConn) {
    let mut all = c.outbox.all.lock().unwrap();
    all.closed = true;
    all.bytes = 0;
    all.of_calls = 0;
}

/// Waits for a write as long as the transport takes something, on any lane; `None`: the peer is lost.
async fn in_time(c: &RpcConn, write: impl Future<Output = bool>) -> Option<bool> {
    tokio::pin!(write);
    let mut wait = c.outbox.timeout;
    loop {
        if let Ok(ok) = tokio::time::timeout(wait, &mut write).await {
            return Some(ok);
        }
        let quiet = c.outbox.all.lock().unwrap().since.elapsed();
        wait = c.outbox.timeout.checked_sub(quiet)?;
    }
}

/// Before `n` more bytes go to the stream of a call: s2n-quic keeps them until the peer has confirmed them.
/// `kept` is what it may still have of this stream, never more than its buffer. When all streams together
/// reach the limit, this one first waits until its own are confirmed, so each has at most one message more.
async fn keep(c: &RpcConn, out: &mut Out, kept: &mut usize, n: usize) -> bool {
    let Out::Call(s) = out else {
        return true; // a single stream
    };
    let more = |kept: usize| (kept + n).min(QUIC_STREAM_WINDOW as usize) - kept;
    let all = c.outbox.all.lock().unwrap().kept;
    if *kept > 0 && all + more(*kept) >= MAX_WAITING {
        if !flush_quic(s).await {
            return false;
        }
        confirmed(c, kept);
    }
    let n = more(*kept);
    *kept += n;
    c.outbox.all.lock().unwrap().kept += n;
    true
}

fn confirmed(c: &RpcConn, kept: &mut usize) {
    let mut all = c.outbox.all.lock().unwrap();
    all.kept -= std::mem::take(kept);
    all.since = Instant::now();
}

/// Ends the stream of a call in order. What it leaves behind counts until it is confirmed, unless that is no
/// more than a message.
pub(crate) async fn finish_kept(c: &RpcConn, s: &mut QuicSend, kept: &mut usize) {
    if finish_quic(s).is_ok() && *kept > 2 * MAX_PLAINTEXT {
        tokio::select! {
            _ = flush_quic(s) => {}
            () = rpc_done(c) => {}
        }
    }
    confirmed(c, kept);
}

/// Waits for a frame, lets others run briefly and then empties the queue of its lane; what fits together
/// becomes one message (padded per 5.3 at level 1).
pub(crate) async fn write_loop(c: RpcConn, l: LaneRef, mut out: Out) {
    let mut done = c.done.subscribe();
    let mut kept = 0;
    // of the connection: a graceful close
    let mut ending = if l.single { &l.ending } else { &c.closing }.subscribe();
    'all: loop {
        let last = tokio::select! {
            _ = l.queue.wake.notified() => false,
            _ = done.wait_for(|d| *d) => break,
            // what is still queued, then the end of the write side
            _ = ending.wait_for(|d| *d) => true,
        };
        if !last {
            tokio::task::yield_now().await;
        }
        while let Some((msg, n, cost)) = take_message(&l) {
            let pt = pad_message(msg, c.level);
            // count before writing: otherwise the answer can arrive before it is counted
            c.sent_messages.fetch_add(1, Ordering::Relaxed);
            c.sent_frames.fetch_add(n as u64, Ordering::Relaxed);
            // a peer that takes nothing must not keep this task, and with it the transport, alive
            let send = async {
                keep(&c, &mut out, &mut kept, pt.len()).await
                    && send_message(&c, &mut out, &pt).await
            };
            let sent = tokio::select! {
                sent = in_time(&c, send) => sent,
                _ = done.wait_for(|d| *d) => None,
            };
            if sent == Some(true) {
                written(&c, &l, n, cost);
                continue;
            }
            let whole = !l.single || c.streams.as_ref().is_none_or(|s| quic_closed(s));
            if sent.is_none() || whole {
                close_rpc(&c);
            } else {
                lost(&c, &l); // somebody ended this one stream
            }
            break 'all;
        }
        if last {
            break;
        }
    }
    end_writing(&c, &l, out, kept).await;
}
