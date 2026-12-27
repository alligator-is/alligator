//! Datagrams over QUIC (RFC 9221) for s2n-quic: what waits for the way out and what has come (SPEC 5.7).
//! s2n-quic asks for them when it fills a packet, so what goes out is always the newest.
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::task::Waker;

use s2n_quic::connection::{Error, Handle};
use s2n_quic::provider::datagram::{
    ConnectionInfo, Endpoint, Packet, PreConnectionInfo, ReceiveContext, Receiver, Sender,
};
use tokio::sync::Notify;

use crate::datagram::{DATAGRAM_COST, DatagramSealer, seal_datagram};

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
    pub(crate) waiting: VecDeque<Waiting>,
}

pub(crate) struct Waiting {
    /// number of the stream of the call; `None`: a NOTIFY
    stream: Option<u64>,
    pub(crate) plaintext: Vec<u8>,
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

/// Queues a plaintext. One of the same call that still waits never goes out.
pub(crate) fn queue_datagram(q: &QuicDatagrams, stream: Option<u64>, plaintext: Vec<u8>) {
    {
        let waiting = &mut q.out.lock().unwrap().waiting;
        let same = |w: &&mut Waiting| stream.is_some() && w.stream == stream;
        if let Some(w) = waiting.iter_mut().find(same) {
            w.plaintext = plaintext;
            return;
        }
        let note = |w: &Waiting| w.stream.is_none();
        if stream.is_none() && waiting.iter().filter(|w| note(w)).count() >= MAX_FAST_NOTES {
            let oldest = waiting.iter().position(note);
            oldest.map(|i| waiting.remove(i));
        }
        waiting.push_back(Waiting { stream, plaintext });
    }
    q.waker.wake_by_ref();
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
        let Out { sealer, waiting } = &mut *out;
        let Some(sealer) = sealer else { return };
        while let Some(w) = waiting.front() {
            if packet.remaining_capacity() < w.plaintext.len() + DATAGRAM_COST {
                return; // the next packet has room, a datagram is never larger than an empty one
            }
            if let Some(b) = seal_datagram(sealer, &w.plaintext)
                && packet.write_datagram(&b).is_ok()
            {
                crate::load::count_sent(b.len());
            }
            waiting.pop_front();
        }
    }

    fn has_transmission_interest(&self) -> bool {
        let out = self.0.out.lock().unwrap();
        out.sealer.is_some() && !out.waiting.is_empty()
    }

    fn on_connection_error(&mut self, _: Error) {
        self.0.out.lock().unwrap().waiting.clear();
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
