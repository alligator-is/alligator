/**
 * Limits for the node's own dialing (SPEC 9.2, 12.1, PLANUNG VM8, VM17; step 4f.4):
 * waiting time per peer after a failed setup, concurrent attempts (`limits.dials`) and
 * attempts per target IP and minute (`limits.dialsPerIp`).
 *
 * Same in Go (`dial_limits.go`) and Rust (`dial_limits.rs`).
 */
import { alligatorError, type AlligatorError } from "./errors.ts";
import { ipKey } from "./limits.ts";
import { multiaddrText } from "./multiaddr.ts";

/** First waiting time after a failed setup (VM8). */
export const BACKOFF_MIN_MS = 1_000;
/** Longest waiting time, before the random part (VM8). */
export const BACKOFF_MAX_MS = 300_000;
/** Random part of each waiting time: ±20 %, uniformly distributed (12.1). */
export const BACKOFF_JITTER = 0.2;
/** Window of `limits.dialsPerIp`. */
export const DIALS_PER_IP_WINDOW_MS = 60_000;

/** Pause before the second repetition of a call after `421`; the first one goes out at once (12.1). */
export const REPEAT_MIN_MS = 250;
/** Longest pause between two repetitions, before the random part. */
export const REPEAT_MAX_MS = 2_000;

/** `base` ±20 %; `random` in [0, 1). */
export function withJitter(baseMs: number, random: () => number): number {
	return Math.round(baseMs * (1 - BACKOFF_JITTER + 2 * BACKOFF_JITTER * random()));
}

/** Waiting time after the n-th failed setup in a row (n ≥ 1): 1, 2, 4 … 300 s, ±20 %. */
export function backoffDelay(failures: number, random: () => number): number {
	const base = Math.min(BACKOFF_MIN_MS * 2 ** Math.min(Math.max(failures, 1) - 1, 30), BACKOFF_MAX_MS);
	return withJitter(base, random);
}

/** Pause before the n-th repetition of a call after `421` (n ≥ 1): 0, 0.25, 0.5, 1, 2, 2 … s, ±20 % (12.1). */
export function repeatPause(n: number, random: () => number): number {
	return n <= 1 ? 0 : withJitter(Math.min(REPEAT_MIN_MS * 2 ** Math.min(n - 2, 30), REPEAT_MAX_MS), random);
}

/**
 * The error `backoff` with the time left until the next attempt. `reason`: why a relay did not
 * connect at the last one (12.3), if it was in the way.
 */
export type BackoffError = AlligatorError & { retryInMs: number; reason?: string };

/** Creates the error `backoff` for a peer that waits `retryInMs` before the next attempt; `reason` as in {@link BackoffError}. */
export function backoffError(retryInMs: number, reason?: string): BackoffError {
	const why = reason === undefined ? "" : ` (${reason})`;
	const e = alligatorError("backoff", `the last setup failed${why}; next attempt in ${Math.ceil(retryInMs / 1000)} s`);
	return Object.assign(e, { retryInMs, ...(reason === undefined ? {} : { reason }) });
}

/** Concurrent attempts and attempts per target IP of a node (VM17). */
export type DialLimits = {
	dials: number;
	dialsPerIp: number;
	running: number;
	/** waiting attempts in the order of their start */
	waiting: (() => void)[];
	/** start times per IPv4 address, IPv6 /64 or DNS name, within the last minute */
	perIp: Map<string, number[]>;
	now: () => number;
};

/** Creates the counters for `limits.dials` concurrent attempts and `limits.dialsPerIp` attempts per target IP and minute. */
export function createDialLimits(dials: number, dialsPerIp: number, now: () => number = Date.now): DialLimits {
	return { dials, dialsPerIp, running: 0, waiting: [], perIp: new Map(), now };
}

/**
 * Waits for a free place among the concurrent attempts (`limits.dials`, in the order of
 * the calls) and returns the function that frees it again. With `waive` aborted no place is needed (any more).
 */
export function acquireDial(d: DialLimits, signal?: AbortSignal, waive?: AbortSignal): Promise<() => void> {
	const take = (): (() => void) => {
		d.running++;
		let done = false;
		return () => {
			if (done) return;
			done = true;
			d.running--;
			d.waiting.shift()?.();
		};
	};
	if (waive?.aborted) return Promise.resolve(() => {});
	if (d.running < d.dials && d.waiting.length === 0) return Promise.resolve(take());
	return new Promise((resolve, reject) => {
		const leave = () => {
			signal?.removeEventListener("abort", onAbort);
			waive?.removeEventListener("abort", onWaive);
			const i = d.waiting.indexOf(go);
			if (i >= 0) d.waiting.splice(i, 1);
		};
		const go = () => {
			leave();
			resolve(take());
		};
		const onWaive = () => {
			leave();
			resolve(() => {});
		};
		const onAbort = () => {
			leave();
			reject(alligatorError("handshake", "connection setup aborted"));
		};
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
		waive?.addEventListener("abort", onWaive, { once: true });
		d.waiting.push(go);
	});
}

/**
 * The key of `limits.dialsPerIp` for an address: IPv4, IPv6 /64 or DNS name of its first
 * part (also before `/ws`); none for local paths.
 */
export function dialIpKey(addr: Uint8Array): string | undefined {
	try {
		const [, kind, host] = multiaddrText(addr).split("/");
		return kind === "ip4" || kind === "ip6" || kind === "dns" || kind === "dns4" || kind === "dns6" ? ipKey(host!) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Removes the counters per target IP that limit nothing any more, because their last attempt is
 * over a minute old (13.3). Whoever is limited now stays limited.
 */
export function sweepDialLimits(d: DialLimits): void {
	const now = d.now();
	for (const [k, ts] of d.perIp) if (ts.every((t) => now - t >= DIALS_PER_IP_WINDOW_MS)) d.perIp.delete(k);
}

/**
 * Counts an attempt at the target IP of `addr`; false when there were already
 * `limits.dialsPerIp` in the last minute (the address is skipped, VM17).
 */
export function takeDialIp(d: DialLimits, addr: Uint8Array): boolean {
	const k = dialIpKey(addr);
	if (k === undefined) return true;
	const now = d.now();
	const recent = (d.perIp.get(k) ?? []).filter((t) => now - t < DIALS_PER_IP_WINDOW_MS);
	if (recent.length >= d.dialsPerIp) {
		d.perIp.set(k, recent);
		return false;
	}
	recent.push(now);
	d.perIp.set(k, recent);
	if (d.perIp.size > 10_000) sweepDialLimits(d);
	return true;
}
