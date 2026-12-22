/**
 * Holding a connection without bytes (PLANUNG VM10, step 4f.5): the holder opens
 * `node.conn.hold` (kind 2, no arguments, no items). An open call counts as not idle (9.2), so
 * neither side closes the connection after its idle timeout. It triggers no `$ping` (5): while
 * idle nothing goes over the connection. It ends with `DONE` and `null` when one side ends it,
 * at the latest when one side says `$goaway`.
 *
 * Same in Go (`hold.go`) and Rust (`hold.rs`).
 */
import { CODE } from "./callstate.ts";
import { KIND } from "./manifest.ts";
import { callError, isCallError, remoteManifest, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { openStream, streamCancel, streamResult } from "./stream.ts";

/** Method ID of `node.conn.hold` (PLANUNG VM-F2). */
export const HOLD_ID = 82;
export const HOLD_NAME = "node.conn.hold";
/** Default of `limits.holds`: open holds in the node. */
export const DEFAULT_HOLDS = 256;

export const HOLD_DESCRIBE = {
	desc: "holds the connection open without traffic until one side ends the call or says $goaway (PLANUNG VM10)",
	args: { t: "tuple", elems: [] },
	item: { t: "null" },
	result: { t: "null" },
};

/** Open holds of a node: at most one per connection, at most `max` in all (`limits.holds`). */
export type Holds = { max: number; open: Set<RpcConn> };

export function createHolds(max: number): Holds {
	return { max, open: new Set() };
}

/** `node.conn.hold` for the node: no right needed (like `node.nat.*`), `429` beyond the limits. */
export function holdMethods(h: Holds, id = HOLD_ID): ServiceMethod[] {
	return [
		{
			name: HOLD_NAME,
			id,
			kind: KIND.output,
			describe: HOLD_DESCRIBE,
			quiet: true,
			stream: async (call, _in, _out, signal) => {
				const c = call.conn;
				if (h.open.has(c)) throw callError(CODE.tooMany, "one node.conn.hold per connection");
				if (h.open.size >= h.max) throw callError(CODE.tooMany, "too many held connections (limits.holds)");
				h.open.add(c);
				try {
					await new Promise<void>((resolve) => {
						if (signal.aborted) return resolve();
						signal.addEventListener("abort", () => resolve(), { once: true });
						void c.away.then(resolve);
						void c.done.then(resolve);
					});
				} finally {
					h.open.delete(c);
				}
				return null;
			},
		},
	];
}

/** A hold opened by this side; `end` ends it, `done` tells how it ended. */
export type Hold = { conn: RpcConn; end: () => void; done: Promise<HoldEnd> };
/** `ended`: by one side or `$goaway`; `refused`: `429` or the peer does not offer it; `failed`: other error. */
export type HoldEnd = "ended" | "refused" | "failed";

/**
 * Holds `c` open (VM10): opens `node.conn.hold` if the other side offers it. Ends by itself
 * when one side says `$goaway` or the connection ends.
 */
export function openHold(c: RpcConn): Hold {
	const ac = new AbortController();
	const done = (async (): Promise<HoldEnd> => {
		const manifest = await remoteManifest(c, ac.signal);
		const m = manifest.find((x) => x.name === HOLD_NAME);
		if (!m) return "refused";
		const s = await openStream(c, m.id, KIND.output, [], ac.signal);
		s.entry.quiet = true;
		const stop = () => streamCancel(s);
		ac.signal.addEventListener("abort", stop, { once: true });
		void c.away.then(stop);
		try {
			await streamResult(s);
			return "ended";
		} catch (e) {
			if (isCallError(e, CODE.tooMany)) return "refused";
			return ac.signal.aborted || c.closed || c.goawaySent !== undefined || c.goawayRecv !== undefined ? "ended" : "failed";
		}
	})().catch((): HoldEnd => (ac.signal.aborted || c.closed ? "ended" : "failed"));
	return { conn: c, end: () => ac.abort(), done };
}
