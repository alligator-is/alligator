/**
 * The incoming side of a connection (SPEC 6): read loop, frames, incoming calls and NOTIFY,
 * and the handlers that answer them.
 */
import { checkSchema, schemaMessage } from "./schema.ts";
import { describeLang, descriptionsIn } from "./describe-text.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import type { Value } from "./cbor.ts";
import { isAlligatorError, alligatorError } from "./errors.ts";
import { queueOf, tellsFast } from "./fast-queue.ts";
import { isFast, onFast, tellFast, widen } from "./fast.ts";
import { onCredit } from "./fast-pace.ts";
import { FIRST_APP_METHOD_ID, KIND, METHOD } from "./manifest.ts";
import { MAX_PLAINTEXT, recv } from "./secure.ts";
import { callActive, CODE, newCallState, sendableCode, type CallEvent } from "./callstate.ts";
import { type RpcConn, closeRpc } from "./rpc.ts";
import { noNode } from "./call-node.ts";
import { callError, isCallError, type Call, type ServiceMethod } from "./rpc-service.ts";
import { sendFrame } from "./outbox.ts";
import { type CallEntry, stepEntry } from "./rpc-calls.ts";
import { type Stream, streamSend, items } from "./stream.ts";
import { onGoaway, readingRests, refuseHopeless } from "./goaway.ts";
import { holdCall, holdFrame } from "./waiting.ts";
import { rightNow, watchRight } from "./rpc-rights.ts";
import { inviteFrom, guestFrom, runsUnadmitted, countsAsLoad, isFreeName, checkAdmission, rightTo, mayFetch, BUSY_TEXT, inviteAnswer, tokenAnswer, presentAnswer, lookupHandler, revocationsAnswer, auditCall, auditConn } from "./rpc-access.ts";


/** Does the ID belong to the own calls? Initiator odd, responder even (SPEC 6.1). */
function ownId(c: RpcConn, id: number): boolean {
	return (id % 2 === 1) === c.sc.initiator;
}

export async function readLoop(c: RpcConn): Promise<void> {
	try {
		for (;;) {
			const msg = await recv(c.sc);
			c.setLive(); // lift the send lock (B7)
			c.last = Date.now();
			c.lastRecv = c.last;
			for (const f of decodeFrames(msg))
				if (!handleFrame(c, f)) {
					auditConn(c, "conn", "protocol");
					return;
				}
			// Byte budgets (SPEC 6.5): do not read further until the application has taken items and the
			// peer what waits for it. The transport pauses the socket as soon as its own buffer is full.
			while (readingRests(c)) await new Promise<void>((r) => (c.readWaiter = r));
			if (c.closed) return;
		}
	} catch (e) {
		// End of connection or connection error (SPEC 5.1). Only protocol errors go into the
		// audit log: length 0 or decryption (transport), frames (protocol).
		if (isAlligatorError(e, "connection")) auditConn(c, "conn", "transport");
		// Socket errors of the system (EPIPE, ECONNRESET, also with a string code) are the end of the
		// connection, not a protocol error (as in Go and Rust)
		else if (isAlligatorError(e) && e.code !== "closed" && !("syscall" in e)) auditConn(c, "conn", "protocol");
	} finally {
		closeRpc(c);
	}
}

