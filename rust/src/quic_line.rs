//! Is the way of datagrams slow (`stream_line`, SPEC 5.7)? No CREDIT confirms them, but QUIC measures the way itself.
//! Where it takes less than is sent, everything takes longer than at best, and then some are dropped here or get lost
//! on the way. Only both together count: the way may have become longer, and some get lost over radio on a free one,
//! too. And only if most of what goes out is fast data: a large upload fills up every way, and less fast data would
//! change nothing. Same behaviour as go/quic_line.go.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use s2n_quic::provider::event::events::{
    DatagramSent, Frame, FrameSent, PacketLost, RecoveryMetrics,
};
use s2n_quic::provider::event::{ConnectionInfo, ConnectionMeta, Subscriber};

use crate::fast_pace::RATE_OVER;
use crate::quic::QuicStreams;

/// If one waits here longer than that, the way takes no more, whatever QUIC has measured.
const WAITS: Duration = Duration::from_millis(30);
/// So much longer than at best the packets take on average.
const LATE: Duration = Duration::from_millis(50);
/// For so long something has waited in the place of an item that is dropped. On a free way the next one goes at once,
/// and a few at once with a short `queue` are dropped on purpose.
pub(crate) const HELD: Duration = Duration::from_millis(5);
/// That has happened before, so long ago or longer, but within `STUCK_COUNTS`. Where QUIC stops for a moment every few
/// seconds to measure the way, it happens only once.
const STUCK_AGAIN: Duration = Duration::from_secs(1);
pub(crate) const STUCK_COUNTS: Duration = Duration::from_secs(3);
/// So often it is noted.
const STUCK_EVERY: Duration = Duration::from_millis(100);
/// One byte in so many gets lost, and at least so many packets, in the last moments.
const LOST_SHARE: u64 = 20;
const LOST_LEAST: u64 = 3;
const LOST_OVER: Duration = Duration::from_secs(1);
/// So often what was counted is noted.
const LINE_EVERY: Duration = Duration::from_millis(50);

/// The bytes that went out, those of them in datagrams, and what got lost.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Counted {
    sent: u64,
    fast: u64,
    lost: u64,
    lost_packets: u64,
}

/// What QUIC knows about the way of one connection.
#[derive(Default)]
pub(crate) struct Line {
    now: Counted,
    /// and in the last moments; the first is older, if there is one
    before: VecDeque<(Instant, Counted)>,
    /// when the last datagram went out
    fast_at: Option<Instant>,
    late: Duration,
}

/// Counts for each connection.
pub(crate) struct LineEvents;

impl Subscriber for LineEvents {
    type ConnectionContext = Line;

    fn create_connection_context(&mut self, _: &ConnectionMeta, _: &ConnectionInfo) -> Line {
        Line::default()
    }

    fn on_datagram_sent(&mut self, l: &mut Line, _: &ConnectionMeta, e: &DatagramSent) {
        l.now.sent += u64::from(e.len);
        note_line(&mut l.before, Instant::now(), l.now);
    }

    fn on_frame_sent(&mut self, l: &mut Line, _: &ConnectionMeta, e: &FrameSent) {
        if let Frame::Datagram { len, .. } = e.frame {
            l.now.fast += u64::from(len);
            l.fast_at = Some(Instant::now());
        }
    }

    fn on_packet_lost(&mut self, l: &mut Line, _: &ConnectionMeta, e: &PacketLost) {
        if !e.is_mtu_probe {
            l.now.lost += u64::from(e.bytes_lost);
            l.now.lost_packets += 1;
        }
    }

    fn on_recovery_metrics(&mut self, l: &mut Line, _: &ConnectionMeta, e: &RecoveryMetrics) {
        if e.path.is_active {
            l.late = e.smoothed_rtt.saturating_sub(e.min_rtt);
        }
    }
}

/// Adds to what was counted in the last moments and forgets what is older, but for the newest of it.
fn note_line(l: &mut VecDeque<(Instant, Counted)>, now: Instant, x: Counted) {
    if l.back()
        .is_some_and(|b| now.duration_since(b.0) < LINE_EVERY)
    {
        return;
    }
    while l
        .get(1)
        .is_some_and(|b| now.duration_since(b.0) >= LOST_OVER)
    {
        l.pop_front();
    }
    l.push_back((now, x));
}

/// What was counted in the last moments; `None`: nothing is known yet.
fn last_moments(l: &VecDeque<(Instant, Counted)>, now: Instant, x: Counted) -> Option<Counted> {
    let older = l
        .iter()
        .rfind(|b| now.duration_since(b.0) >= LOST_OVER)
        .or(l.front())?;
    Some(Counted {
        sent: x.sent - older.1.sent,
        fast: x.fast - older.1.fast,
        lost: x.lost - older.1.lost,
        lost_packets: x.lost_packets - older.1.lost_packets,
    })
}

/// Is at least half of it fast data?
fn mostly_fast(x: Counted) -> bool {
    2 * x.fast >= x.sent
}

fn loses_many(x: Counted) -> bool {
    x.lost_packets >= LOST_LEAST && x.lost > x.sent / LOST_SHARE
}

/// An item was dropped in whose place something had waited for long.
pub(crate) fn note_stuck(l: &mut VecDeque<Instant>, now: Instant) {
    if l.back()
        .is_some_and(|at| now.duration_since(*at) < STUCK_EVERY)
    {
        return;
    }
    while l
        .front()
        .is_some_and(|at| now.duration_since(*at) >= STUCK_COUNTS)
    {
        l.pop_front();
    }
    l.push_back(now);
}

/// Does that happen again and again?
pub(crate) fn stays_stuck(l: &VecDeque<Instant>, now: Instant) -> bool {
    let ago = |at: &Instant| now.duration_since(*at);
    l.back().is_some_and(|at| ago(at) < RATE_OVER)
        && l.iter()
            .any(|at| (STUCK_AGAIN..STUCK_COUNTS).contains(&ago(at)))
}

/// What `stream_line` says of a call whose items go in datagrams, if the oldest has waited here for so long.
pub(crate) fn slow_datagrams(s: &QuicStreams, now: Instant, waits: Duration, stuck: bool) -> bool {
    let slow = |l: &Line| full_way(l, now, stuck);
    waits > WAITS || s.handle.query_event_context(slow).unwrap_or(false)
}

fn full_way(l: &Line, now: Instant, stuck: bool) -> bool {
    // What gets lost of the last ones is noticed only after them and would count until the next one goes, so a program
    // that sends nothing as long as the way is slow would never send again.
    let still_sends = l
        .fast_at
        .is_some_and(|at| now.duration_since(at) < RATE_OVER);
    let counts = |x| mostly_fast(x) && (stuck || still_sends && loses_many(x));
    l.late > LATE && last_moments(&l.before, now, l.now).is_some_and(counts)
}

#[cfg(test)]
#[path = "quic_line_tests.rs"]
mod tests;
