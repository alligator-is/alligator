/**
 * The running node in the calls of its own methods (SPEC 6, PLANUNG SA1): a handler that calls
 * another service takes `c.node`. A call that comes in while the node still starts waits until
 * the start is over. Same in go/call_node.go and rust/src/call_node.rs.
 */
import type { Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import type { Call, ServiceMethod } from "./rpc-service.ts";
import type { RunningNode } from "./run.ts";

/** Where the methods of a node find it as soon as it runs. */
export type NodeSlot = {
	node: RunningNode | undefined;
	/** The start is over, also if it failed. */
	started: Promise<void>;
	/** Ends the start: with the node, or without one if it failed. */
	set(node: RunningNode | undefined): void;
};

/** An empty slot: the node is still starting. */
export function createNodeSlot(): NodeSlot {
	const { promise, resolve } = Promise.withResolvers<void>();
	const slot: NodeSlot = {
		node: undefined,
		started: promise,
		set: (node) => {
			slot.node = node;
			resolve();
		},
	};
	return slot;
}

/** What `c.node` does in a service that runs without `runNode`. */
export function noNode(): never {
	throw alligatorError("config", "this service runs without a node: only runNode gives a handler c.node");
}

/** The method with the node of the slot in each of its calls. */
export function methodWithNode(m: ServiceMethod, slot: NodeSlot): ServiceMethod {
	const { handler, stream } = m;
	const call = (c: Call): Call => {
		const { peer, method, args, conn, guest } = c;
		const { node } = slot;
		return node ? { peer, method, args, conn, node, ...(guest === undefined ? {} : { guest }) } : c;
	};
	type Result = Value | Promise<Value>;
	const enter = (c: Call, signal: AbortSignal, run: (c: Call) => Result): Result => {
		if (slot.node) return run(call(c));
		return slot.started.then(() => {
			signal.throwIfAborted();
			return run(call(c));
		});
	};
	return {
		...m,
		...(handler ? { handler: (c, signal) => enter(c, signal, (x) => handler(x, signal)) } : {}),
		...(stream ? { stream: (c, input, output, signal) => enter(c, signal, (x) => stream(x, input, output, signal)) } : {}),
	};
}
