/**
 * Fast data (SPEC 5.7): items and NOTIFYs of a method with `delivery: "fast"`, of which only the newest
 * value counts. The sender never waits, a new item takes the place of one that still waits. Over QUIC they
 * go in datagrams; this library has no QUIC, so here they go over the connection like all others. Same
 * behaviour as go/fast.go and rust/src/fast.rs.
 */
import { isUint, type Value } from "./cbor.ts";
import { maySendItem } from "./callstate.ts";
import { alligatorError } from "./errors.ts";
import { METHOD } from "./manifest.ts";
import { roomToSend, SEND_HIGH, sendEncoded, sendFrame } from "./outbox.ts";
import type { RpcConn } from "./rpc.ts";
import { DELIVERY_FAST } from "./schema.ts";
import { type CallEntry, stepEntry } from "./rpc-calls.ts";
import { changed } from "./rpc-outbound.ts";

/** The largest frame of a fast item or NOTIFY; it is never split. */
export const MAX_FAST_FRAME = 1024;
/** How many methods `$fast` names. */
export const MAX_FAST_METHODS = 1024;

/** An own item that waits for a credit or for room. */
export type Newest = { item?: { value: Value; frame: Uint8Array } };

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
	sendFrame(c, { type: "notify", method: METHOD.fast, args: c.service.fastInput });
}

/** `$fast` of the other side; a second one is ignored. */
export function onFast(c: { peerFast?: Set<number> }, args: Value[]): void {
	c.peerFast ??= new Set(args.slice(0, MAX_FAST_METHODS).filter(isUint));
}

/** Do the own items of this call go fast? */
export const sendsFast = (c: RpcConn, e: CallEntry): boolean => (e.callee ? !!e.fast : !!c.peerFast?.has(e.method));

function checkSize(b: Uint8Array): void {
	if (b.length > MAX_FAST_FRAME) throw alligatorError("value", `fast data larger than ${MAX_FAST_FRAME} bytes`);
}

/** Sends an item of a fast stream whose direction is open; it never waits. `frame` is the frame. */
export function sendFast(c: RpcConn, e: CallEntry, value: Value, frame: Uint8Array): void {
	checkSize(frame);
	if (e.newest) {
		e.newest.item = { value, frame };
		return;
	}
	e.newest = { item: { value, frame } };
	if (!flushFast(c, e)) void waitFast(c, e);
}

/** Sends the newest item if it may go now; false: it still waits. */
function flushFast(c: RpcConn, e: CallEntry): boolean {
	const item = e.newest?.item;
	if (item && !c.closed && maySendItem(e.st)) {
		if (e.st.out === 0 || c.outbox.waiting > SEND_HIGH) return false;
		stepEntry(c, e, { type: "send_item", value: item.value }, undefined, item.frame);
	}
	e.newest = undefined;
	return true;
}

async function waitFast(c: RpcConn, e: CallEntry): Promise<void> {
	do {
		if (e.st.out === 0) await changed(e, undefined); // a credit, or the end
		else await roomToSend(c);
	} while (!flushFast(c, e));
}

/** Sends a fast NOTIFY; it never waits. `frame` is the frame. */
export function notifyFast(c: RpcConn, frame: Uint8Array): void {
	checkSize(frame);
	if (c.outbox.waiting <= SEND_HIGH) sendEncoded(c, frame);
}
