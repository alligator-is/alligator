//! A clock for waiting times (PLANUNG CI13): milliseconds like the system clock, but monotonic.
//! When the system clock is set back, a waiting time computed with the system clock would last
//! that much longer, and a timer that fires on time would find it not yet over. Records (their
//! `seq` and `ttl`, the address book) keep the system clock.
//!
//! Same in TS (`clock.ts`, `monotonicNow`); Go takes the monotonic reading of `time.Now`.

use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// The system time in ms at the first use, then counted on by an `Instant`: close to the
/// system clock near the start, never going back.
pub fn monotonic_now() -> u64 {
    static START: OnceLock<(Instant, u64)> = OnceLock::new();
    let (at, wall) = START.get_or_init(|| {
        let wall = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64);
        (Instant::now(), wall)
    });
    wall + at.elapsed().as_millis() as u64
}
