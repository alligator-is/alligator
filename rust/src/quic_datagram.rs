//! Datagrams over QUIC (RFC 9221) for s2n-quic: what waits for the way out and what has come (SPEC 5.7).
//! s2n-quic asks for them when it fills a packet, so what goes out is always the newest.
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::task::Waker;
use std::time::Instant;

use s2n_quic::connection::{Error, Handle};
use s2n_quic::provider::datagram::{
    ConnectionInfo, Endpoint, Packet, PreConnectionInfo, ReceiveContext, Receiver, Sender,
};
use tokio::sync::Notify;

use crate::datagram::{DATAGRAM_COST, DatagramSealer, seal_datagram};
use crate::fast_pace::{Lately, RATE_OVER, StreamLine, rate_of, went_through};
use crate::fast_queue::{keep, take};
use crate::quic_line::{HELD, STUCK_COUNTS, note_stuck, stays_stuck};

/// A peer that takes less gets none: this much fits into every packet of QUIC.
const MIN_SIZE: u64 = 1200;
/// How many NOTIFYs wait for the way out; then the oldest goes.
pub(crate) const MAX_FAST_NOTES: usize = 32;
/// How many datagrams wait to be read; then the oldest goes.
const MAX_UNREAD: usize = 128;

/// The datagrams of one connection.
pub(crate) struct QuicDatagrams {
    /// Does the other side take any?
    pub(crate) taken: bool,
    waker: Waker,
    pub(crate) out: Mutex<Out>,
    came: Mutex<VecDeque<Vec<u8>>>,
    news: Notify,
}

#[derive(Default)]
pub(crate) struct Out {
    /// there once the handshake is over
    pub(crate) sealer: Option<DatagramSealer>,
    /// whose turn it is: a call, by the number of its stream, or a NOTIFY (`None`)
    pub(crate) turns: VecDeque<Option<u64>>,
    notes: Waiting,
    calls: HashMap<u64, Waiting>,
    /// what waits of all calls
    bytes: usize,
    /// what went out of each call in the last moments
    lately: HashMap<u64, Lately>,
    /// when some of each call were dropped in whose place something had waited for long
    stuck: HashMap<u64, VecDeque<Instant>>,
}

pub(crate) struct Plaintext {
    pub(crate) bytes: Vec<u8>,
    since: Instant,
    /// since when its place is taken: by it, or by those dropped before it
    held: Instant,
}

/// The plaintexts of one call, or the NOTIFYs. A new one takes the last turn of those before it, if the oldest
/// has to go.
#[derive(Default)]
struct Waiting {
    plaintexts: VecDeque<Plaintext>,
    turns: usize,
}

fn datagrams(taken: bool, waker: Waker) -> Arc<QuicDatagrams> {
    Arc::new(QuicDatagrams {
        taken,
        waker,
        out: Mutex::default(),
        came: Mutex::default(),
        news: Notify::new(),
    })
}

/// For a connection without datagrams.
pub(crate) fn no_datagrams() -> Arc<QuicDatagrams> {
    datagrams(false, Waker::noop().clone())
}

/// Those of a connection after the handshake of QUIC.
pub(crate) fn datagrams_of(h: &Handle) -> Arc<QuicDatagrams> {
    let found = h.datagram_mut(|s: &mut DatagramSender| s.q.clone());
    found.unwrap_or_else(|_| no_datagrams()) // it has ended already
}

/// Queues a plaintext: an item of the call with this stream, of which so many may wait, or a NOTIFY. Gives back how
/// many older ones never go out for it.
pub(crate) fn queue_datagram(q: &QuicDatagrams, call: Option<(u64, usize)>, bytes: Vec<u8>) -> u64 {
    let mut gone = 0;
    let now = Instant::now();
    let plaintext = Plaintext {
        bytes,
        since: now,
        held: now,
    };
    {
        let out = &mut *q.out.lock().unwrap();
        let w = match call {
            Some((stream, queue)) => {
                let w = out.calls.entry(stream).or_default();
                let held = w.plaintexts.front().map(|x| x.held);
                gone = keep(&mut w.plaintexts, plaintext, queue, &mut out.bytes);
                if let (1.., Some(held), Some(first)) = (gone, held, w.plaintexts.front_mut()) {
                    first.held = held;
                    if now.duration_since(held) >= HELD {
                        let counts = |x: &Instant| now.duration_since(*x) < STUCK_COUNTS;
                        out.stuck.retain(|_, x| x.back().is_some_and(counts));
                        note_stuck(out.stuck.entry(stream).or_default(), now);
                    }
                }
                w
            }
            None => {
                let w = &mut out.notes;
                if w.plaintexts.len() >= MAX_FAST_NOTES {
                    w.plaintexts.pop_front();
                    gone = 1;
                }
                w.plaintexts.push_back(plaintext);
                w
            }
        };
        if w.turns >= w.plaintexts.len() {
            return gone; // this one gets the turn of an older one
        }
        w.turns += 1;
        out.turns.push_back(call.map(|(stream, _)| stream));
    }
    q.waker.wake_by_ref();
    gone
}

