/**
 * Guests at a relay (SPEC 12.3, PLANUNG 68.9, RF1–RF8): with `"relay": {"serve": true,
 * "guests": true}` also peers without a right may call `node.relay.connect` for a short time,
 * so that who has nothing but an invitation reaches the inviting node. The relay says so in
 * its HELLO; then the caller uses the fixed IDs and needs no manifest, which a node in closed
 * mode shows only to admitted peers (8.10).
 *
 * Here: the bit and what a caller does with it, the reason why a relay did not connect, and
 * the limits the relay counts for guests. Nothing from Node, the browser uses it too.
 */
import type { Value } from "./cbor.ts";
import type { BackoffError } from "./dial-limits.ts";
import { alligatorError, isAlligatorError, RELAY_ERROR, type AlligatorError } from "./errors.ts";
import { FEATURE_GUESTS } from "./hello.ts";
import type { PeerId } from "./identity.ts";
import { KIND } from "./manifest.ts";
import { CODE, invoke, invokeName, isCallError, openStream, openStreamName, streamCancel, streamEnded, streamResult, type RpcConn, type Stream } from "./rpc.ts";

/** Default IDs (SPEC 7.1; 61 and 62 are for `node.nat.punch` and `node.nat.sync`). */
export const RELAY_IDS = { reserve: 63, connect: 64, accept: 65 } as const;
/** ID of `node.nat.observed` (12.2); fixed at a relay with guests, like that of `node.relay.connect`. */
export const OBSERVED_ID = 59;

/** Does the other side say that it is a relay with guests ({@link FEATURE_GUESTS})? */
export function takesGuests(c: RpcConn): boolean {
	return ((c.sc.remoteHello?.features ?? 0n) & FEATURE_GUESTS) !== 0n;
}

/** Opens `node.relay.connect`; at a relay with guests by its fixed ID (RF2). */
export function openRelayed(relay: RpcConn, target: PeerId): Promise<Stream> {
	return takesGuests(relay) ? openStream(relay, RELAY_IDS.connect, KIND.duplex, [target]) : openStreamName(relay, "node.relay.connect", [target]);
}

/** Asks `node.nat.observed`; at a relay with guests by its fixed ID, so also as a guest (RF2). */
export function askObserved(c: RpcConn, signal?: AbortSignal): Promise<Value> {
	return takesGuests(c) ? invoke(c, OBSERVED_ID, [], signal) : invokeName(c, "node.nat.observed", [], signal);
}

/** Why a relay did not connect (RF6), text of an error with {@link RELAY_ERROR}; the same in TS, Go and Rust. */
export const RELAY_REFUSED = {
	/** no right there, and it lets no guests through */
	guests: "relay lets no guests through",
	/** one of its limits is reached (`429`) */
	busy: "relay busy",
	/** the peer holds no reservation there, or did not take the wish */
	absent: "peer not at the relay",
} as const;

/**
 * The reason of a relay in the error of a failed setup (RF6), `undefined` if none was in the way.
 * During the waiting time after it (12.1) `backoff` repeats the reason of the last attempt (RF17).
 */
export function relayReason(e: unknown): string | undefined {
	if (isAlligatorError(e, RELAY_ERROR)) return e.message;
	return isAlligatorError(e, "backoff") ? (e as BackoffError).reason : undefined;
}

/** How an own `node.relay.connect` went so far: the call once it is open, or why it did not open. */
export type Relaying = { opened?: Promise<Stream>; stream?: Stream; error?: unknown };

/** Notes in `r` what becomes of `opened`. */
export function watchRelaying(r: Relaying, opened: Promise<Stream>): Promise<Stream> {
	r.opened = opened;
	opened.then(
		(s) => (r.stream = s),
		(e: unknown) => (r.error = e),
	);
	return opened;
}

/**
 * The reason a relay gave for not connecting (RF6), `undefined` if it is not to blame. In
 * closed mode a relay without guests says nothing: it holds the calls back and closes after
 * the admission deadline (8.10).
 */
export function relayRefusal(relay: RpcConn, r: Relaying): AlligatorError | undefined {
	const because = (text: string) => alligatorError(RELAY_ERROR, text);
	const e = r.error ?? r.stream?.entry.final?.error;
	if (isCallError(e, CODE.tooMany)) return because(RELAY_REFUSED.busy);
	if (isCallError(e, CODE.forbidden)) return because(RELAY_REFUSED.guests);
	if (isCallError(e, CODE.unreachable)) return e.callMessage === "no reservation" || e.callMessage === "not accepted" ? because(RELAY_REFUSED.absent) : undefined;
	const silent = e === undefined ? !r.stream : isCallError(e, CODE.connectionLost);
	return silent && !takesGuests(relay) ? because(RELAY_REFUSED.guests) : undefined;
}

/**
 * How long a caller whose handshake failed waits for the end of its `node.relay.connect`, which
 * says why (RF6). The relay gives the target as long as a handshake may take, so `not accepted`
 * comes just after the own deadline. Not once something came from the target: then the relay did
 * connect, and its socket has cancelled the call.
 */
export const RELAY_REASON_MS = 500;

