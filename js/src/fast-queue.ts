/**
 * The own items of fast streams that wait for the way out (SPEC 5.7): one per call, or as many as `queue` in
 * the description of the method says. Then the oldest goes. Same behaviour as go/fast_queue.go and
 * rust/src/fast_queue.rs.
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

export type OwnItem = { value: Value; frame: Uint8Array };

/** `queue` in a description; without it only the newest item counts. */
export const queueOf = (m: { describe?: { [key: string]: Value } }): number => (m.describe?.["queue"] as number | undefined) ?? 1;

/** Is it an entry `[method, queue]` of `$fast`? */
export const isQueuePair = (v: Value): v is [number, number] => Array.isArray(v) && v.length === 2 && isUint(v[0]) && isUint(v[1]) && v[1] >= 1 && v[1] <= MAX_FAST_QUEUE;

/** Does a caller of this fast method need `$fast`? For what it sends, and to keep more items than it does anyway. */
export const tellsFast = (m: ServiceMethod): boolean => m.kind !== KIND.output || queueOf(m) > MAX_FAST_ITEMS;

/** What `$fast` says of these methods: the IDs of those that take fast data, then the queues. */
export function fastArgs(methods: ServiceMethod[]): Value[] {
	const fast = methods.filter(isFast);
	const ids = fast.filter((m) => m.kind !== KIND.output).map((m) => m.id);
	const queues = fast.filter((m) => queueOf(m) > 1 && tellsFast(m)).map((m) => [m.id, queueOf(m)]);
	return [...ids, ...queues].slice(0, MAX_FAST_METHODS);
}

type Queues = Pick<RpcConn, "peerQueues" | "fastBytes">;
type Own = Pick<CallEntry, "callee" | "method" | "queue" | "own">;

/** Puts an own item behind those of its call that wait. */
export function keepOwn(c: Queues, e: Own, item: OwnItem): void {
	const queue = (e.callee ? e.queue : c.peerQueues?.get(e.method)) ?? 1;
	e.own ??= [];
	while (e.own.length > 0 && (e.own.length >= queue || (c.fastBytes ?? 0) + item.frame.length > MAX_FAST_BYTES)) takeOwn(c, e);
	e.own.push(item);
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
