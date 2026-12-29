/**
 * Streams with credits (SPEC 6.3–6.5): calls with kind 1 to 3 opened, sent, received and
 * ended, with the checks of items and result against the description (7.2, 9.3).
 */
import { checkSchema, schemaMessage } from "./schema.ts";
import { encodeFrames } from "./frames.ts";
import type { Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { findMethod, KIND } from "./manifest.ts";
import { roomToSend, SEND_HIGH } from "./outbox.ts";
import { MAX_PLAINTEXT } from "./secure.ts";
import { callActive, CODE, maySendItem } from "./callstate.ts";
import { sendFast, sendsFast } from "./fast.ts";
import type { RpcConn } from "./rpc.ts";
import { callError } from "./rpc-service.ts";
import { type CallEntry, stepEntry } from "./rpc-calls.ts";
import { changed, abortReason, openCall, finalOf, remoteManifest } from "./rpc-outbound.ts";
import { releaseBytes } from "./goaway.ts";

/** A running call with a stream, the same structure on both sides. */
export type Stream = { readonly conn: RpcConn; readonly entry: CallEntry };

/** Calls a method with kind 1 to 3 by its ID. */
export async function openStream(c: RpcConn, method: number, kind: number, args: Value[] = [], signal?: AbortSignal): Promise<Stream> {
	if (kind < KIND.input || kind > KIND.duplex) throw alligatorError("invalid", `kind ${kind} is not a stream`);
	return { conn: c, entry: await openCall(c, method, kind, args, signal) };
}

/** Calls a method with a stream by its name. */
export async function openStreamName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<Stream> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	return openStream(c, m.id, m.kind, args, signal);
}

/** Error when an action is no longer possible: the call's error, otherwise "closed". */
function endError(e: CallEntry): Error {
	if (e.final?.error) return e.final.error;
	if (e.callee && !callActive(e.st)) return alligatorError("aborted", "aborted");
	return alligatorError("closed", "stream closed");
}

/** Cancellation via `signal`: the caller sends ERROR 499, the callee just ends. */
function abortStream(s: Stream, signal?: AbortSignal): Error {
	if (!s.entry.callee) stepEntry(s.conn, s.entry, { type: "cancel" });
	return abortReason(signal);
}

/**
 * Sends an ITEM. Without credit it waits until the remote side sends CREDIT (SPEC 6.3). Items of a method
 * with `delivery: "fast"` never wait: a newer one takes the place of one that could not go out yet, unless
 * `queue` lets some more wait (5.7).
 */
export async function streamSend(s: Stream, value: Value, signal?: AbortSignal): Promise<void> {
	const e = s.entry;
	if (e.outFault) throw e.outFault;
	if (e.callee && e.itemSchema !== undefined) {
		const bad = checkSchema(e.itemSchema, value);
		if (bad) throw (e.outFault = alligatorError("schema", schemaMessage(bad, "item")));
	}
	const b = encodeFrames([{ type: "item", id: s.entry.id, value }]);
	if (b.length > MAX_PLAINTEXT) throw alligatorError("value", "item larger than 65519 bytes");
	if (sendsFast(s.conn, e)) {
		if (signal?.aborted) throw abortStream(s, signal);
		if (!maySendItem(e.st)) throw endError(e);
		return sendFast(s.conn, e, value, b);
	}
	// callee: waiting for credits longer than the maximum duration ends the call (LB4)
	const until = e.callee && e.sendTimeoutMs ? Date.now() + e.sendTimeoutMs : undefined;
	for (;;) {
		if (signal?.aborted) throw abortStream(s, signal);
		// The peer may give credits and still not take what waits already (6.5)
		const full = s.conn.outbox.waiting > SEND_HIGH && !s.conn.closed;
		if (!full) {
			const r = stepEntry(s.conn, s.entry, { type: "send_item", value }, undefined, b);
			if (!r.local) return;
			if (r.local === "invalid") throw endError(s.entry);
		}
		const ready = (sig?: AbortSignal) => (full ? roomToSend(s.conn, sig) : changed(s.entry, sig));
		if (until === undefined) {
			if (!(await ready(signal))) throw abortStream(s, signal);
			continue;
		}
		const expire = AbortSignal.timeout(Math.max(0, until - Date.now()));
		const both = signal ? AbortSignal.any([signal, expire]) : expire;
		if (!(await ready(both))) {
			if (signal?.aborted) throw abortStream(s, signal);
			stepEntry(s.conn, e, { type: "fail", code: CODE.timeout });
			throw callError(CODE.timeout);
		}
	}
}

