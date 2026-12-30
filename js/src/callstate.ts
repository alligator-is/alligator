/**
 * State machine of a call (SPEC 6.2, 6.3, Appendix E) as a pure function: state and
 * event yield the new state, the frames to send and a notification to the
 * application. It knows neither connection nor promises; rpc.ts uses it.
 */
import type { Value } from "./cbor.ts";
import type { Frame } from "./frames.ts";
import { KIND } from "./manifest.ts";

/** Error codes (SPEC 6.4). */
export const CODE = { badRequest: 400, forbidden: 403, notFound: 404, tooMany: 429, goingAway: 421, canceled: 499, internal: 500, connectionLost: 502, unreachable: 503, timeout: 504 } as const;
/** Error codes from this one on are free for applications; 400–599 belong to the protocol (SPEC 6.4). */
export const FIRST_APP_ERROR_CODE = 1000;

/** May the code be sent? 400–599 except 502, or from 1000. */
export function sendableCode(code: number): boolean {
	return (code >= 400 && code <= 599 && code !== CODE.connectionLost) || code >= FIRST_APP_ERROR_CODE;
}

/** Received codes: disallowed ones count as 500. */
export function receivedCode(code: number): number {
	return sendableCode(code) ? code : CODE.internal;
}

/** Initial window of each stream direction (SPEC 6.3). */
export const STREAM_WINDOW = 16;
/** After this many processed items the receiver grants new credits. */
export const STREAM_REFILL = 8;

/** States per Appendix E; `aborting` exists only at the caller, where `closed` means: ID free. */
export type CallPhase = "open" | "input_closed" | "aborting" | "closed";

/** State of a call on one side: role, kind, ID, phase and the credits in both directions. */
export type CallState = {
	readonly callee: boolean;
	/** Bit field from SPEC 6: 1 = input, 2 = output. */
	readonly kind: number;
	readonly id: number;
	readonly phase: CallPhase;
	/** Credits for sending ITEMs. */
	readonly out: number;
	/** ITEMs that may still be received. */
	readonly in: number;
	/** processed ITEMs since the last CREDIT */
	readonly used: number;
};

/**
 * Events of a call: the application sends an item or closes the input, frames are received
 * (`ITEM`, `CREDIT`, `DONE`, `ERROR`), the caller cancels, the application has processed a
 * received item (`consumed`), the receiver of a fast stream lets `n` more items come at once
 * (`widen`, 5.7), the connection ends, or the handler returns a result (`finish`) or fails (`fail`).
 */
export type CallEvent =
	| { type: "send_item"; value: Value }
	| { type: "send_done" }
	| { type: "recv_item"; value: Value }
	| { type: "recv_credit"; n: number }
	| { type: "recv_done"; value?: Value }
	| { type: "recv_error"; code: number }
	| { type: "cancel" }
	| { type: "consumed" }
	| { type: "widen"; n: number }
	| { type: "conn_lost" }
	| { type: "finish"; value?: Value }
	| { type: "fail"; code: number };

/** Notification to the application; `cancel` = abort the handler. */
export type AppEvent =
	| { type: "item"; value: Value }
	| { type: "result"; value: Value | undefined }
	| { type: "error"; code: number }
	| { type: "cancel" }
	| { type: "input_done" };

/**
 * Result of a step: the frames to send, an optional notification to the application and
 * a local refusal.
 */
export type CallStep = {
	send: Frame[];
	app?: AppEvent;
	/** blocked = no credit (SPEC 6.3), invalid = not allowed in this state or for this kind */
	local?: "blocked" | "invalid";
};

/** Creates a call in state `open` with the initial windows. */
export function newCallState(callee: boolean, kind: number, id: number): CallState {
	let sends = (kind & KIND.input) !== 0; // caller's point of view
	let recvs = (kind & KIND.output) !== 0;
	if (callee) [sends, recvs] = [recvs, sends];
	return { callee, kind, id, phase: "open", out: sends ? STREAM_WINDOW : 0, in: recvs ? STREAM_WINDOW : 0, used: 0 };
}

/** Is the call still running (`open` or `input_closed`)? */
export function callActive(s: CallState): boolean {
	return s.phase === "open" || s.phase === "input_closed";
}

const addCredit = (a: number, n: number) => Math.min(Number.MAX_SAFE_INTEGER, a + n);

/** Applies an event (Appendix E). */
export function stepCall(s: CallState, e: CallEvent): [CallState, CallStep] {
	return s.callee ? stepCallee(s, e) : stepCaller(s, e);
}

