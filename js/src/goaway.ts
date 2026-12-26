/**
 * Byte budget, draining and `$goaway` (SPEC 5.2, 6.5, PLANUNG VM11–VM13): buffered bytes and
 * open calls of a connection, and its clean end.
 */
import { CODE } from "./callstate.ts";
import type { Frame } from "./frames.ts";
import { isInt, type Value } from "./cbor.ts";
import { METHOD } from "./manifest.ts";
import { mayInitiate } from "./secure.ts";
import { utf8Length } from "./bytes.ts";
import { type RpcConn, closeRpcGracefully } from "./rpc.ts";
import { MAX_WAITING, sendFrame } from "./outbox.ts";
import type { CallEntry } from "./rpc-calls.ts";
import { callActive } from "./callstate.ts";

/** Wait time before a draining connection without open calls closes (SPEC 5.2). */
export const DEFAULT_DRAIN_GRACE_MS = 2_000;

/** This many canceled calls without an answer take no slot; every further one keeps its own (SPEC 6.5). */
export const MAX_ABORTING = 1024;

/**
 * Own calls that take a slot under maxOutbound: not the `$ping`, and not those this side has canceled. The
 * callee answers them in the order it reads, so before the next CALL (6.2); one that never does must not
 * take all slots.
 */
export function slotsUsed(c: RpcConn): number {
	let aborting = 0;
	for (const e of c.out.values()) if (!callActive(e.st)) aborting++;
	const ping = c.pingId === undefined ? undefined : c.out.get(c.pingId);
	return c.out.size - Math.min(aborting, MAX_ABORTING) - (ping && callActive(ping.st) ? 1 : 0);
}

/**
 * Roughly what a value takes in memory, for the byte budget (SPEC 6.5). Not as encoded: an empty map is
 * one byte on the wire and about 200 here.
 */
export function valueSize(v: Value): number {
	if (v instanceof Uint8Array) return v.length + 208;
	if (typeof v === "string") return utf8Length(v) + 32;
	if (Array.isArray(v)) return v.reduce<number>((n, x) => n + valueSize(x), v.length ? 192 : 48);
	if (v instanceof Map) {
		let n = 192;
		for (const [k, x] of v) n += valueSize(k as Value) + valueSize(x);
		return n;
	}
	if (v !== null && typeof v === "object") return Object.entries(v).reduce<number>((n, [k, x]) => n + utf8Length(k) + 32 + valueSize(x), 192);
	return 16;
}

/** Does the read loop wait: for the application to take items, or for the peer to take what waits (SPEC 6.5)? */
export function readingRests(c: RpcConn): boolean {
	return !c.closed && (c.buffered > c.maxBuffered || c.outbox.waiting > MAX_WAITING);
}

/** Lets the read loop go on if it may. */
export function wakeReader(c: RpcConn): void {
	const w = c.readWaiter;
	if (!w || readingRests(c)) return;
	c.readWaiter = undefined;
	c.lastPause = Date.now();
	c.lastRecv = c.lastPause;
	w();
}

/** Releases bytes of a call in the budget and wakes the read loop. */
export function releaseBytes(c: RpcConn, e: { held: number }, n: number): void {
	const d = Math.min(n, e.held);
	if (d <= 0) return;
	e.held -= d;
	c.buffered -= d;
	wakeReader(c);
}

/** Answers every call that waits for the admission (8.10) with an error; none of them ran. */
export function refuseWaiting(c: RpcConn, code: number): void {
	const waiting = c.pending;
	c.pending = [];
	for (const w of waiting) {
		releaseBytes(c, w, w.held);
		sendFrame(c, { type: "error", id: w.id, code });
	}
}

/**
 * The other side has said `$goaway` and nothing runs anymore that could admit it (8.10): its waiting
 * calls get 421 now. Otherwise they would keep the connection open until the admission deadline.
 */
export function refuseHopeless(c: RpcConn): void {
	if (c.goawayRecv !== undefined && !c.admitted && c.admitting === 0) refuseWaiting(c, CODE.goingAway);
}

/** Bytes of ITEMs not yet taken on the connection (SPEC 6.5). */
export function bufferedBytes(c: RpcConn): number {
	return c.buffered;
}

/**
 * Open incoming calls of the application, for `open` in `node.load.*` (12.5, PLANUNG BA7):
 * without protocol methods, `admin.…` and `node.…`, without own calls and NOTIFY handlers.
 */
export function loadCalls(c: RpcConn): number {
	let n = 0;
	for (const e of c.in.values()) if (e.load) n++;
	return n;
}

/**
 * What the ending node waits for (6.6): the open incoming calls of the application and the running
 * NOTIFY handlers.
 */
