/**
 * Own calls (SPEC 6, 7.1): NOTIFY, CALL and its result, slots under maxOutbound, and the
 * manifest and descriptions of the remote side.
 */
import { callWithId, encodeFrames } from "./frames.ts";
import { encodeValue, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { notifyFast, widen } from "./fast.ts";
import { EMPTY_MANIFEST_HASH } from "./hello.ts";
import { cacheGet, cachePut, findMethod, KIND, METHOD, verifyManifest, type Method } from "./manifest.ts";
import { MAX_PLAINTEXT, mayInitiate } from "./secure.ts";
import { callActive, CODE, newCallState } from "./callstate.ts";
import { type RpcConn, closeRpc } from "./rpc.ts";
import { callError, isCallError } from "./rpc-service.ts";
import { lowerLang, STANDARD_LANG } from "./describe-text.ts";
import { roomToSend, sendEncoded } from "./outbox.ts";
import { type CallEntry, stepEntry } from "./rpc-calls.ts";
import { isDescription } from "./stream.ts";
import { slotsUsed, goingAway } from "./goaway.ts";

/**
 * Why a CALL or NOTIFY cannot go out any more, if so: after `$goaway` 421, also once the connection
 * is closed, since it surely did not run and may go elsewhere (VM11).
 */
function checkOpen(c: RpcConn): void {
	if (goingAway(c)) throw callError(CODE.goingAway, "connection going away");
	if (c.closed) throw callError(CODE.connectionLost);
}

/** Waits until the responder may send (B7). */
async function waitLive(c: RpcConn, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) throw abortReason(signal);
	if (mayInitiate(c.sc) || c.closed) return;
	let onAbort: (() => void) | undefined;
	const stopped = new Promise<void>((resolve) => {
		onAbort = resolve;
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	await Promise.race([c.live, c.done, stopped]);
	if (onAbort) signal?.removeEventListener("abort", onAbort);
	if (signal?.aborted) throw abortReason(signal);
}

/** Sends a NOTIFY to a method with kind 4: no answer, no ID (SPEC 6). */
export async function notifyId(c: RpcConn, method: number, args: Value[] = [], signal?: AbortSignal): Promise<void> {
	const b = encodeFrames([{ type: "notify", method, args }]);
	if (b.length > MAX_PLAINTEXT) throw alligatorError("value", "NOTIFY larger than 65519 bytes");
	await waitLive(c, signal);
	const fast = c.peerFast?.has(method);
	if (!fast && !(await roomToSend(c, signal))) throw abortReason(signal);
	checkOpen(c);
	if (fast) notifyFast(c, b);
	else sendEncoded(c, b);
}

/** Sends a NOTIFY by the method's name. */
export async function notifyName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<void> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	if (m.kind !== KIND.notify) throw callError(CODE.badRequest, "method is not a notify");
	return notifyId(c, m.id, args, signal);
}

/** Waits for the next change of a call or the cancellation via `signal`. */
export function changed(e: CallEntry, signal: AbortSignal | undefined): Promise<boolean> {
	return waitIn(e.waiters, signal);
}

/** Waits until somebody calls what this adds to `waiters`; false when `signal` aborts before. */
export function waitIn(waiters: Array<() => void>, signal: AbortSignal | undefined): Promise<boolean> {
	return new Promise((resolve) => {
		const onAbort = () => {
			const i = waiters.indexOf(wake);
			if (i >= 0) waiters.splice(i, 1);
			resolve(false);
		};
		const wake = () => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		};
		if (signal?.aborted) return resolve(false);
		waiters.push(wake);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export const abortReason = (signal?: AbortSignal) => signal?.reason ?? alligatorError("aborted", "aborted");

/**
 * Assigns an ID and sends CALL. The responder first waits until the send lock is
 * lifted (B7); at most maxOutbound own calls are open (SPEC 6.5).
 */
export async function openCall(c: RpcConn, method: number, kind: number, args: Value[], signal?: AbortSignal): Promise<CallEntry> {
	const aborted = () => abortReason(signal);
	await waitLive(c, signal);
	const b = encodeFrames([{ type: "call", id: Number.MAX_SAFE_INTEGER, method, args }]); // once, with the longest ID
	if (b.length > MAX_PLAINTEXT) throw alligatorError("value", "call larger than 65519 bytes");
	while (slotsUsed(c) >= c.maxOutbound && !c.closed && !goingAway(c)) await waitSlot(c, signal, aborted);
	checkOpen(c);
	let id = c.sc.initiator ? 1 : 0;
	while (c.out.has(id)) id += 2; // smallest free ID (SPEC 6.1)
	const e: CallEntry = { id, method, callee: false, st: newCallState(false, kind, id), items: [], sizes: [], held: 0, inDone: false, waiters: [] };
	c.out.set(id, e);
	sendEncoded(c, callWithId(b, id));
	widen(c, e);
	return e;
}

/** Result of an own call; on cancellation via `signal`, ERROR 499 goes out. */
export async function finalOf(c: RpcConn, e: CallEntry, signal?: AbortSignal): Promise<Value> {
	for (;;) {
		if (e.final) {
			if (e.final.error) throw e.final.error;
			return e.final.value ?? null;
		}
		if (!callActive(e.st)) throw abortReason(signal);
		if (!(await changed(e, signal))) {
			stepEntry(c, e, { type: "cancel" });
			if (!e.final) throw abortReason(signal);
		}
	}
}

/**
 * Calls a method with kind 0 by its ID. The responder first waits until the
 * send lock is lifted (B7). On cancellation via `signal`, ERROR 499 is sent.
 */
export async function invoke(c: RpcConn, method: number, args: Value[] = [], signal?: AbortSignal): Promise<Value> {
	return finalOf(c, await openCall(c, method, KIND.call, args, signal), signal);
}

/**
 * Manifest of the remote side, once per connection: from the cache of the node (SPEC 7) or via
 * `$manifest`, checked against the hash from the HELLO.
 */
export async function remoteManifest(c: RpcConn, signal?: AbortSignal): Promise<Method[]> {
	if (c.manifest) return c.manifest;
	const hash = c.sc.remoteHello!.manifestHash ?? EMPTY_MANIFEST_HASH;
	const peer = c.peer ?? new Uint8Array(0);
	const cached = c.cache && cacheGet(c.cache, peer, hash);
	if (cached) {
		c.known = true;
		return (c.manifest = cached);
	}
	const res = await invoke(c, METHOD.manifest, [], signal);
	let ms: Method[];
	try {
		ms = verifyManifest(res, hash);
	} catch (e) {
		closeRpc(c); // wrong manifest: the remote side misbehaves
		throw e;
	}
	if (c.cache) cachePut(c.cache, peer, hash, ms);
	return (c.manifest = ms);
}

/** Calls a method by its name (loads the manifest if needed). */
export async function invokeName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<Value> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	if (m.kind !== KIND.call) throw callError(CODE.badRequest, "method is not a simple call");
	return invoke(c, m.id, args, signal);
}

/** Calls `$describe` of the remote side: every description in its standard text. */
export function describe(c: RpcConn, signal?: AbortSignal): Promise<Value> {
	return invoke(c, METHOD.describe, [], signal);
}

/**
 * Like `describe`, with the texts in `lang` (e.g. `de` or `de-CH`) where the remote side has them.
 * Only for people who look at the methods: the language says something about them (SPEC 13.2). `en` and
 * "" ask without a language, which gives the same texts. An older node refuses a language
 * with 400: then the standard texts.
 */
export async function describeIn(c: RpcConn, lang: string, signal?: AbortSignal): Promise<Value> {
	if (lang === "" || lowerLang(lang) === STANDARD_LANG) return describe(c, signal);
	try {
		return await invoke(c, METHOD.describe, [lang], signal);
	} catch (e) {
		if (isCallError(e) && e.callCode === CODE.badRequest) return describe(c, signal);
		throw e;
	}
}

const described = new WeakMap<RpcConn, Promise<Value>>();

/**
 * Description of one method of the remote side, from `$describe` once per connection
 * (the remote service does not change while it is connected). `undefined` without one.
 */
export async function remoteDescription(c: RpcConn, name: string, signal?: AbortSignal): Promise<Value | undefined> {
	let p = described.get(c);
	if (!p) {
		p = describe(c, signal);
		described.set(c, p);
		p.catch(() => described.delete(c)); // try again next time
	}
	const all = await p;
	return isDescription(all) ? all[name] : undefined;
}

/** Same canonical encoding? Helper function for tests. */
export function sameValue(a: Value, b: Value): boolean {
	const x = encodeValue(a);
	const y = encodeValue(b);
	return x.length === y.length && x.every((v, i) => v === y[i]);
}

function waitSlot(c: RpcConn, signal: AbortSignal | undefined, aborted: () => unknown): Promise<void> {
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			const i = c.waiters.indexOf(wake);
			if (i >= 0) c.waiters.splice(i, 1);
			reject(aborted());
		};
		const wake = () => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		};
		if (signal?.aborted) return reject(aborted()); // already cancelled before
		c.waiters.push(wake);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