/**
 * {@link relayRefusal} after a failed setup, waiting at most {@link RELAY_REASON_MS} for the end of
 * the call; `signal` ends the wait. Then the call is cancelled if it still runs.
 */
export async function lateRefusal(relay: RpcConn, r: Relaying, signal?: AbortSignal): Promise<AlligatorError | undefined> {
	if (r.stream && !streamEnded(r.stream)) {
		const expired = new AbortController();
		const timer = setTimeout(() => expired.abort(), RELAY_REASON_MS);
		await streamResult(r.stream, signal ? AbortSignal.any([signal, expired.signal]) : expired.signal).catch(() => {});
		clearTimeout(timer);
	}
	const why = relayRefusal(relay, r);
	r.opened?.then(streamCancel, () => {}); // also one that opens only now
	return why;
}

/** Limits for the guests of a relay (SPEC 9.2, RF3, RF4). Fixed; tests set lower ones. */
export type GuestLimits = {
	/** bytes of a connection, both directions together */
	bytes: number;
	/** how long a connection lasts from the moment the target took it, in ms */
	ms: number;
	/** attempts per minute and source (IPv4 address, IPv6 /64) */
	perMinute: number;
	/** connections at the same time per source, per target and at the relay */
	perSource: number;
	perTarget: number;
	total: number;
	/** connections at the same time of one source to one target; without it only `perSource` counts */
	perPair?: number;
};

/** The {@link GuestLimits} of a relay. */
export const GUEST_LIMITS: GuestLimits = { bytes: 256 * 1024, ms: 180_000, perMinute: 10, perSource: 4, perTarget: 8, total: 32 };

/**
 * What one peer with the right may do at a relay (SPEC 9.2, PLANUNG RL3): far more than a guest, but not
 * take all places of the relay or of one target. `perTarget` with that of the guests is `RELAY_ACCEPTS`.
 */
export const RELAY_PEER_LIMITS: GuestLimits = { bytes: Infinity, ms: Infinity, perMinute: 120, perSource: 32, perPair: 4, perTarget: 48, total: 256 };

/** What a relay counts for its guests, and in a second one for the peers with the right; nothing of it is stored (13.3). */
export type GuestBook = { limits: GuestLimits; minute: { start: number; n: Map<string, number> }; open: Map<string, number>; total: number; /** wait for a place */ waiting: Set<() => void> };

/** An empty {@link GuestBook}. */
export function createGuestBook(limits: Partial<GuestLimits> = {}): GuestBook {
	return { limits: { ...GUEST_LIMITS, ...limits }, minute: { start: 0, n: new Map() }, open: new Map(), total: 0, waiting: new Set() };
}

/** Counts an attempt of `source`, also one that fails (RF8); false: too many in this minute. */
export function guestAttempt(b: GuestBook, source: string, now: number): boolean {
	if (now - b.minute.start >= 60_000) b.minute = { start: now, n: new Map() };
	const n = b.minute.n.get(source) ?? 0;
	if (n >= b.limits.perMinute) return false;
	b.minute.n.set(source, n + 1);
	return true;
}

/** Removes the attempts of the guests once their minute is over (13.3). Whoever is limited now stays limited. */
export function sweepGuests(b: GuestBook, now = Date.now()): void {
	if (now - b.minute.start >= 60_000) b.minute.n.clear();
}

/** Takes a place for a connection of `source` to `target`; gives how to leave it, `undefined` without a free one. */
export function guestEnter(b: GuestBook, source: string, target: string): (() => void) | undefined {
	const [from, to, pair] = [`from ${source}`, `to ${target}`, `${source} ${target}`];
	const n = (k: string) => b.open.get(k) ?? 0;
	const { total, perSource, perTarget, perPair = perSource } = b.limits;
	if (b.total >= total || n(from) >= perSource || n(to) >= perTarget || n(pair) >= perPair) return undefined;
	const add = (d: 1 | -1) => {
		b.total += d;
		for (const k of [from, to, pair]) {
			if (n(k) + d > 0) b.open.set(k, n(k) + d);
			else b.open.delete(k);
		}
	};
	add(1);
	return () => {
		add(-1);
		for (const wake of [...b.waiting]) wake();
	};
}

/**
 * How long a relay waits for a free place before it refuses (SPEC 9.2, PLANUNG CI40). In profile pq a
 * caller connects twice in a row, first only for the static key (4.1): the end of the first connection and
 * the call for the second one arrive together, and the call may be the faster one.
 */
export const GUEST_PLACE_WAIT_MS = 500;

/** {@link guestEnter}, but waits up to {@link GUEST_PLACE_WAIT_MS} for a place. */
export async function guestEnterSoon(b: GuestBook, source: string, target: string, signal: AbortSignal): Promise<(() => void) | undefined> {
	const end = performance.now() + GUEST_PLACE_WAIT_MS;
	let late = false;
	for (;;) {
		const leave = guestEnter(b, source, target);
		if (leave || late || signal.aborted) return leave;
		await new Promise<void>((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				b.waiting.delete(wake);
				signal.removeEventListener("abort", wake);
				resolve();
			};
			const timer = setTimeout(() => ((late = true), wake()), end - performance.now());
			b.waiting.add(wake);
			signal.addEventListener("abort", wake, { once: true });
		});
	}
}
