/**
 * A right that ends while a stream runs (SPEC 8.8, PLANUNG RE1): revoked, expired or taken away. As long
 * as such streams run, the node looks every few seconds and ends those whose caller may no longer call
 * the method with `403`, also when no check comes to a decision any more (RE8). Same in Go
 * (`rpc_rights.go`) and Rust (`rpc_rights.rs`).
 */
import type { Value } from "./cbor.ts";
import { callActive, CODE } from "./callstate.ts";
import { monotonicNow } from "./clock.ts";
import { FIRST_APP_METHOD_ID } from "./manifest.ts";
import { type CallEntry, stepEntry } from "./rpc-calls.ts";
import type { RpcConn } from "./rpc.ts";
import type { ServiceMethod } from "./rpc-service.ts";
import { auditConn, checkAdmission, isFreeName, isLoadName, type Right, rightTo, rightToLoad, runsUnadmitted } from "./rpc-access.ts";

/** How often a node looks whether something has changed, and after which time it asks in any case (as in 12.6). */
export const RIGHTS_LOOK_MS = 2_000;
export const RIGHTS_ASK_MS = 10_000;
/** After so many checks in a row without a decision the caller has not shown its right any more (RE8). */
export const RIGHTS_UNDECIDED = 3;

/** Port forwarding asks by itself, with limits of its own (12.6). */
const ASKS_ITSELF = "node.forward.open";

/** How to ask again for a running stream, and when that was done last. */
export type RightWatch = { name: string; ask: () => Right; version: number; at: number; undecided: number };

/**
 * May a running stream go on although the check has not come to a decision (8.5)? On a busy computer that
 * passes, so ask again with the next look. But how long a check takes is also up to the tokens of the
 * caller, so only twice in a row.
 */
export function goesOnUndecided(w: { undecided: number }, right: Right): boolean {
	w.undecided = right === "busy" ? w.undecided + 1 : 0;
	return right === "busy" && w.undecided < RIGHTS_UNDECIDED;
}

/** May the peer call this method now? Methods of the protocol and the free ones need no right. */
export function rightNow(c: RpcConn, m: ServiceMethod, args: Value[]): Right {
	if (m.id < FIRST_APP_METHOD_ID || isFreeName(m.name)) return "allow";
	return isLoadName(m.name) ? rightToLoad(c, m) : rightTo(c, m, args);
}

/**
 * Watches a stream that starts because its caller has the right, or because the peer is admitted, and a call
 * without a maximum duration (RE11): nothing else would end those (8.8).
 */
export function watchRight(c: RpcConn, e: CallEntry, m: ServiceMethod, args: Value[], limitMs: number): void {
	const a = c.access;
	if (!a || (!m.stream && limitMs > 0) || m.id < FIRST_APP_METHOD_ID || m.name === ASKS_ITSELF) return;
	const ask = (): Right => {
		checkAdmission(c);
		return c.admitted || runsUnadmitted(c, m.id) ? rightNow(c, m, args) : "deny";
	};
	e.right = { name: m.name, ask, version: a.authorizer.version, at: monotonicNow(), undecided: 0 };
	if (c.rightsTimer) return;
	c.rightsTimer = setInterval(() => lookAtRights(c), a.lookMs);
	c.rightsTimer.unref?.();
}

function lookAtRights(c: RpcConn): void {
	const a = c.access!;
	const watched = [...c.in.values()].filter((e) => e.right && callActive(e.st));
	if (watched.length === 0) {
		clearInterval(c.rightsTimer);
		c.rightsTimer = undefined;
		return;
	}
	for (const e of watched) {
		const w = e.right!;
		const [now, version] = [monotonicNow(), a.authorizer.version];
		if (version === w.version && now - w.at < a.askMs) continue;
		const right = w.ask();
		if (goesOnUndecided(w, right)) continue;
		[w.version, w.at] = [version, now];
		if (right === "allow") continue;
		auditConn(c, right === "busy" ? "busy" : "forbidden", w.name);
		stepEntry(c, e, { type: "fail", code: CODE.forbidden });
		e.ac?.abort();
	}
}