/** Closes the input with DONE (only callers with the input bit). */
export function streamCloseSend(s: Stream): void {
	if (stepEntry(s.conn, s.entry, { type: "send_done" }).local) throw endError(s.entry);
}

/**
 * Returns the next ITEM or `{ done: true }` at the end (the result is returned by
 * `streamResult`); after an error it throws the call's error. Every ITEM taken
 * counts as processed; after 8, CREDIT goes out.
 */
export async function streamRecv(s: Stream, signal?: AbortSignal): Promise<{ done: false; value: Value } | { done: true }> {
	const e = s.entry;
	for (;;) {
		if (signal?.aborted) throw abortStream(s, signal); // even if items are still in the buffer
		if (e.outFault) throw e.outFault;
		if (e.items.length > 0) {
			const value = e.items.shift()!;
			releaseBytes(s.conn, e, e.sizes.shift()!);
			stepEntry(s.conn, e, { type: "consumed" });
			if (!e.callee && e.itemSchema !== undefined) {
				const bad = checkSchema(e.itemSchema, value);
				if (bad) {
					e.outFault = alligatorError("schema", schemaMessage(bad, "item"));
					stepEntry(s.conn, e, { type: "cancel" }); // do not trust the rest (9.3)
					throw e.outFault;
				}
			}
			return { done: false, value };
		}
		if (e.callee ? e.inDone : e.final && !e.final.error) return { done: true };
		if (!callActive(e.st)) throw endError(e);
		if (!(await changed(e, signal))) throw abortStream(s, signal);
	}
}

/** Waits for the result of an own call; ITEMs not taken are discarded. */
export async function streamResult(s: Stream, signal?: AbortSignal): Promise<Value> {
	const e = s.entry;
	if (e.callee) throw alligatorError("invalid", "only for own calls");
	if (e.outFault) throw e.outFault;
	let v: Value;
	try {
		v = await finalOf(s.conn, e, signal);
	} catch (err) {
		throw e.outFault ?? err; // canceled because of a wrong item: report that
	}
	if (e.outFault) throw e.outFault;
	return checkResult(e.resultSchema, v);
}

/** Caller with `validate`: the result against `result` (9.3); throws `schema` with the place. */
export function checkResult(schema: Value | undefined, v: Value): Value {
	const bad = schema === undefined ? undefined : checkSchema(schema, v);
	if (bad) throw alligatorError("schema", schemaMessage(bad, "result"));
	return v;
}

/** Caller with `validate`: check the items and the result of this stream (9.3). */
export function validateStream(s: Stream, d: Value | undefined): void {
	if (!isDescription(d)) return;
	s.entry.itemSchema = d["item"];
	s.entry.resultSchema = d["result"];
}

export function isDescription(d: Value | undefined): d is { [k: string]: Value } {
	return typeof d === "object" && d !== null && !Array.isArray(d) && !(d instanceof Uint8Array) && !(d instanceof Map);
}

/** One schema from a description (`args`, `item`, `input`, `result`; 7.2). */
export function describedSchema(d: Value | undefined, key: string): Value | undefined {
	return isDescription(d) ? d[key] : undefined;
}

/** Cancels an own call (ERROR 499, SPEC 6.2). */
export function streamCancel(s: Stream): void {
	if (!s.entry.callee) stepEntry(s.conn, s.entry, { type: "cancel" });
}

/** Has the call ended (result or error there, or completed on the callee's side)? */
export function streamEnded(s: Stream): boolean {
	return s.entry.final !== undefined || !callActive(s.entry.st);
}

/** Reads the items of a stream to the end; `break` cancels an own call. */
export async function* items(s: Stream, signal?: AbortSignal): AsyncGenerator<Value, void, undefined> {
	let ended = false;
	try {
		for (;;) {
			const r = await streamRecv(s, signal);
			if (r.done) {
				ended = true;
				return;
			}
			yield r.value;
		}
	} finally {
		if (!ended && !streamEnded(s)) streamCancel(s); // only own calls; no effect on the callee
	}
}

/** Unread ITEMs of a stream (for tests: the buffer stays within the credit window). */
export function streamBuffered(s: Stream): number {
	return s.entry.items.length;
}
