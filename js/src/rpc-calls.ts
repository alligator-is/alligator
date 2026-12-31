/**
 * Calls on a connection (SPEC 6): the state of one call, and events applied to it with the
 * frames they send.
 */
import type { Value } from "./cbor.ts";
import type { AlligatorError } from "./errors.ts";
import type { Pace } from "./fast-pace.ts";
import type { OwnItem } from "./fast-queue.ts";
import { stepCall, type CallEvent, type CallState, type CallStep } from "./callstate.ts";
import type { RpcConn } from "./rpc.ts";
import type { RightWatch } from "./rpc-rights.ts";
import { callError } from "./rpc-service.ts";
import { valueSize, releaseBytes } from "./goaway.ts";
import { sendEncoded, sendFrame } from "./outbox.ts";

/**
 * A call on one side: the state from callstate.ts and what the application still
 * has to take.
 */
export type CallEntry = {
	readonly id: number;
	readonly callee: boolean;
	readonly method: number;
	st: CallState;
	/** received ITEMs; at most as many as credits are granted */
	items: Value[];
	/** estimated size of each ITEM in `items` */
	sizes: number[];
	/** bytes of this call that still count in the connection's budget */
	held: number;
	/** caller: result or error for the application */
	final?: { value?: Value; error?: Error };
	/** callee: input ended with DONE */
	inDone: boolean;
	/** callee: schema of the input stream's items (`input`, 7.2) */
	input?: Value;
	/**
	 * Schemas of the output (`item`, `result`; 7.2, 9.3): the callee checks what it sends,
	 * the caller with `validate` what it receives.
	 */
	itemSchema?: Value;
	resultSchema?: Value;
	/** first violation of `itemSchema`/`resultSchema`; the call ends with it */
	outFault?: AlligatorError;
	/** waiting for the next change */
	waiters: Array<() => void>;
	/** Holds the connection open without being a sign of life: no `$ping` for it (`node.conn.hold`, PLANUNG VM10; `node.relay.reserve`). */
	quiet?: boolean;
	/** callee: a call of the application, counted as `open` in `node.load.*` (12.5, PLANUNG BA7) */
	load?: boolean;
	/** callee: cancel the handler */
	ac?: AbortController;
	/** a running stream whose right is asked for again (8.8) */
	right?: RightWatch;
	/** callee: longest wait for credits when sending (LB4); 0 = none */
	sendTimeoutMs?: number;
	/** callee: an own method for fast data (5.7) */
	fast?: boolean;
	/** callee: how many of its fast items may wait */
	queue?: number;
	/** the own fast items that wait (fast-queue.ts) */
	own?: OwnItem[];
	/** somebody sends them */
	flushing?: boolean;
	/** the other side may send as many items ahead as `queue` says (fast.ts) */
	widened?: boolean;
	/** how much may be under way (`streamPace`, fast-pace.ts); none: no limit */
	pace?: Pace;
	/** the first CREDIT of the other side, and whether it came before one for 8 items can */
	firstCredit?: { n: number; early: boolean };
	/** a later one was that of `widen` */
	laterWide?: boolean;
	/** own fast items that never went out */
	dropped?: number;
};

/**
 * Applies an event to a call, turns the result into a notice to the application and
 * sends the step's frames.
 */
/**
 * `message`: text of a received ERROR or of the sent one on `fail`. `encoded`: the bytes of the frame, for
 * an event that sends one.
 */
export function stepEntry(c: RpcConn, e: CallEntry, ev: CallEvent, message?: string, encoded?: Uint8Array): CallStep {
	const [st, r] = stepCall(e.st, ev);
	const canceled = !e.callee && st.phase === "aborting" && e.st.phase !== "aborting";
	e.st = st;
	switch (r.app?.type) {
		case "item": {
			const n = valueSize(r.app.value);
			e.items.push(r.app.value);
			e.sizes.push(n);
			e.held += n;
			c.buffered += n;
			break;
		}
		case "result":
			e.final = { value: r.app.value ?? null };
			break;
		case "error":
			e.final = { error: callError(r.app.code, message) };
			break;
		case "cancel":
			e.ac?.abort();
			break;
		case "input_done":
			e.inDone = true;
	}
	if (st.phase === "closed") {
		// What the application can still take now belongs to it, no longer to the connection.
		releaseBytes(c, e, e.held);
		if (e.callee) {
			if (c.in.get(e.id) === e) c.in.delete(e.id); // no longer counts as open (SPEC 6.5)
		} else if (c.out.get(e.id) === e) {
			c.out.delete(e.id); // ID free
			c.waiters.shift()?.();
		}
	}
	if (encoded && r.send.length === 1) sendEncoded(c, encoded);
	else for (const f of r.send) sendFrame(c, ev.type === "fail" && message && f.type === "error" ? { ...f, message } : f);
	if (canceled) c.waiters.shift()?.(); // its slot is free, once the cancellation is on its way
	if (!r.local) for (const w of e.waiters.splice(0)) w();
	return r;
}
