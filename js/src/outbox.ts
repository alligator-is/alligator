/**
 * What waits to go out on a connection (SPEC 5, 6.5): frames of one round of the event loop go
 * bundled, and a peer that does not take them can neither fill the memory nor stay for ever.
 *
 * - Sending never waits. Items of streams and NOTIFYs of the application wait in {@link roomToSend}
 *   while more than {@link SEND_HIGH} bytes wait already.
 * - Above {@link MAX_WAITING} nothing more is read: that much only a peer can cause that sends calls and
 *   does not take the answers.
 * - A peer that takes nothing for {@link DEFAULT_WRITE_TIMEOUT_MS} is lost, and the connection closes.
 */
import { bundleNext, padMessage } from "./bundle.ts";
import { encodeFrames, type Frame } from "./frames.ts";
import { monotonicNow } from "./clock.ts";
import { wakeReader } from "./goaway.ts";
import { type RpcConn, closeRpc } from "./rpc.ts";
import { waitIn } from "./rpc-outbound.ts";
import { MAX_PLAINTEXT, send } from "./secure.ts";

/** Above this the application waits before it sends more items and NOTIFYs. */
export const SEND_HIGH = 1024 * 1024;
/**
 * Above this nothing more is read from the connection. Who keeps the limit of 64 open calls never gets
 * there: 64 answers and 64 own calls of the largest size and what streams may send are less. Otherwise two
 * nodes could both stop reading and wait for each other.
 */
export const MAX_WAITING = 16 * 1024 * 1024;
/** Something waits and the transport takes nothing for this long: the connection is lost. */
export const DEFAULT_WRITE_TIMEOUT_MS = 30_000;
/** What a waiting frame costs besides its bytes, so that many small ones do not pass for free. */
export const FRAME_COST = 256;
/** At most this much is with the transport at once; the rest waits here and is bundled better. */
const IN_FLIGHT = 256 * 1024;

export type Outbox = {
	/** encoded frames, not yet bundled and encrypted */
	frames: Uint8Array[];
	/** bytes of these frames and of what the transport has not taken yet, with {@link FRAME_COST} each */
	waiting: number;
	/** bytes that are with the transport */
	inFlight: number;
	/** when the transport last took something, or began to have something (monotonic, ms) */
	progress: number;
	/** the frames go out in the next round of the event loop */
	queued: boolean;
	/** the write side ends once everything is out (6.6) */
	ending: boolean;
	timeoutMs: number;
	timer?: ReturnType<typeof setTimeout>;
	/** the application waits here for room */
	waiters: Array<() => void>;
};

export function newOutbox(timeoutMs = DEFAULT_WRITE_TIMEOUT_MS): Outbox {
	return { frames: [], waiting: 0, inFlight: 0, progress: 0, queued: false, ending: false, timeoutMs, waiters: [] };
}

/** Runs `f` in the next round of the event loop (Node: setImmediate, browser: a task). */
const nextTick: (f: () => void) => void = typeof setImmediate === "function" ? (f) => void setImmediate(f) : (f) => void setTimeout(f, 0);

/**
 * Queues a frame; everything up to the next run of the event loop goes out bundled via
 * `setImmediate` (SPEC 5). Not `queueMicrotask`: a handler that sends item by item
 * with `await` would otherwise send every item separately (finding 2.8).
 */
export function sendFrame(c: RpcConn, f: Frame): void {
	if (c.closed || c.ended) return;
	sendEncoded(c, encodeFrames([f]));
}

/** `sendFrame` with the bytes of the frame, for those who have encoded it already to see whether it fits. */
export function sendEncoded(c: RpcConn, b: Uint8Array): void {
	if (c.closed || c.ended) return;
	if (b.length > MAX_PLAINTEXT) return closeRpc(c);
	c.outbox.frames.push(b);
	c.outbox.waiting += b.length + FRAME_COST;
	c.last = Date.now();
	if (!c.outbox.queued) {
		c.outbox.queued = true;
		nextTick(() => flush(c));
	}
}

/** Resolves in the next round of the event loop, once what has been queued until then has gone out. */
export const afterSending = (c: RpcConn): Promise<void> =>
	new Promise((r) =>
		nextTick(() => {
			if (!c.closed) flush(c);
			r();
		}),
	);

/** Hands on what the transport may have; the rest follows as soon as it has taken that. */
export function flush(c: RpcConn): void {
	const o = c.outbox;
	o.queued = false;
	let i = 0;
	try {
		while (!c.closed && i < o.frames.length && o.inFlight < IN_FLIGHT) {
			const { message, next } = bundleNext(o.frames, i);
			const cost = message.length + (next - i) * FRAME_COST;
			c.sentMessages++;
			c.sentFrames += next - i;
			i = next;
			if (o.inFlight === 0) o.progress = monotonicNow();
			o.inFlight += message.length;
			send(c.sc, padMessage(message, c.sc.level), () => written(c, message.length, cost));
		}
	} catch {
		return closeRpc(c);
	}
	o.frames = o.frames.slice(i);
	if (o.inFlight > 0) watch(c);
	else if (o.ending && o.frames.length === 0 && !c.closed) c.sc.socket.end();
}

/** The transport has taken a message. */
function written(c: RpcConn, size: number, cost: number): void {
	const o = c.outbox;
	o.inFlight -= size;
	o.waiting -= cost;
	o.progress = monotonicNow();
	if (c.closed) return;
	if (!o.queued && (o.frames.length > 0 || o.ending)) flush(c);
	if (o.waiting <= SEND_HIGH) for (const w of o.waiters.splice(0)) w();
	wakeReader(c);
}

/** Closes the connection when the transport takes nothing for too long. */
function watch(c: RpcConn): void {
	const o = c.outbox;
	if (o.timer || c.closed) return;
	o.timer = setTimeout(
		() => {
			o.timer = undefined;
			if (o.inFlight === 0) return;
			if (monotonicNow() - o.progress >= o.timeoutMs) closeRpc(c);
			else watch(c);
		},
		Math.max(1, Math.ceil(o.progress + o.timeoutMs - monotonicNow())),
	);
	o.timer.unref?.();
}

/** Bytes that wait to go out (SPEC 6.5), with {@link FRAME_COST} for each frame. */
export function waitingBytes(c: RpcConn): number {
	return c.outbox.waiting;
}

/** Waits until the peer has taken enough for more items and NOTIFYs; false when `signal` aborts before. */
export async function roomToSend(c: RpcConn, signal?: AbortSignal): Promise<boolean> {
	while (c.outbox.waiting > SEND_HIGH && !c.closed) if (!(await waitIn(c.outbox.waiters, signal))) return false;
	return true;
}

/** Sends what waits, then ends the write side: the peer sees the end after the last message (6.6). */
export function endOutbox(c: RpcConn): void {
	c.ended = true;
	c.outbox.ending = true;
	flush(c);
}

/** The connection is closed: nothing goes out anymore, and nobody waits. */
export function dropOutbox(c: RpcConn): void {
	const o = c.outbox;
	clearTimeout(o.timer);
	o.frames = [];
	for (const w of o.waiters.splice(0)) w();
}