/** false = connection error. */
export function handleFrame(c: RpcConn, f: Frame): boolean {
	let ev: CallEvent;
	switch (f.type) {
		case "call":
			return handleCall(c, f.id, f.method, f.args);
		case "item":
			ev = { type: "recv_item", value: f.value };
			break;
		case "done":
			ev = { type: "recv_done", value: f.result };
			break;
		case "error":
			ev = { type: "recv_error", code: f.code };
			break;
		case "credit":
			ev = { type: "recv_credit", n: f.n };
			break;
		case "notify":
			handleNotify(c, f.method, f.args);
			return true;
		default:
			return true; // PAD: ignore
	}
	const own = ownId(c, f.id);
	if (!own && holdFrame(c, f)) return true;
	if (own && (f.type === "done" || f.type === "error")) c.answered = true;
	const e = own ? c.out.get(f.id) : c.in.get(f.id);
	if (e && f.type === "credit") onCredit(c, e, f.n);
	// Items of the input stream against `input` from $describe (7.2): the first violation ends
	// the call with 400, the handler is cancelled
	if (e && f.type === "item" && e.input !== undefined && callActive(e.st)) {
		const bad = checkSchema(e.input, f.value);
		if (bad) {
			stepEntry(c, e, { type: "fail", code: CODE.badRequest }, schemaMessage(bad, "input"));
			e.ac?.abort();
			return true;
		}
	}
	if (e) stepEntry(c, e, ev, f.type === "error" ? f.message : undefined); // unknown ID: ignore (SPEC 6.2)
	return true;
}

/** `$describe` (7.2): one text at each place, in the language the caller names. */
function describeAnswer(c: RpcConn, args: Value[]): Value {
	const lang = describeLang(args);
	if (lang === undefined) throw callError(CODE.badRequest);
	return descriptionsIn(c.service.describe, lang);
}

