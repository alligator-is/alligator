/**
 * Waiting time of the automatic hole punching per peer (PLANUNG VM7, VM-F6, step 4f.6): after
 * a failed hole punching (3 attempts) 30 min, doubled after each further failure up to 24 h.
 * Back to 30 min after a network change (then a new attempt at once) and once it has worked
 * with this peer. In the first 6 min after a network change a failure waits only 3 min (NW3): the router may
 * still hold the own port for the old address, up to 5 min after its last packet (CI32). No detection of the NAT type: behind a symmetric NAT a
 * node tries it about once a day per peer after the first day.
 *
 * Same in Go (`punch_wait.go`) and Rust (`punch_wait.rs`).
 */

export const PUNCH_WAIT_MIN_MS = 30 * 60_000;
export const PUNCH_WAIT_MAX_MS = 24 * 3_600_000;
/** The waiting time after a failure within `PUNCH_CHANGED_FOR_MS` after a network change (NW3). */
export const PUNCH_WAIT_CHANGED_MS = 3 * 60_000;
export const PUNCH_CHANGED_FOR_MS = 6 * 60_000;

/** Failed hole punchings in a row and until when the next one waits. */
export type PunchWait = { failures: number; until: number };

/** Waiting time after the `failures`-th failure in a row: 30 min, 1 h, 2 h … 24 h. */
export function punchWaitDelay(failures: number): number {
	return Math.min(PUNCH_WAIT_MIN_MS * 2 ** Math.min(Math.max(failures, 1) - 1, 30), PUNCH_WAIT_MAX_MS);
}

/** May the node punch to the peer now? */
export function punchAllowed(waits: Map<string, PunchWait>, key: string, now: number): boolean {
	const w = waits.get(key);
	return !w || now >= w.until;
}

/** How long until the node may punch to the peer again; 0 when it may now. */
export function punchRetryIn(waits: Map<string, PunchWait>, key: string, now: number): number {
	const w = waits.get(key);
	return w && now < w.until ? w.until - now : 0;
}

/**
 * After a failed hole punching: the next waiting time; returns it in ms. `changed` is when the network
 * changed last: a failure within 6 min after it waits 3 min and does not count, a later one waits 30 min.
 */
export function punchFailed(waits: Map<string, PunchWait>, key: string, now: number, changed = Number.NEGATIVE_INFINITY): number {
	if (!waits.get(key)?.failures && now - changed < PUNCH_CHANGED_FOR_MS) {
		waits.set(key, { failures: 0, until: now + PUNCH_WAIT_CHANGED_MS });
		return PUNCH_WAIT_CHANGED_MS;
	}
	const failures = (waits.get(key)?.failures ?? 0) + 1;
	const delay = punchWaitDelay(failures);
	waits.set(key, { failures, until: now + delay });
	return delay;
}

/** Hole punching worked with the peer: the next failure waits 30 min again. */
export function punchSucceeded(waits: Map<string, PunchWait>, key: string): void {
	waits.delete(key);
}

/** A network change (VM14): all waiting times end, the failures count from the start again. */
export function punchNetChanged(waits: Map<string, PunchWait>): void {
	waits.clear();
}
