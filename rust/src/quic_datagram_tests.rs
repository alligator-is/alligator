//! Datagrams beside the data of streams: both get their share of the packets.

use super::*;
use crate::datagram::datagram_sealer;
use s2n_quic::provider::datagram::WriteError;

/// A packet as s2n-quic hands it out: it says of each one that the streams go first.
struct Fake {
    streams: bool,
    room: usize,
    datagrams: usize,
}

impl Packet for Fake {
    fn remaining_capacity(&self) -> usize {
        self.room
    }

    fn write_datagram(&mut self, data: &[u8]) -> Result<(), WriteError> {
        self.room -= data.len();
        self.datagrams += 1;
        Ok(())
    }

    fn write_datagram_vectored(&mut self, data: &[&[u8]]) -> Result<(), WriteError> {
        self.write_datagram(&data.concat())
    }

    fn has_pending_streams(&self) -> bool {
        self.streams
    }

    fn datagrams_prioritized(&self) -> bool {
        false
    }
}

fn sender(notes: u8) -> DatagramSender {
    let q = no_datagrams();
    q.out.lock().unwrap().sealer = Some(datagram_sealer(&[7; 32]));
    for i in 0..notes {
        queue_datagram(&q, None, vec![i; 500]);
    }
    DatagramSender::new(q)
}

/// How many datagrams went into each of the next packets.
fn packets(s: &mut DatagramSender, streams: bool, n: usize) -> Vec<usize> {
    let packet = |_| {
        let mut p = Fake {
            streams,
            room: 1200,
            datagrams: 0,
        };
        s.on_transmit(&mut p);
        p.datagrams
    };
    (0..n).map(packet).collect()
}

#[test]
fn every_other_packet_while_streams_wait() {
    let mut s = sender(6);
    assert_eq!(packets(&mut s, true, 6), [2, 0, 2, 0, 2, 0]);
}

#[test]
fn every_packet_without_streams() {
    let mut s = sender(6);
    assert_eq!(packets(&mut s, false, 4), [2, 2, 2, 0]);
}

/// A packet without a datagram is one for the streams: the next datagram does not wait.
#[test]
fn the_first_one_goes_at_once() {
    let mut s = sender(0);
    assert_eq!(packets(&mut s, true, 3), [0, 0, 0]);
    queue_datagram(&s.q, None, vec![1; 500]);
    assert_eq!(packets(&mut s, true, 2), [1, 0]);
}

/// Only the time counts for which something has waited in the place of the one that is dropped (PLANUNG FQ32).
#[test]
fn when_a_dropped_one_counts() {
    let q = datagrams(true, Waker::noop().clone());
    queue_datagram(&q, Some((4, 1)), vec![0]);
    let set = |held: Instant| {
        let mut out = q.out.lock().unwrap();
        out.calls.get_mut(&4).unwrap().plaintexts[0].held = held;
    };
    let hour = std::time::Duration::from_secs(3600);
    set(Instant::now() + hour); // however long this test takes
    assert_eq!(queue_datagram(&q, Some((4, 1)), vec![0]), 1);
    assert!(q.out.lock().unwrap().stuck.is_empty());
    let held = Instant::now() - HELD;
    set(held);
    queue_datagram(&q, Some((4, 1)), vec![0]);
    let out = q.out.lock().unwrap();
    assert_eq!(out.stuck[&4].len(), 1);
    let first = &out.calls[&4].plaintexts[0];
    assert!(
        first.held == held && first.since > held,
        "the next one does not take over the time"
    );
}