export function handleCall(c: RpcConn, id: number, method: number, args: Value[]): boolean {
	if (ownId(c, id) || c.in.has(id) || c.pending.some((p) => p.id === id)) return false; // wrong parity or ID active (SPEC 5.1)
	if (c.goawaySent !== undefined) {
		sendFrame(c, { type: "error", id, code: CODE.goingAway }); // not run: may go elsewhere (VM11)
		return true;
	}
	if (c.in.size + c.notes.size + c.pending.length >= c.maxInbound) {
		sendFrame(c, { type: "error", id, code: CODE.tooMany });
		return true;
	}
	checkAdmission(c);
	// Closed mode (8.10): until admission only $present, and $token for a peer that may see the token;
	// in both modes CALLs wait until the tokens from the HELLO are loaded (8.7).
	// $ping is always answered, also before admission, without rights (SPEC 4, LB2)
	const early = (method === METHOD.token && mayFetch(c, args)) || method === METHOD.present || method === METHOD.ping || method === METHOD.invite || (method === METHOD.revocations && c.lapsed === true);
	// a relay with guests answers them without admission, once their tokens are loaded (RF2)
	const guest = guestFrom(c, method);
	const open = c.admitted || runsUnadmitted(c, method);
	if (c.refused && !open && !early) {
		sendFrame(c, { type: "error", id, code: CODE.forbidden });
		return true;
	}
	if ((!open || c.helloLoading) && !early) {
		holdCall(c, id, method, args);
		refuseHopeless(c);
		return true;
	}
	let m: ServiceMethod | undefined;
	if (method === METHOD.manifest) m = { name: "$manifest", id: method, handler: () => c.service.manifestBytes };
	else if (method === METHOD.describe) m = { name: "$describe", id: method, handler: (call) => describeAnswer(c, call.args) };
	else if (method === METHOD.token) m = { name: "$token", id: method, handler: (call) => tokenAnswer(c, call.args) };
	else if (method === METHOD.present) m = { name: "$present", id: method, handler: (call) => presentAnswer(c, call.args) };
	else if (method === METHOD.ping) m = { name: "$ping", id: method, handler: () => null };
	else if (method === METHOD.revocations && c.revocations) m = { name: "$revocations", id: method, kind: KIND.output, stream: (call, _in, out) => revocationsAnswer(c, call.args, out) };
	else if (method === METHOD.lookup && c.lookup) m = { name: "$lookup", id: method, handler: (call) => lookupHandler(c, call.args) };
	else if (method === METHOD.invite && c.invite && c.peer && inviteFrom(c) !== undefined) m = { name: "$invite", id: method, handler: (call, signal) => inviteAnswer(c, call.args, signal) };
	else m = c.service.handlers.get(method);
	if (!m) {
		sendFrame(c, { type: "error", id, code: CODE.notFound });
		return true;
	}
	if ((method < FIRST_APP_METHOD_ID && method !== METHOD.describe && method !== METHOD.token && method !== METHOD.present && method !== METHOD.revocations && method !== METHOD.lookup && method !== METHOD.invite && args.length !== 0) || m.kind === KIND.notify) {
		sendFrame(c, { type: "error", id, code: CODE.badRequest }); // CALL to kind 4: 400 (SPEC 6.2)
		return true;
	}
	const right = rightNow(c, m, args);
	if (right === "busy") {
		auditConn(c, "busy", m.name);
		sendFrame(c, { type: "error", id, code: CODE.tooMany, message: BUSY_TEXT }); // SPEC 8.5: the check took too long
		return true;
	}
	if (right === "deny" && guest === undefined) {
		auditConn(c, "forbidden", m.name);
		sendFrame(c, { type: "error", id, code: CODE.forbidden }); // SPEC 8.5
		return true;
	}
	// Arguments against the schema from $describe (7.2, 9.3), only after authorization
	const schema = m.describe?.["args"];
	const bad = schema === undefined ? undefined : checkSchema(schema, args);
	if (bad) {
		sendFrame(c, { type: "error", id, code: CODE.badRequest, message: schemaMessage(bad) });
		return true;
	}
	auditCall(c, m.name);
	const e: CallEntry = { id, method, callee: true, st: newCallState(true, m.kind ?? KIND.call, id), items: [], sizes: [], held: 0, inDone: false, waiters: [], ac: new AbortController(), input: m.describe?.["input"], ...(m.quiet ? { quiet: true } : {}), ...(countsAsLoad(m.name) ? { load: true } : {}), ...(isFast(m) ? { fast: true, queue: queueOf(m) } : {}) };
	if (c.checkOutput) {
		e.itemSchema = m.describe?.["item"];
		e.resultSchema = m.describe?.["result"];
	}
	// Maximum duration (LB3): timeoutS of the method, otherwise the default of the node for
	// calls; streams may run long (watch, terminal). Blocked sending (LB4): only with
	// timeoutS of the method, since a reader may pause (video, download).
	const call: Call = { peer: c.peer, method: m.name, args, conn: c, get node() { return noNode(); }, ...(right === "allow" ? {} : { guest }) };
	const own = timeoutOf(m);
	const limit = own ?? c.handlerTimeoutMs;
	if (right === "allow") watchRight(c, e, m, args, limit);
	e.sendTimeoutMs = own ?? 0;
	c.in.set(id, e);
	if (e.fast && tellsFast(m)) tellFast(c);
	widen(c, e);
	if (limit > 0 && (own !== undefined || !m.stream)) {
		const t = setTimeout(() => {
			stepEntry(c, e, { type: "fail", code: CODE.timeout }); // too long: ERROR 504 (SPEC 4)
			e.ac!.abort();
		}, limit);
		t.unref?.();
		e.ac!.signal.addEventListener("abort", () => clearTimeout(t), { once: true });
		void runHandler(c, e, m, call).finally(() => clearTimeout(t));
	} else void runHandler(c, e, m, call);
	return true;
}

/** `timeoutS` from the description of a method in ms (SPEC 4, 7.2); 0 = none; undefined = not given. */
function timeoutOf(m: ServiceMethod): number | undefined {
	const t = m.describe?.["timeoutS"];
	return typeof t === "number" || typeof t === "bigint" ? Number(t) * 1000 : undefined;
}

