/**
 * What a node offers (SPEC 6, 7.2): call errors, handlers for calls and streams, and the
 * service with manifest, hash and descriptions.
 */
import { describeFault } from "./schema.ts";
import type { Value } from "./cbor.ts";
import { alligatorError, type AlligatorError } from "./errors.ts";
import { fastArgs } from "./fast-queue.ts";
import { isFast } from "./fast.ts";
import type { PeerId } from "./identity.ts";
import { decodeManifest, encodeManifest, KIND, manifestHash, type Method } from "./manifest.ts";
import type { RpcConn } from "./rpc.ts";
import type { RunningNode } from "./run.ts";
import type { Stream } from "./stream.ts";

/** Result of a call that ends with ERROR. Handlers throw it for a specific code. */
export type CallError = AlligatorError & { callCode: number; callMessage?: string };

/**
 * Creates a `CallError` with the code and an optional message; a handler throws it to end
 * the call with `ERROR <code>`.
 */
export function callError(callCode: number, callMessage?: string): CallError {
	return Object.assign(alligatorError("call", callMessage ? `call ended with ${callCode}: ${callMessage}` : `call ended with ${callCode}`), { callCode, callMessage });
}

/** Is `e` a `CallError` (with `callCode`, if given)? */
export function isCallError(e: unknown, callCode?: number): e is CallError {
	return e instanceof Error && typeof (e as CallError).callCode === "number" && (callCode === undefined || (e as CallError).callCode === callCode);
}

/**
 * An incoming call for the handler. `node` is the node this method runs in, to call others:
 * `nodeCall(c.node, …)`; reading it fails in a service that runs without `runNode`. `guest` is set for a caller without a right at a relay with
 * guests (12.3, RF2): the source its limits count for.
 */
export type Call = { peer: PeerId | undefined; method: string; args: Value[]; conn: RpcConn; readonly node: RunningNode; guest?: string; /** That of a call with kind 1 to 3, for `streamPace` and `streamLine`. */ stream?: Stream };
/** Handler for kind 0; `signal` fires on cancellation or end of the connection. */
export type Handler = (call: Call, signal: AbortSignal) => Value | Promise<Value>;
/**
 * Handler for kind 1 to 3 (SPEC 6): `input` yields the input up to its DONE (empty for
 * kind 2), `output` sends an item and waits while there is no credit (error for kind 1);
 * the return value is the result.
 */
export type StreamHandler = (call: Call, input: AsyncIterable<Value>, output: (value: Value) => Promise<void>, signal: AbortSignal) => Value | Promise<Value>;
/**
 * A method a node offers: name, ID, kind (default 0), `handler` for kind 0 and 4 or `stream`
 * for kind 1 to 3, and optionally its description for `$describe` (7.2). `desc` and `usage`, also
 * `desc` in the schemas, are a text or a text per language: `desc: { en: "greets", de: "begrüßt" }`.
 */
export type ServiceMethod = {
	name: string;
	id: number;
	kind?: number;
	handler?: Handler;
	stream?: StreamHandler;
	describe?: { [key: string]: Value };
	/** An open call of this method triggers no `$ping` (`node.conn.hold`, PLANUNG VM10; `node.relay.reserve`). */
	quiet?: boolean;
	/** Also for peers without a right and before the admission: a relay with guests (12.3, RF2). */
	guests?: boolean;
	/** Also before and without the admission for a peer this node has dialed: `node.key.sync` (2.6), which checks the caller itself. */
	dialed?: boolean;
};

/** What a node offers: manifest, handlers and descriptions. */
export type Service = {
	manifest: Method[];
	manifestBytes: Uint8Array;
	manifestHash: Uint8Array;
	handlers: Map<number, ServiceMethod>;
	/** As the methods give them, with the texts of every language; `descriptionsIn` picks one. */
	describe: { [name: string]: Value };
	/** What `$fast` says of the methods (5.7). */
	fastArgs: Value[];
};

/**
 * The method once more under its old name and ID, for callers that do not know the new name yet (7.3):
 * `[order, renamedFrom(order, "shop.order", 8)]`. For the old name `$describe` names the new one
 * (`replacedBy`). Each name needs its own right, and the handler gets the name that was called.
 */
export function renamedFrom(method: ServiceMethod, name: string, id: number): ServiceMethod {
	return { ...method, name, id, describe: { ...method.describe, replacedBy: method.name } };
}

/**
 * Checks the methods and builds manifest and hash. kind 0 and 4 (NOTIFY) need `handler`,
 * kind 1 to 3 `stream`. For NOTIFY the handler's result is discarded, and those of a connection begin
 * in the order of arrival: up to its first `await` a handler is alone, after that they run at the same
 * time. What the order counts for belongs before it.
 */
export function createService(methods: ServiceMethod[]): Service {
	const names = new Set(methods.map((m) => m.name));
	for (const m of methods) {
		const kind = m.kind ?? KIND.call;
		const ok = kind === KIND.call || kind === KIND.notify ? !!m.handler && !m.stream : kind >= KIND.input && kind <= KIND.duplex && !!m.stream && !m.handler;
		if (!ok) throw alligatorError("manifest", `method ${m.name}: handler does not match kind ${kind}`);
		// Check schemas already on creation (7.2): a broken schema would make every call fail
		const bad = m.describe === undefined ? undefined : describeFault(m.describe);
		if (bad) throw alligatorError("manifest", `method ${m.name}: schema ${bad}`);
		if (isFast(m) && kind === KIND.call) throw alligatorError("manifest", `method ${m.name}: schema delivery: kind`); // its answer has to arrive (5.7)
		const forItems = ["queue", "ordered"].find((k) => m.describe?.[k] !== undefined); // they are for the items of a stream
		if (kind === KIND.notify && forItems) throw alligatorError("manifest", `method ${m.name}: schema ${forItems}: kind`);
		const next = m.describe?.["replacedBy"]; // another method of this service (7.3)
		if (next !== undefined && (next === m.name || !names.has(next as string))) throw alligatorError("manifest", `method ${m.name}: schema replacedBy: method`);
	}
	const manifestBytes = encodeManifest(methods.map((m) => ({ name: m.name, id: m.id, kind: m.kind ?? KIND.call })));
	const describe: { [name: string]: Value } = {};
	for (const m of methods) if (m.describe) describe[m.name] = m.describe;
	return { manifest: decodeManifest(manifestBytes), manifestBytes, manifestHash: manifestHash(manifestBytes), handlers: new Map(methods.map((m) => [m.id, m])), describe, fastArgs: fastArgs(methods) };
}
