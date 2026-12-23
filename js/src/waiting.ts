/**
 * Calls that wait until their peer is admitted and its tokens are loaded (SPEC 8.7, 8.10).
 * What arrives for them meanwhile is kept and handled right after the call: a caller may send
 * the first items of its stream at once (6.3) and does not know that the call is waiting.
 */
import type { Value } from "./cbor.ts";
import type { Frame } from "./frames.ts";
import { CODE } from "./callstate.ts";
import { releaseBytes, valueSize } from "./goaway.ts";
import { sendFrame } from "./rpc-calls.ts";
import type { RpcConn } from "./rpc.ts";

/** A waiting call with what arrived for it; `held` counts in the byte budget of the connection (6.5). */
export type WaitingCall = { id: number; method: number; args: Value[]; frames: Frame[]; held: number };

/** What a kept frame counts besides its value, so that many small ones do not pass for free. */
const FRAME_BYTES = 64;

/** Keeps a frame of the caller for a waiting call; false if none waits with this ID. */
export function holdFrame(c: RpcConn, f: Frame & { id: number }): boolean {
	const w = c.pending.find((w) => w.id === f.id);
	if (!w) return false;
	if (f.type === "error") {
		// cancelled by the caller: it never runs, the answer frees the ID (6.2)
		c.pending = c.pending.filter((x) => x !== w);
		releaseBytes(c, w, w.held);
		sendFrame(c, { type: "error", id: w.id, code: CODE.canceled });
		return true;
	}
	const n = FRAME_BYTES + (f.type === "item" ? valueSize(f.value) : 0);
	w.frames.push(f);
	w.held += n;
	c.buffered += n;
	return true;
}
