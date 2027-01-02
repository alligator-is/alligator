/**
 * Fast data (SPEC 5.7): items and NOTIFYs of a method with `delivery: "fast"`, of which only the newest
 * value counts, or with `queue` the newest few. The sender never waits, a new item takes the place of one
 * that still waits. Over QUIC they go in datagrams; this library has no QUIC, so here they go over the
 * connection like all others. Same behaviour as go/fast.go and rust/src/fast.rs. The items that wait: fast-queue.ts.
 */
import { isUint, type Value } from "./cbor.ts";
import { maySendItem, STREAM_WINDOW } from "./callstate.ts";
import { alligatorError } from "./errors.ts";
import { mayPace, PACE_STEP, pacedOut, underWay } from "./fast-pace.ts";
import { dropOwn, fastQueue, isFastEntry, keepOwn, takeOwn } from "./fast-queue.ts";
import { METHOD } from "./manifest.ts";
import { roomToSend, SEND_HIGH, sendEncoded, sendFrame } from "./outbox.ts";
import type { RpcConn } from "./rpc.ts";
import { DELIVERY_FAST } from "./schema.ts";
import { type CallEntry, stepEntry } from "./rpc-calls.ts";
import { changed } from "./rpc-outbound.ts";

/** The largest frame of a fast item or NOTIFY; it is never split. */
export const MAX_FAST_FRAME = 1024;
/** How many entries `$fast` has. */
export const MAX_FAST_METHODS = 1024;

/**
 * Does fast data go in datagrams on this connection? Over QUIC, if the other side takes them, so never here:
 * this library has no QUIC. Without them a program works just the same, only later values may have to
 * wait for earlier ones.
 */
export const hasDatagrams = (_c: RpcConn): boolean => false;

export const isFast = (m: { describe?: { [key: string]: Value } }): boolean => m.describe?.["delivery"] === DELIVERY_FAST;

/** Says once which methods take fast data, as soon as the other side may use one of them. */
export function tellFast(c: RpcConn): void {
	if (c.fastTold) return;
	c.fastTold = true;
	sendFrame(c, { type: "notify", method: METHOD.fast, args: c.service.fastArgs });
}

/** `$fast` of the other side. false: it was not the first one, and is ignored. */
export function onFast(c: { peerFast?: Set<number>; peerQueues?: Map<number, number> }, args: Value[]): boolean {
	if (c.peerFast) return false;
	const said = args.slice(0, MAX_FAST_METHODS);
	c.peerFast = new Set(said.filter(isUint));
	c.peerQueues = new Map(said.filter(isFastEntry).map(([id, queue]) => [id, queue]));
	return true;
}

/**
 * Lets the other side of a fast stream send as many items ahead as may wait, if that is more than the initial
 * window (SPEC 5.7). Otherwise a burst comes in pieces of 16, one for each time there and back. Once per call;
 * not where the items go in datagrams, which need no credit. At the caller only after the CALL. A CREDIT for 8 items
 * would look like one for items that have come, so with a queue of 24 it is two for 4.
 */
export function widen(c: RpcConn, e: CallEntry): void {
	const n = fastQueue(c, e) - STREAM_WINDOW;
	if (n <= 0 || e.widened || hasDatagrams(c)) return;
	e.widened = true;
	for (const part of n === PACE_STEP ? [n / 2, n / 2] : [n]) stepEntry(c, e, { type: "widen", n: part });
}

/** Do the own items of this call go fast? */
export const sendsFast = (c: RpcConn, e: CallEntry): boolean => (e.callee ? !!e.fast : !!c.peerFast?.has(e.method));

function checkSize(b: Uint8Array): void {
	if (b.length > MAX_FAST_FRAME) throw alligatorError("value", `fast data larger than ${MAX_FAST_FRAME} bytes`);
}

/** Sends an item of a fast stream whose direction is open; it never waits. `frame` is the frame. */
export function sendFast(c: RpcConn, e: CallEntry, value: Value, frame: Uint8Array): void {
	checkSize(frame);
	keepOwn(c, e, { value, frame });
	if (e.flushing) return;
	e.flushing = true;
	if (!flushFast(c, e)) void waitFast(c, e);
}

const waitsForCredit = (e: CallEntry, now: number): boolean => e.st.out === 0 || (!!e.pace && !mayPace(e.pace, now));

/** Sends the items that wait as far as they may go now; false: some still wait. */
function flushFast(c: RpcConn, e: CallEntry): boolean {
	while (e.own?.length && !c.closed && maySendItem(e.st)) {
		const now = performance.now();
		if (waitsForCredit(e, now) || c.outbox.waiting > SEND_HIGH) return false;
		const { value, frame } = takeOwn(c, e);
		if (e.pace) pacedOut(e.pace, now, frame.length, underWay(e), e.own!.length > 0);
		stepEntry(c, e, { type: "send_item", value }, undefined, frame);
	}
	dropOwn(c, e);
	e.flushing = false;
	return true;
}

async function waitFast(c: RpcConn, e: CallEntry): Promise<void> {
	do {
		if (waitsForCredit(e, performance.now())) await changed(e, undefined); // a credit, or the end
		else await roomToSend(c);
	} while (!flushFast(c, e));
}

/** Sends a fast NOTIFY; it never waits. `frame` is the frame. */
export function notifyFast(c: RpcConn, frame: Uint8Array): void {
	checkSize(frame);
	if (c.outbox.waiting <= SEND_HIGH) sendEncoded(c, frame);
}
