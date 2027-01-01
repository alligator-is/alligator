/**
 * `queue` and `ordered` of fast streams (SPEC 5.7). So many own items of a call wait for the way out, without
 * `queue` one; then the oldest goes. With `ordered: false` those that were overtaken still come in; here nothing
 * overtakes anything, because this library has no datagrams, but the other side has to learn it. Same behaviour
 * as go/fast_queue.go and rust/src/fast_queue.rs.
 */
import { isUint, type Value } from "./cbor.ts";
import { isFast, MAX_FAST_METHODS } from "./fast.ts";
import { KIND } from "./manifest.ts";
import type { CallEntry } from "./rpc-calls.ts";
import type { RpcConn } from "./rpc.ts";
import type { ServiceMethod } from "./rpc-service.ts";
import { MAX_FAST_QUEUE } from "./schema.ts";

/** So many items the receiver of datagrams keeps anyway. */
const MAX_FAST_ITEMS = 16;
/** How much of all calls of a connection waits; the newest item of each always may. */
export const MAX_FAST_BYTES = 1024 * 1024;

/** `since`: when it began to wait. */
export type OwnItem = { value: Value; frame: Uint8Array; since: number };

/** `queue` in a description; without it only the newest item counts. */
export const queueOf = (m: { describe?: { [key: string]: Value } }): number => (m.describe?.["queue"] as number | undefined) ?? 1;

/** `ordered` in a description; without it items that were overtaken are dropped. */
export const orderedOf = (m: { describe?: { [key: string]: Value } }): boolean => m.describe?.["ordered"] !== false;

/** Is it an entry `[method, queue, ? ordered]` of `$fast`? What a later draft adds behind that is ignored. */
export const isFastEntry = (v: Value): v is [number, number, ...Value[]] => Array.isArray(v) && isUint(v[0]) && isUint(v[1]) && v[1] >= 1 && v[1] <= MAX_FAST_QUEUE && (v.length < 3 || typeof v[2] === "boolean");

/** Does a caller of this fast method need `$fast`? For what it sends, to keep more items than it does anyway, and to take those that were overtaken. */
export const tellsFast = (m: ServiceMethod): boolean => m.kind !== KIND.output || queueOf(m) > MAX_FAST_ITEMS || !orderedOf(m);

/** What `$fast` says of these methods: the IDs of those that take fast data, then queue and order of those of which the caller has to know more. */
export function fastArgs(methods: ServiceMethod[]): Value[] {
	const fast = methods.filter(isFast);
	const ids = fast.filter((m) => m.kind !== KIND.output).map((m) => m.id);
	const late = (m: ServiceMethod): boolean => !orderedOf(m) && m.kind !== KIND.input; // the caller gets items
	const more = fast.filter((m) => late(m) || (queueOf(m) > 1 && tellsFast(m)));
	return [...ids, ...more.map((m) => [m.id, queueOf(m), ...(late(m) ? [false] : [])])].slice(0, MAX_FAST_METHODS);
}

type Queues = Pick<RpcConn, "peerQueues" | "fastBytes">;
type Own = Pick<CallEntry, "callee" | "method" | "queue" | "own" | "dropped" | "pace">;

/** `queue` of the method of a call, at both of its ends. */
export const fastQueue = (c: Queues, e: Own): number => (e.callee ? e.queue : c.peerQueues?.get(e.method)) ?? 1;

/** Puts an own item behind those of its call that wait. */
export function keepOwn(c: Queues, e: Own, item: Omit<OwnItem, "since">): void {
	const queue = fastQueue(c, e);
	e.own ??= [];
	while (e.own.length > 0 && (e.own.length >= queue || (c.fastBytes ?? 0) + item.frame.length > MAX_FAST_BYTES)) {
		takeOwn(c, e);
		e.dropped = (e.dropped ?? 0) + 1;
		if (e.pace) e.pace.droppedAt = performance.now();
	}
	e.own.push({ ...item, since: performance.now() });
	c.fastBytes = (c.fastBytes ?? 0) + item.frame.length;
}

/** Takes the oldest item that waits; there is one. */
export function takeOwn(c: Queues, e: Own): OwnItem {
	const item = e.own!.shift()!;
	c.fastBytes! -= item.frame.length;
	return item;
}

/** Nobody takes them any more. */
export function dropOwn(c: Queues, e: Own): void {
	while (e.own?.length) takeOwn(c, e);
}
