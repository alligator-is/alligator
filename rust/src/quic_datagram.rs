//! Datagrams over QUIC (RFC 9221) for s2n-quic: what waits for the way out and what has come (SPEC 5.7).
//! s2n-quic asks for them when it fills a packet, so what goes out is always the newest.
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::task::Waker;

use s2n_quic::connection::{Error, Handle};
use s2n_quic::provider::datagram::{
    ConnectionInfo, Endpoint, Packet, PreConnectionInfo, ReceiveContext, Receiver, Sender,
};
use tokio::sync::Notify;

use crate::datagram::{DATAGRAM_COST, DatagramSealer, seal_datagram};
use crate::fast_queue::{keep, take};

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
}

/// The plaintexts of one call, or the NOTIFYs. A new one takes the last turn of those before it, if the oldest
/// has to go.
#[derive(Default)]
struct Waiting {
    plaintexts: VecDeque<Vec<u8>>,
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
    let found = h.datagram_mut(|s: &mut DatagramSender| s.0.clone());
    found.unwrap_or_else(|_| no_datagrams()) // it has ended already
}

/// Queues a plaintext: an item of the call with this stream, of which so many may wait, or a NOTIFY.
pub(crate) fn queue_datagram(q: &QuicDatagrams, call: Option<(u64, usize)>, plaintext: Vec<u8>) {
    {
        let out = &mut *q.out.lock().unwrap();
        let w = match call {
            Some((stream, queue)) => {
                let w = out.calls.entry(stream).or_default();
                keep(&mut w.plaintexts, plaintext, queue, &mut out.bytes);
                w
            }
            None => {
                let w = &mut out.notes;
                if w.plaintexts.len() >= MAX_FAST_NOTES {
                    w.plaintexts.pop_front();
                }
                w.plaintexts.push_back(plaintext);
                w
            }
        };
        if w.turns >= w.plaintexts.len() {
            return; // an older one never goes out, and this one gets its turn
        }
        w.turns += 1;
        out.turns.push_back(call.map(|(stream, _)| stream));
    }
    q.waker.wake_by_ref();
}

/// The size of the plaintext whose turn it is; turns for which nothing waits any more end here.
fn next_size(out: &mut Out) -> Option<usize> {
    while let Some(turn) = out.turns.front() {
        let w = match turn {
            Some(stream) => out.calls.get(stream),
            None => Some(&out.notes),
        };
        if let Some(plaintext) = w.and_then(|w| w.plaintexts.front()) {
            return Some(plaintext.len());
        }
        take_next(out);
    }
    None
}

/// Takes the plaintext whose turn it is.
pub(crate) fn take_next(out: &mut Out) -> Option<Vec<u8>> {
    let Some(stream) = out.turns.pop_front()? else {
        out.notes.turns -= 1;
        return out.notes.plaintexts.pop_front();
    };
    let w = out.calls.get_mut(&stream)?;
    w.turns -= 1;
    let plaintext = take(&mut w.plaintexts, &mut out.bytes);
    if w.turns == 0 {
        out.calls.remove(&stream);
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

pub(crate) struct DatagramSender(Arc<QuicDatagrams>);

pub(crate) struct DatagramReceiver(Arc<QuicDatagrams>);

impl Endpoint for DatagramEndpoint {
    type Sender = DatagramSender;
    type Receiver = DatagramReceiver;

    fn create_connection(&mut self, i: &ConnectionInfo) -> (DatagramSender, DatagramReceiver) {
        let d = datagrams(i.max_datagram_payload >= MIN_SIZE, i.waker.clone());
        (DatagramSender(d.clone()), DatagramReceiver(d))
    }

    fn max_datagram_frame_size(&self, _: &PreConnectionInfo) -> u64 {
        u16::MAX.into() // whatever fits into a packet (RFC 9221 3)
    }
}

impl Sender for DatagramSender {
    fn on_transmit<P: Packet>(&mut self, packet: &mut P) {
        if packet.has_pending_streams() && !packet.datagrams_prioritized() {
            return; // every other packet is for the streams
        }
        let mut out = self.0.out.lock().unwrap();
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
            }
        }
    }

    fn has_transmission_interest(&self) -> bool {
        let out = self.0.out.lock().unwrap();
        out.sealer.is_some() && !out.turns.is_empty()
    }

    fn on_connection_error(&mut self, _: Error) {
        let mut out = self.0.out.lock().unwrap();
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