async function runHandler(c: RpcConn, e: CallEntry, m: ServiceMethod, call: Call): Promise<void> {
	const signal = e.ac!.signal;
	let result: Value | undefined;
	let error: unknown;
	try {
		if (m.stream) {
			const s: Stream = { conn: c, entry: e };
			call.stream = s;
			const input = (m.kind ?? KIND.call) & KIND.input ? items(s, signal) : noItems();
			result = await m.stream(call, input, (v) => streamSend(s, v, signal), signal);
		} else {
			result = await m.handler!(call, signal);
		}
	} catch (err) {
		error = err;
	}
	if (e.outFault) error = e.outFault; // an item was wrong: the call ends with 500
	else if (error === undefined && e.resultSchema !== undefined) {
		const bad = checkSchema(e.resultSchema, result ?? null);
		if (bad) error = alligatorError("schema", schemaMessage(bad, "result"));
	}
	if (error === undefined) {
		try {
			const b = encodeFrames([{ type: "done", id: e.id, result: result ?? null }]);
			if (b.length <= MAX_PLAINTEXT) {
				stepEntry(c, e, { type: "finish", value: result ?? null }, undefined, b); // after cancellation: discarded
				return;
			}
		} catch {
			// not encodable → 500
		}
		error = new Error("result not encodable");
	}
	let code: number = CODE.internal; // no details to the outside (9.3)
	let message: string | undefined;
	if (isCallError(error) && sendableCode(error.callCode)) {
		code = error.callCode;
		message = error.callMessage || undefined;
	} else if (callActive(e.st)) {
		reportHandlerError(c, m.name, error); // only goes out as 500
	}
	stepEntry(c, e, { type: "fail", code }, message); // after cancellation: discarded
}

/**
 * Starts the handler of a method with kind 4. Everything else is silently discarded:
 * unknown method, kind ≠ 4, above the limit of open calls (SPEC 6.2, 6.5).
 */
function handleNotify(c: RpcConn, method: number, args: Value[]): void {
	if (method === METHOD.goaway) return onGoaway(c, args); // protocol: always, also before admission
	if (method === METHOD.fast) {
		if (onFast(c, args)) for (const e of c.out.values()) widen(c, e); // those that did not wait for it
		return;
	}
	if (c.goawaySent !== undefined) return; // after the own $goaway nothing more runs (VM11)
	const m = c.service.handlers.get(method);
	if (!m?.handler || m.kind !== KIND.notify || c.in.size + c.notes.size >= c.maxInbound) return;
	checkAdmission(c);
	if (!c.admitted) return; // before admission: silently discard (8.10)
	// node.nat.* without a right also as NOTIFY (12.2, 12.4; finding in 4b.6)
	const right = isFreeName(m.name) ? "allow" : rightTo(c, m, args);
	if (right !== "allow") {
		auditConn(c, right === "busy" ? "busy" : "forbidden", m.name); // silently discard, but log (8.5, 9.3)
		return;
	}
	const schema = m.describe?.["args"];
	if (schema !== undefined && checkSchema(schema, args)) return; // wrong arguments: silently discard (6.2, 9.3)
	auditCall(c, m.name);
	if (isFast(m)) tellFast(c);
	const ac = new AbortController();
	c.notes.add(ac);
	const limit = timeoutOf(m) ?? c.handlerTimeoutMs;
	// too long (SPEC 4): cancelled, only the hook hears of it; the slot is free again
	const t =
		limit > 0
			? setTimeout(() => {
					reportHandlerError(c, m.name, callError(CODE.timeout));
					ac.abort();
					c.notes.delete(ac);
				}, limit)
			: undefined;
	t?.unref?.();
	void (async () => {
		try {
			await m.handler!({ peer: c.peer, method: m.name, args, conn: c, get node() { return noNode(); } }, ac.signal);
		} catch (err) {
			if (!ac.signal.aborted) reportHandlerError(c, m.name, err); // never send (SPEC 6.2)
		} finally {
			clearTimeout(t);
			c.notes.delete(ac);
		}
	})();
}

/** Calls `onHandlerError`; an error in the hook itself is swallowed. */
function reportHandlerError(c: RpcConn, method: string, error: unknown): void {
	try {
		c.onHandlerError?.(method, error);
	} catch {
		// the hook must not disturb the connection
	}
}

/** Input without items (handler with kind 2). */
async function* noItems(): AsyncGenerator<Value, void, undefined> {}
