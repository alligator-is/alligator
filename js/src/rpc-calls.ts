/**
 * Calls on a connection (SPEC 5, 6): the state of one call, events applied to it with the
 * frames they send, and the frames of one round of the event loop sent bundled.
 */
import { encodeFrames, type Frame } from "./frames.ts";
import type { Value } from "./cbor.ts";
import type { AlligatorError } from "./errors.ts";
import { bundle, padMessage } from "./bundle.ts";
import { MAX_PLAINTEXT, send } from "./secure.ts";
import { stepCall, type CallEvent, type CallState, type CallStep } from "./callstate.ts";
import { type RpcConn, closeRpc } from "./rpc.ts";
import { callError } from "./rpc-service.ts";
import { valueSize, releaseBytes } from "./goaway.ts";

/** Runs `f` in the next round of the event loop (Node: setImmediate, browser: a task). */
const nextTick: (f: () => void) => void = typeof setImmediate === "function" ? (f) => void setImmediate(f) : (f) => void setTimeout(f, 0);

/**
 * A call on one side: the state from callstate.ts and what the application still
 * has to take.
 */
export type CallEntry = {
	readonly id: number;
	readonly callee: boolean;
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
	/** Holds the connection open without being a sign of life: no `$ping` for it (`node.conn.hold`, PLANUNG VM10). */
	quiet?: boolean;
	/** callee: a call of the application, counted as `open` in `node.load.*` (12.5, PLANUNG BA7) */
	load?: boolean;
	/** callee: cancel the handler */
	ac?: AbortController;
	/** callee: longest wait for credits when sending (LB4); 0 = none */
	sendTimeoutMs?: number;
};

/**
 * Applies an event to a call, turns the result into a notice to the application and
 * sends the step's frames.
 */
/** `message`: text of a received ERROR or of the sent one on `fail`. */
export function stepEntry(c: RpcConn, e: CallEntry, ev: CallEvent, message?: string): CallStep {
	const [st, r] = stepCall(e.st, ev);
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
	for (const f of r.send) sendFrame(c, ev.type === "fail" && message && f.type === "error" ? { ...f, message } : f);
	if (!r.local) for (const w of e.waiters.splice(0)) w();
	return r;
}

/**
 * Queues a frame; everything up to the next run of the event loop goes out bundled via
 * `setImmediate` (SPEC 5). Not `queueMicrotask`: a handler that sends item by item
 * with `await` would otherwise send every item separately (finding 2.8).
 */
export function sendFrame(c: RpcConn, f: Frame): void {
	if (c.closed || c.ended) return;
	const b = encodeFrames([f]);
	if (b.length > MAX_PLAINTEXT) return closeRpc(c);
	c.queue.push(b);
	c.last = Date.now();
	if (!c.flushQueued) {
		c.flushQueued = true;
		nextTick(() => flush(c));
	}
}

export function flush(c: RpcConn): void {
	c.flushQueued = false;
	const frames = c.queue;
	c.queue = [];
	if (c.closed || frames.length === 0) return;
	try {
		for (const m of bundle(frames)) {
			send(c.sc, padMessage(m, c.sc.level));
			c.sentMessages++;
		}
		c.sentFrames += frames.length;
	} catch {
		closeRpc(c);
	}
}
