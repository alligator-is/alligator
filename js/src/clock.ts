/**
 * A clock for waiting times (PLANUNG CI13): milliseconds like `Date.now`, but monotonic. When the
 * system clock is set back, a waiting time computed with `Date.now` would last that much longer,
 * and a timer that fires on time would find it not yet over.
 *
 * Go takes the monotonic part of `time.Now`, Rust `Instant` (`clock.rs`).
 */
export function monotonicNow(): number {
	return performance.timeOrigin + performance.now();
}