function stepCaller(s: CallState, e: CallEvent): [CallState, CallStep] {
	const input = (s.kind & KIND.input) !== 0;
	const output = (s.kind & KIND.output) !== 0;
	const active = callActive(s);
	const none: CallStep = { send: [] };
	switch (e.type) {
		case "send_item":
			if (s.phase !== "open" || !input) return [s, { send: [], local: "invalid" }];
			if (s.out === 0) return [s, { send: [], local: "blocked" }];
			return [{ ...s, out: s.out - 1 }, { send: [{ type: "item", id: s.id, value: e.value }] }];
		case "send_done":
			if (s.phase !== "open" || !input) return [s, { send: [], local: "invalid" }];
			return [{ ...s, phase: "input_closed" }, { send: [{ type: "done", id: s.id }] }];
		case "recv_item":
			if (!active) return [s, none]; // ABORTING or CLOSED: discard
			if (!output || s.in === 0) {
				return [{ ...s, phase: "aborting" }, { send: [{ type: "error", id: s.id, code: CODE.badRequest }], app: { type: "error", code: CODE.badRequest } }];
			}
			return [{ ...s, in: s.in - 1 }, { send: [], app: { type: "item", value: e.value } }];
		case "recv_credit":
			return [s.phase === "open" && input ? { ...s, out: addCredit(s.out, e.n) } : s, none];
		case "recv_done":
		case "recv_error": {
			const app: AppEvent | undefined = !active ? undefined : e.type === "recv_done" ? { type: "result", value: e.value } : { type: "error", code: receivedCode(e.code) };
			return [{ ...s, phase: "closed" }, app ? { send: [], app } : none]; // ID free, also from ABORTING
		}
		case "cancel":
			if (!active) return [s, none];
			return [{ ...s, phase: "aborting" }, { send: [{ type: "error", id: s.id, code: CODE.canceled }] }];
		case "consumed":
			return active && output ? consumed(s) : [s, none];
		case "widen":
			return active && output ? grant(s, e.n) : [s, none];
		case "conn_lost":
			return [{ ...s, phase: "closed" }, active ? { send: [], app: { type: "error", code: CODE.connectionLost } } : none];
		default:
			return [s, { send: [], local: "invalid" }];
	}
}

/** Is the own direction open for items (6.2), credits aside? */
export const maySendItem = (s: CallState): boolean => (s.callee ? callActive(s) && (s.kind & KIND.output) !== 0 : s.phase === "open" && (s.kind & KIND.input) !== 0);

function stepCallee(s: CallState, e: CallEvent): [CallState, CallStep] {
	const input = (s.kind & KIND.input) !== 0;
	const output = (s.kind & KIND.output) !== 0;
	const active = callActive(s);
	const none: CallStep = { send: [] };
	switch (e.type) {
		case "recv_item":
			if (!active) return [s, none];
			if (!input || s.phase === "input_closed" || s.in === 0) {
				return [{ ...s, phase: "closed" }, { send: [{ type: "error", id: s.id, code: CODE.badRequest }], app: { type: "cancel" } }];
			}
			return [{ ...s, in: s.in - 1 }, { send: [], app: { type: "item", value: e.value } }];
		case "recv_done":
			if (s.phase !== "open" || !input) return [s, none];
			return [{ ...s, phase: "input_closed" }, { send: [], app: { type: "input_done" } }];
		case "recv_credit":
			return [active && output ? { ...s, out: addCredit(s.out, e.n) } : s, none];
		case "recv_error":
			if (!active) return [s, none];
			return [{ ...s, phase: "closed" }, { send: [{ type: "error", id: s.id, code: CODE.canceled }], app: { type: "cancel" } }];
		case "send_item":
			if (!active || !output) return [s, { send: [], local: "invalid" }];
			if (s.out === 0) return [s, { send: [], local: "blocked" }];
			return [{ ...s, out: s.out - 1 }, { send: [{ type: "item", id: s.id, value: e.value }] }];
		case "finish":
			if (!active) return [s, { send: [], local: "invalid" }];
			return [{ ...s, phase: "closed" }, { send: [{ type: "done", id: s.id, result: e.value ?? null }] }];
		case "fail":
			if (!active) return [s, { send: [], local: "invalid" }];
			return [{ ...s, phase: "closed" }, { send: [{ type: "error", id: s.id, code: sendableCode(e.code) ? e.code : CODE.internal }] }];
		case "consumed":
			return s.phase === "open" && input ? consumed(s) : [s, none];
		case "widen":
			return s.phase === "open" && input ? grant(s, e.n) : [s, none];
		case "conn_lost":
			return [{ ...s, phase: "closed" }, active ? { send: [], app: { type: "cancel" } } : none];
		default:
			return [s, { send: [], local: "invalid" }];
	}
}

/** Counts processed ITEMs and grants new credits after STREAM_REFILL (SPEC 6.3). */
function consumed(s: CallState): [CallState, CallStep] {
	if (s.used + 1 < STREAM_REFILL) return [{ ...s, used: s.used + 1 }, { send: [] }];
	return grant({ ...s, used: 0 }, STREAM_REFILL);
}

const grant = (s: CallState, n: number): [CallState, CallStep] => [{ ...s, in: addCredit(s.in, n) }, { send: [{ type: "credit", id: s.id, n }] }];