/// What waits of the call with this stream, and how much went out.
pub(crate) fn datagram_line(q: &QuicDatagrams, stream: u64, now: Instant) -> StreamLine {
    let out = q.out.lock().unwrap();
    let mut l = StreamLine {
        rate: out.lately.get(&stream).map_or(0.0, |x| rate_of(x, now)),
        ..StreamLine::default()
    };
    if let Some(w) = out.calls.get(&stream) {
        l.waiting = w.plaintexts.len();
        l.waiting_bytes = w.plaintexts.iter().map(|x| x.bytes.len()).sum();
        let since = |x: &Plaintext| now.duration_since(x.since);
        l.waits = w.plaintexts.front().map(since).unwrap_or_default();
    }
    l
}

/// Are items of the call with this stream dropped again and again in whose place something had waited for long?
pub(crate) fn is_stuck(q: &QuicDatagrams, stream: u64, now: Instant) -> bool {
    let out = q.out.lock().unwrap();
    out.stuck.get(&stream).is_some_and(|x| stays_stuck(x, now))
}

/// The size of the plaintext whose turn it is; turns for which nothing waits any more end here.
fn next_size(out: &mut Out) -> Option<usize> {
    while let Some(turn) = out.turns.front() {
        let w = match turn {
            Some(stream) => out.calls.get(stream),
            None => Some(&out.notes),
        };
        if let Some(plaintext) = w.and_then(|w| w.plaintexts.front()) {
            return Some(plaintext.bytes.len());
        }
        take_next(out);
    }
    None
}

/// Takes the plaintext whose turn it is.
pub(crate) fn take_next(out: &mut Out) -> Option<Vec<u8>> {
    let Some(stream) = out.turns.pop_front()? else {
        out.notes.turns -= 1;
        return out.notes.plaintexts.pop_front().map(|x| x.bytes);
    };
    let w = out.calls.get_mut(&stream)?;
    w.turns -= 1;
    let plaintext = take(&mut w.plaintexts, &mut out.bytes).map(|x| x.bytes);
    if w.turns == 0 {
        out.calls.remove(&stream);
    }
    if let Some(b) = &plaintext {
        let now = Instant::now();
        out.lately.retain(|_, x| {
            x.back()
                .is_some_and(|x| now.duration_since(x.0) < RATE_OVER)
        });
        went_through(out.lately.entry(stream).or_default(), now, b.len());
    }
    plaintext
}

/// The next datagram of the other side; it waits for ever once the connection has ended.
pub(crate) async fn recv_datagram(q: &QuicDatagrams) -> Vec<u8> {
    loop {
        if let Some(b) = q.came.lock().unwrap().pop_front() {
            return b;
        }
        q.news.notified().await;
    }
}

/// Gives each connection its datagrams.
pub(crate) struct DatagramEndpoint;

pub(crate) struct DatagramSender {
    q: Arc<QuicDatagrams>,
    /// the last packet had datagrams: if streams wait, too, the next one is for them
    streams_next: bool,
}

impl DatagramSender {
    fn new(q: Arc<QuicDatagrams>) -> Self {
        DatagramSender {
            q,
            streams_next: false,
        }
    }
}

pub(crate) struct DatagramReceiver(Arc<QuicDatagrams>);

impl Endpoint for DatagramEndpoint {
    type Sender = DatagramSender;
    type Receiver = DatagramReceiver;

    fn create_connection(&mut self, i: &ConnectionInfo) -> (DatagramSender, DatagramReceiver) {
        let d = datagrams(i.max_datagram_payload >= MIN_SIZE, i.waker.clone());
        (DatagramSender::new(d.clone()), DatagramReceiver(d))
    }

    fn max_datagram_frame_size(&self, _: &PreConnectionInfo) -> u64 {
        u16::MAX.into() // whatever fits into a packet (RFC 9221 3)
    }
}

impl Sender for DatagramSender {
    fn on_transmit<P: Packet>(&mut self, packet: &mut P) {
        // Every other packet is for the streams. s2n-quic does not say which: `datagrams_prioritized` is false for
        // each packet, so with that no datagram would go out as long as a stream has something to send.
        if packet.has_pending_streams() && std::mem::take(&mut self.streams_next) {
            return;
        }
        let mut out = self.q.out.lock().unwrap();
        while out.sealer.is_some()
            && let Some(size) = next_size(&mut out)
        {
            if packet.remaining_capacity() < size + DATAGRAM_COST {
                return; // the next packet has room, a datagram is never larger than an empty one
            }
            let plaintext = take_next(&mut out).unwrap_or_default();
            if let Some(sealer) = &mut out.sealer
                && let Some(b) = seal_datagram(sealer, &plaintext)
                && packet.write_datagram(&b).is_ok()
            {
                crate::load::count_sent(b.len());
                self.streams_next = true;
            }
        }
    }

    fn has_transmission_interest(&self) -> bool {
        let out = self.q.out.lock().unwrap();
        out.sealer.is_some() && !out.turns.is_empty()
    }

    fn on_connection_error(&mut self, _: Error) {
        let mut out = self.q.out.lock().unwrap();
        let sealer = out.sealer.take();
        *out = Out {
            sealer,
            ..Out::default()
        };
    }
}

impl Receiver for DatagramReceiver {
    fn on_datagram(&mut self, _: &ReceiveContext<'_>, datagram: &[u8]) {
        let mut came = self.0.came.lock().unwrap();
        if came.len() >= MAX_UNREAD {
            came.pop_front();
        }
        came.push_back(datagram.to_vec());
        drop(came);
        self.0.news.notify_one();
    }

    fn on_connection_error(&mut self, _: Error) {}
}

#[cfg(test)]
#[path = "quic_datagram_tests.rs"]
mod tests;
