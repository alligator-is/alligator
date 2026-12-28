//! Waiting time of the automatic hole punching per peer (PLANUNG VM7, VM-F6, step 4f.6): after
//! a failed hole punching (3 attempts) 30 min, doubled after each further failure up to 24 h.
//! Back to 30 min after a network change (then a new attempt at once) and once it has worked
//! with this peer. In the first 6 min after a network change a failure waits only 3 min (NW3): the
//! router may still hold the own port for the old address, up to 5 min after its last packet
//! (CI32). No detection of the NAT type: behind a symmetric NAT a node tries it about once a day
//! per peer after the first day.
//!
//! Same in TS (`punch-wait.ts`) and Go (`punch_wait.go`).

use std::collections::HashMap;
use std::time::Duration;

use crate::identity::PeerId;

/// Waiting time after the first failure.
pub const PUNCH_WAIT_MIN: Duration = Duration::from_secs(30 * 60);
/// The longest waiting time.
pub const PUNCH_WAIT_MAX: Duration = Duration::from_secs(24 * 3600);
/// Waiting time after a failure within `PUNCH_CHANGED_FOR` after a network change (NW3).
pub const PUNCH_WAIT_CHANGED: Duration = Duration::from_secs(3 * 60);
pub const PUNCH_CHANGED_FOR: Duration = Duration::from_secs(6 * 60);

/// Failed hole punchings in a row and until when (ms of the clock) the next one waits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PunchWait {
    pub failures: u32,
    pub until: u64,
}

/// Waiting times per peer.
pub type PunchWaits = HashMap<PeerId, PunchWait>;

/// Waiting time after the `failures`-th failure in a row: 30 min, 1 h, 2 h … 24 h.
pub fn punch_wait_delay(failures: u32) -> Duration {
    let n = failures.clamp(1, 31) - 1;
    PUNCH_WAIT_MIN.saturating_mul(1u32 << n).min(PUNCH_WAIT_MAX)
}

/// May the node punch to the peer now (`now` in ms of the clock)?
pub fn punch_allowed(waits: &PunchWaits, peer: &PeerId, now: u64) -> bool {
    waits.get(peer).is_none_or(|w| now >= w.until)
}

/// How long until the node may punch to the peer again; zero when it may now.
pub fn punch_retry_in(waits: &PunchWaits, peer: &PeerId, now: u64) -> Duration {
    waits
        .get(peer)
        .filter(|w| now < w.until)
        .map_or(Duration::ZERO, |w| Duration::from_millis(w.until - now))
}

/// After a failed hole punching: the next waiting time, which it returns. `changed` is when the
/// network changed last (`None`: never): a failure within 6 min after it waits 3 min and does not
/// count, a later one waits 30 min.
pub fn punch_failed(
    waits: &mut PunchWaits,
    peer: &PeerId,
    now: u64,
    changed: Option<u64>,
) -> Duration {
    let before = waits.get(peer).map_or(0, |w| w.failures);
    let soon =
        changed.is_some_and(|c| now.saturating_sub(c) < PUNCH_CHANGED_FOR.as_millis() as u64);
    let (failures, delay) = match before == 0 && soon {
        true => (0, PUNCH_WAIT_CHANGED),
        false => (before + 1, punch_wait_delay(before + 1)),
    };
    waits.insert(
        peer.clone(),
        PunchWait {
            failures,
            until: now + delay.as_millis() as u64,
        },
    );
    delay
}

/// Hole punching worked with the peer: the next failure waits 30 min again.
pub fn punch_succeeded(waits: &mut PunchWaits, peer: &PeerId) {
    waits.remove(peer);
}

/// A network change (VM14): all waiting times end, the failures count from the start again.
pub fn punch_net_changed(waits: &mut PunchWaits) {
    waits.clear();
}