export function appCalls(c: RpcConn): number {
	return loadCalls(c) + c.notes.size;
}

/** Open calls in both directions, NOTIFY handlers and calls that wait for the admission (8.10) included. */
export function openCalls(c: RpcConn): number {
	return c.in.size + c.out.size + c.notes.size + c.pending.length;
}

/**
 * Drains a connection (SPEC 5.2): it stays open until no calls are open anymore
 * and nothing came or went for `graceMs`; then it closes. The wait time catches
 * calls the other side still sends over this connection before it has switched
 * over itself.
 */
export function drainRpc(c: RpcConn, graceMs = DEFAULT_DRAIN_GRACE_MS, reason: number = GOAWAY.duplicate): void {
	if (c.closed || c.draining) return;
	void goawayRpc(c, reason, { graceMs });
}

/** Reasons of `$goaway` (PLANUNG VM11); unknown ones count like `end`. */
export const GOAWAY = { end: 0, idle: 1, duplicate: 2, limit: 3, direct: 4 } as const;

/**
 * Sends `$goaway` once (NOTIFY to ID 2^20): from now on CALLs of the other side get `421`, also
 * those that wait for the admission.
 */
export function sendGoaway(c: RpcConn, reason: number): void {
	if (c.closed || c.ended || c.goawaySent !== undefined) return;
	const first = c.goawayRecv === undefined;
	c.goawaySent = reason;
	if (first) {
		c.setAway();
		c.onGoingAway?.();
	}
	refuseWaiting(c, CODE.goingAway);
	const f: Frame = { type: "notify", method: METHOD.goaway, args: [reason] };
	// the responder sends nothing of its own before the initiator is live (B7)
	if (mayInitiate(c.sc)) sendFrame(c, f);
	else void c.live.then(() => sendFrame(c, f));
}

/**
 * Ends a connection cleanly (PLANUNG VM11, VM12): `$goaway`, no new own calls, running ones
 * finish; once nothing is open and the other side has sent its `$goaway` too, or nothing
 * came or went for `graceMs` (a peer without `$goaway`), the graceful close (6.6). With
 * `maxWaitMs` it closes after that time at the latest. Resolves when the connection is closed.
 */
export function goawayRpc(c: RpcConn, reason: number, opts: { graceMs?: number; maxWaitMs?: number } = {}): Promise<void> {
	sendGoaway(c, reason);
	startClosing(c, opts.graceMs ?? DEFAULT_DRAIN_GRACE_MS, opts.maxWaitMs);
	return c.done;
}

/** Watches a connection that goes away and closes it as soon as nothing is open (VM11). */
function startClosing(c: RpcConn, graceMs: number, maxWaitMs?: number): void {
	if (c.closed) return;
	c.draining = true;
	if (c.drainTimer) {
		if (maxWaitMs === undefined) {
			// already watched: after $goaway on both sides with nothing open, at once
			if (openCalls(c) === 0 && c.goawaySent !== undefined && c.goawayRecv !== undefined) void closeRpcGracefully(c);
			return;
		}
		clearInterval(c.drainTimer); // a deadline replaces the watch without one
	}
	const start = Date.now();
	c.last = start;
	const check = (): boolean => {
		const quiet = openCalls(c) === 0 && (c.goawayRecv !== undefined || Date.now() - c.last >= graceMs);
		if (!quiet && !(maxWaitMs !== undefined && Date.now() - start >= maxWaitMs)) return false;
		clearInterval(c.drainTimer);
		void closeRpcGracefully(c);
		return true;
	};
	c.drainTimer = setInterval(() => {
		if (c.closed) return clearInterval(c.drainTimer);
		check();
	}, Math.max(5, Math.min(graceMs, maxWaitMs ?? graceMs) / 4));
	c.drainTimer.unref?.();
	check(); // both sides said $goaway and nothing is open: at once
}

/** The other side goes away (VM11): no new own calls here; close once nothing is open. */
export function onGoaway(c: RpcConn, args: Value[]): void {
	if (c.goawayRecv !== undefined) return;
	const r = args[0];
	const first = c.goawaySent === undefined;
	c.goawayRecv = isInt(r) && r >= 0 ? Number(r) : GOAWAY.end;
	if (first) {
		c.setAway();
		c.onGoingAway?.();
	}
	for (const w of c.waiters.splice(0)) w(); // calls waiting for a slot fail with 421
	refuseHopeless(c);
	startClosing(c, DEFAULT_DRAIN_GRACE_MS);
}

/** Has one side said `$goaway`? Then no new own calls (VM11). */
export function goingAway(c: RpcConn): boolean {
	return c.goawaySent !== undefined || c.goawayRecv !== undefined;
}
