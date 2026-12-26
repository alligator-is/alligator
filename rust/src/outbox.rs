//! What waits to go out on a connection (SPEC 5, 6.5): frames go bundled, and a peer that does not
//! take them can neither fill the memory nor stay for ever.
//!
//! - Sending never waits. Items of streams and NOTIFYs of the application wait in `room_to_send`
//!   while more than [`SEND_HIGH`] bytes wait already.
//! - Above [`MAX_WAITING`] nothing more is read: that much only a peer can cause that sends calls
//!   and does not take the answers.
//! - A peer that takes nothing for the write timeout is lost, and the connection closes.

use crate::bundle::pad_message;
use crate::frames::{Frame, encode_frames};
use crate::noise::encrypt;
use crate::rpc::{RpcConn, State, close_rpc, half_close, rpc_closed};
use crate::transport::{BoxStream, MAX_PLAINTEXT, write_frame};
use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::io::{AsyncWriteExt, WriteHalf};
use tokio::sync::Notify;
use tokio::time::timeout;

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
/// A closed connection gets this long to end its transport in order.
const END_TIMEOUT: Duration = Duration::from_secs(1);

/// The encoded frames that wait. The lock is taken last, also under the state of the connection.
pub(crate) struct Outbox {
    list: Mutex<Waiting>,
    /// something to write
    wake: Notify,
    /// there is room again
    room: Notify,
    timeout: Duration,
}

#[derive(Default)]
struct Waiting {
    frames: VecDeque<Vec<u8>>,
    /// bytes of these frames and of what is being written, with `FRAME_COST` each
    bytes: usize,
    /// nothing goes out anymore, and nobody waits
    closed: bool,
}

pub(crate) fn new_outbox(timeout: Duration) -> Outbox {
    Outbox {
        list: Mutex::default(),
        wake: Notify::new(),
        room: Notify::new(),
        timeout,
    }
}

/// Queues a frame for the write task; what accumulates goes out bundled in one Noise message
/// (SPEC 5).
pub(crate) fn send_frame(c: &RpcConn, f: &Frame) {
    if rpc_closed(c) {
        return;
    }
    let sent = queue_frame(c, &mut c.state.lock().unwrap(), f);
    if !sent {
        queue_failed(c);
    }
}

/// `send_frame` with the state of the connection locked; `queue_failed` follows after unlocking if
/// it gives false.
pub(crate) fn queue_frame(c: &RpcConn, st: &mut State, f: &Frame) -> bool {
    let Ok(b) = encode_frames(std::slice::from_ref(f)) else {
        return false;
    };
    let mut w = c.outbox.list.lock().unwrap();
    if b.len() > MAX_PLAINTEXT || w.closed {
        return false;
    }
    w.bytes += b.len() + FRAME_COST;
    w.frames.push_back(b);
    drop(w);
    c.outbox.wake.notify_one();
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

/// Bytes that wait to go out (SPEC 6.5).
pub fn waiting_bytes(c: &RpcConn) -> usize {
    c.outbox.list.lock().unwrap().bytes
}

/// Waits until the peer has taken enough for more items and NOTIFYs.
pub(crate) async fn room_to_send(c: &RpcConn) {
    loop {
        let room = c.outbox.room.notified();
        tokio::pin!(room);
        room.as_mut().enable(); // before the look: what becomes free from now on wakes
        if waiting_bytes(c) <= SEND_HIGH {
            return;
        }
        room.await;
    }
}

/// As many frames as fit together into one message, with their number and what `written` gives back.
fn take_message(o: &Outbox) -> Option<(Vec<u8>, u64, usize)> {
    let mut w = o.list.lock().unwrap();
    let mut msg = w.frames.pop_front()?;
    let mut n = 1;
    while let Some(b) = w.frames.front()
        && msg.len() + b.len() <= MAX_PLAINTEXT
    {
        msg.extend(b);
        w.frames.pop_front();
        n += 1;
    }
    let cost = msg.len() + n * FRAME_COST;
    Some((msg, n as u64, cost))
}

/// The transport has taken a message.
fn written(c: &RpcConn, cost: usize) {
    let now = {
        let mut w = c.outbox.list.lock().unwrap();
        w.bytes = w.bytes.saturating_sub(cost);
        w.bytes
    };
    if now <= SEND_HIGH {
        c.outbox.room.notify_waiters();
    }
    if now <= MAX_WAITING {
        c.buf_free.notify_one();
    }
}

/// The write side is over: nothing goes out anymore, and nobody waits.
pub(crate) fn drop_outbox(c: &RpcConn) {
    *c.outbox.list.lock().unwrap() = Waiting {
        closed: true,
        ..Waiting::default()
    };
    c.outbox.room.notify_waiters();
}

/// Waits for a frame, lets others run briefly and then empties the queue; what fits together
/// becomes one message (padded per 5.3 at level 1).
pub(crate) async fn write_loop(c: RpcConn, mut w: WriteHalf<BoxStream>) {
    let mut done = c.done.subscribe();
    let mut closing = c.closing.subscribe();
    'all: loop {
        let last = tokio::select! {
            _ = c.outbox.wake.notified() => false,
            _ = done.wait_for(|d| *d) => break,
            // graceful close: what is still queued, then the end of the write side
            _ = closing.wait_for(|d| *d) => true,
        };
        if !last {
            tokio::task::yield_now().await;
        }
        while let Some((msg, n, cost)) = take_message(&c.outbox) {
            let pt = pad_message(msg, c.level);
            let ct = encrypt(&mut c.transport.lock().unwrap(), &pt);
            // count before writing: otherwise the answer can arrive before it is counted
            c.sent_messages.fetch_add(1, Ordering::Relaxed);
            c.sent_frames.fetch_add(n, Ordering::Relaxed);
            let Ok(ct) = ct else {
                close_rpc(&c);
                break 'all;
            };
            // a peer that takes nothing must not keep this task, and with it the transport, alive
            let ok = tokio::select! {
                r = timeout(c.outbox.timeout, write_frame(&mut w, &ct)) => matches!(r, Ok(Ok(()))),
                _ = done.wait_for(|d| *d) => false,
            };
            if !ok {
                close_rpc(&c);
                break 'all;
            }
            written(&c, cost);
        }
        if last {
            break;
        }
    }
    drop_outbox(&c);
    // the end after the last message, unless the peer does not even take that
    let limit = match rpc_closed(&c) {
        true => END_TIMEOUT,
        false => c.outbox.timeout,
    };
    timeout(limit, w.shutdown()).await.ok();
    // A named pipe cannot close only its write side; what is written still arrives, so on a
    // graceful close it ends whole once the queue is out (SPEC 6.6).
    if *c.closing.borrow() && !half_close(&c) {
        close_rpc(&c);
    }
}
