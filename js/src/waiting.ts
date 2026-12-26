/**
 * Calls that wait until their peer is admitted and its tokens are loaded (SPEC 8.7, 8.10).
 * What arrives for them meanwhile is kept and handled right after the call: a caller may send
 * the first items of its stream at once (6.3) and does not know that the call is waiting.
 */
import type { Value } from "./cbor.ts";
import type { Frame } from "./frames.ts";
import { CODE } from "./callstate.ts";
import { releaseBytes, valueSize } from "./goaway.ts";
import { sendFrame } from "./outbox.ts";
import type { RpcConn } from "./rpc.ts";

/** A waiting call with what arrived for it; `held` counts in the byte budget of the connection (6.5). */
export type WaitingCall = { id: number; method: number; args: Value[]; frames: Frame[]; held: number };

/** What a kept frame counts besides its values, so that many small ones do not pass for free. */
const FRAME_BYTES = 128;

/**
 * Lets a call wait. If its arguments no longer fit into the byte budget (6.5), it is refused: reading
 * no further, as for items, would also keep away the tokens the call is waiting for.
 */
export function holdCall(c: RpcConn, id: number, method: number, args: Value[]): void {
	const held = FRAME_BYTES + valueSize(args);
	if (c.buffered + held > c.maxBuffered) return sendFrame(c, { type: "error", id, code: CODE.tooMany });
	c.pending.push({ id, method, args, frames: [], held });
	c.buffered += held;
}

/** Takes a waiting call away: it never runs, the answer frees the ID (6.2). */
function refuse(c: RpcConn, w: WaitingCall, code: number): void {
	c.pending = c.pending.filter((x) => x !== w);
	releaseBytes(c, w, w.held);
	sendFrame(c, { type: "error", id: w.id, code });
}

/** Keeps a frame of the caller for a waiting call; false if none waits with this ID. */
export function holdFrame(c: RpcConn, f: Frame & { id: number }): boolean {
	const w = c.pending.find((w) => w.id === f.id);
	if (!w) return false;
	const n = FRAME_BYTES + (f.type === "item" ? valueSize(f.value) : f.type === "done" ? valueSize(f.result ?? null) : 0);
	if (f.type === "error" || c.buffered + n > c.maxBuffered) {
		refuse(c, w, f.type === "error" ? CODE.canceled : CODE.tooMany); // cancelled by the caller, or too much
		return true;
	}
	w.frames.push(f);
	w.held += n;
	c.buffered += n;
	return true;
}
