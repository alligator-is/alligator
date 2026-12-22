/**
 * Call API for applications (phase 2, step 2.4): one call per function, depending on
 * the method's kind (SPEC 6).
 *
 *   const n = await call(conn, "add", [1, 2]);                  // kind 0
 *   for await (const x of source(conn, "count", [10])) …        // kind 2, result: .result
 *   const sum = await sink(conn, "sum", [], [1, 2, 3]);         // kind 1
 *   const d = duplex(conn, "pipe"); await d.send(1); …           // kind 3
 *
 * Methods are addressed by name (the remote side's manifest) or by ID. By name the
 * library checks the kind and rejects a wrong call locally with 400,
 * without sending (SPEC 6.2). Cancel via `signal` or `cancel()`: the caller sends
 * `ERROR 499` (SPEC 6.2). Handlers get `(call, input, output, signal)` (rpc.ts).
 *
 * Only functions and plain objects; the state lives in rpc.ts.
 */
import type { Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { findMethod, KIND } from "./manifest.ts";
import {
	callError,
	checkResult,
	CODE,
	describedSchema,
	invoke,
	items,
	notifyId,
	openStream,
	remoteDescription,
	remoteManifest,
	streamCancel,
	streamCloseSend,
	streamEnded,
	streamRecv,
	streamResult,
	streamSend,
	type RpcConn,
	type Stream,
	validateStream,
} from "./rpc.ts";

/** Method by its name (from the remote side's manifest) or its ID. */
export type MethodRef = string | number;
/** Options of a call: `signal` cancels it (`ERROR 499`), `validate` checks items and result. */
export type CallOptions = {
	signal?: AbortSignal;
	/**
	 * Check items and result against `item` and `result` from the remote side's
	 * `$describe` (SPEC 9.3): the first violation cancels the call and throws an
	 * `AlligatorError` with code `schema` and the place, e.g. `result.total: type`.
	 */
	validate?: boolean;
};

/** Call with output (kind 2): the items as async iterable, the result separately. */
export type SourceCall = AsyncIterable<Value> & {
	/** Result from `DONE`; errors of the call as `CallError`. */
	readonly result: Promise<Value>;
	/** Cancels (`ERROR 499`); `break` in `for await` cancels too. */
	cancel(): void;
};

/** Call in both directions (kind 3). */
export type DuplexCall = SourceCall & {
	/** Sends an item; without credit it waits (SPEC 6.3). */
	send(value: Value): Promise<void>;
	/** Closes the input with `DONE`. */
	close(): Promise<void>;
};

const KIND_NAME: Record<number, string> = { 0: "call", 1: "sink", 2: "source", 3: "duplex", 4: "notify" };
const noop = () => {};

/** Resolves name or ID and checks the kind by name (SPEC 6.2). */
async function methodId(c: RpcConn, ref: MethodRef, kind: number, signal?: AbortSignal): Promise<number> {
	if (typeof ref === "number") return ref;
	const m = findMethod(await remoteManifest(c, signal), ref);
	if (!m) throw callError(CODE.notFound, ref);
	if (m.kind !== kind) throw callError(CODE.badRequest, `${ref} is ${KIND_NAME[m.kind] ?? m.kind}, not ${KIND_NAME[kind]}`);
	return m.id;
}

/** The caller's signal plus own cancellation via `cancel()`. */
function cancelSignal(signal?: AbortSignal): { ac: AbortController; signal: AbortSignal } {
	const ac = new AbortController();
	return { ac, signal: signal ? AbortSignal.any([signal, ac.signal]) : ac.signal };
}

/** Description of the method from `$describe` (by name; an ID is looked up in the manifest). */
async function descriptionOf(c: RpcConn, ref: MethodRef, signal?: AbortSignal): Promise<Value | undefined> {
	const name = typeof ref === "string" ? ref : (await remoteManifest(c, signal)).find((m) => m.id === ref)?.name;
	return name === undefined ? undefined : remoteDescription(c, name, signal);
}

async function openRef(c: RpcConn, ref: MethodRef, kind: number, args: Value[], signal: AbortSignal, validate = false): Promise<Stream> {
	const d = validate ? await descriptionOf(c, ref, signal) : undefined;
	const s = await openStream(c, await methodId(c, ref, kind, signal), kind, args, signal);
	validateStream(s, d);
	return s;
}

/** A promise whose rejection does not count as "unhandled" if nobody waits. */
function quiet<T>(p: Promise<T>): Promise<T> {
	p.catch(noop);
	return p;
}

/** Simple call (kind 0). */
export async function call(c: RpcConn, ref: MethodRef, args: Value[] = [], opts: CallOptions = {}): Promise<Value> {
	const id = await methodId(c, ref, KIND.call, opts.signal);
	if (!opts.validate) return invoke(c, id, args, opts.signal);
	const d = await descriptionOf(c, ref, opts.signal);
	return checkResult(describedSchema(d, "result"), await invoke(c, id, args, opts.signal));
}

/** NOTIFY (kind 4): no response; the sender does not learn whether it arrives. */
export async function notify(c: RpcConn, ref: MethodRef, args: Value[] = [], opts: CallOptions = {}): Promise<void> {
	return notifyId(c, await methodId(c, ref, KIND.notify, opts.signal), args, opts.signal);
}

function sourceOf(opened: Promise<Stream>, ac: AbortController, signal: AbortSignal): SourceCall {
	quiet(opened);
	const result = quiet(opened.then((s) => streamResult(s, signal)));
	let used = false;
	return {
		result,
		cancel() {
			ac.abort(alligatorError("aborted", "aborted"));
			opened.then(streamCancel, noop);
		},
		[Symbol.asyncIterator]() {
			if (used) throw alligatorError("invalid", "items can only be read once");
			used = true;
			return (async function* () {
				yield* items(await opened, signal);
			})();
		},
	};
}

/**
 * Call with output (kind 2). The call starts immediately; the items come via
 * `for await`, the result via `.result`. The items can only be read once.
 */
export function source(c: RpcConn, ref: MethodRef, args: Value[] = [], opts: CallOptions = {}): SourceCall {
	const { ac, signal } = cancelSignal(opts.signal);
	return sourceOf(openRef(c, ref, KIND.output, args, signal, opts.validate), ac, signal);
}

/**
 * Call with input (kind 1): sends all items from `input`, closes the input and
 * returns the result. If the callee ends earlier (SPEC 6.2), sending stops and
 * its result counts. If `input` throws, the call is canceled.
 */
export async function sink(c: RpcConn, ref: MethodRef, args: Value[], input: Iterable<Value> | AsyncIterable<Value>, opts: CallOptions = {}): Promise<Value> {
	const s = await openRef(c, ref, KIND.input, args, opts.signal ?? new AbortController().signal, opts.validate);
	try {
		for await (const v of input) {
			if (streamEnded(s)) break;
			await streamSend(s, v, opts.signal);
		}
	} catch (err) {
		if (!streamEnded(s)) {
			streamCancel(s);
			throw err;
		}
		// The callee has already answered: its result counts.
	}
	if (!streamEnded(s)) streamCloseSend(s);
	return streamResult(s, opts.signal);
}

/**
 * Call in both directions (kind 3): `send` and `close` for the input, `for await`
 * for the output, `.result` for the result.
 */
export function duplex(c: RpcConn, ref: MethodRef, args: Value[] = [], opts: CallOptions = {}): DuplexCall {
	const { ac, signal } = cancelSignal(opts.signal);
	const opened = openRef(c, ref, KIND.duplex, args, signal, opts.validate);
	return {
		...sourceOf(opened, ac, signal),
		async send(value) {
			await streamSend(await opened, value, signal);
		},
		async close() {
			const s = await opened;
			if (!streamEnded(s)) streamCloseSend(s);
		},
	};
}
