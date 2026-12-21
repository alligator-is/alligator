/**
 * Zustandsautomat eines Aufrufs (SPEC 6.2, 6.3, Anhang E) als reine Funktion: Zustand und
 * Ereignis ergeben den neuen Zustand, die zu sendenden Frames und eine Meldung an die
 * Anwendung. Er kennt weder Verbindung noch Promises; rpc.ts setzt ihn ein.
 */
import type { Value } from "./cbor.ts";
import type { Frame } from "./frames.ts";
import { KIND } from "./manifest.ts";

/** Fehlercodes (SPEC 6.4). */
export const CODE = { badRequest: 400, forbidden: 403, notFound: 404, tooMany: 429, canceled: 499, internal: 500, connectionLost: 502, unreachable: 503 } as const;
export const FIRST_APP_ERROR_CODE = 1000;

/** Darf der Code gesendet werden? 400–599 außer 502, oder ab 1000. */
export function sendableCode(code: number): boolean {
	return (code >= 400 && code <= 599 && code !== CODE.connectionLost) || code >= FIRST_APP_ERROR_CODE;
}

/** Empfangene Codes: nicht erlaubte gelten als 500. */
export function receivedCode(code: number): number {
	return sendableCode(code) ? code : CODE.internal;
}

/** Startfenster jeder Stream-Richtung (SPEC 6.3). */
export const STREAM_WINDOW = 16;
/** Nach so vielen verarbeiteten Items vergibt der Empfänger neue Credits. */
export const STREAM_REFILL = 8;

/** Zustände nach Anhang E; `aborting` gibt es nur beim Aufrufer, `closed` heißt dort: ID frei. */
export type CallPhase = "open" | "input_closed" | "aborting" | "closed";

export type CallState = {
	readonly callee: boolean;
	/** Bitfeld aus SPEC 6: 1 = input, 2 = output. */
	readonly kind: number;
	readonly id: number;
	readonly phase: CallPhase;
	/** Credits zum Senden von ITEMs. */
	readonly out: number;
	/** ITEMs, die noch empfangen werden dürfen. */
	readonly in: number;
	/** verarbeitete ITEMs seit dem letzten CREDIT */
	readonly used: number;
};

export type CallEvent =
	| { type: "send_item"; value: Value }
	| { type: "send_done" }
	| { type: "recv_item"; value: Value }
	| { type: "recv_credit"; n: number }
	| { type: "recv_done"; value?: Value }
	| { type: "recv_error"; code: number }
	| { type: "cancel" }
	| { type: "consumed" }
	| { type: "conn_lost" }
	| { type: "finish"; value?: Value }
	| { type: "fail"; code: number };

/** Meldung an die Anwendung; `cancel` = Handler abbrechen. */
export type AppEvent =
	| { type: "item"; value: Value }
	| { type: "result"; value: Value | undefined }
	| { type: "error"; code: number }
	| { type: "cancel" }
	| { type: "input_done" };

export type CallStep = {
	send: Frame[];
	app?: AppEvent;
	/** blocked = kein Credit (SPEC 6.3), invalid = in diesem Zustand oder bei diesem kind nicht erlaubt */
	local?: "blocked" | "invalid";
};

/** Legt einen Aufruf im Zustand `open` mit den Startfenstern an. */
export function newCallState(callee: boolean, kind: number, id: number): CallState {
	let sends = (kind & KIND.input) !== 0; // Sicht des Aufrufers
	let recvs = (kind & KIND.output) !== 0;
	if (callee) [sends, recvs] = [recvs, sends];
	return { callee, kind, id, phase: "open", out: sends ? STREAM_WINDOW : 0, in: recvs ? STREAM_WINDOW : 0, used: 0 };
}

/** Läuft der Aufruf noch (`open` oder `input_closed`)? */
export function callActive(s: CallState): boolean {
	return s.phase === "open" || s.phase === "input_closed";
}

const addCredit = (a: number, n: number) => Math.min(Number.MAX_SAFE_INTEGER, a + n);

/** Wendet ein Ereignis an (Anhang E). */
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
			if (!active) return [s, none]; // ABBRUCH oder ZU: verwerfen
			if (!output || s.in === 0) {
				return [{ ...s, phase: "aborting" }, { send: [{ type: "error", id: s.id, code: CODE.badRequest }], app: { type: "error", code: CODE.badRequest } }];
			}
			return [{ ...s, in: s.in - 1 }, { send: [], app: { type: "item", value: e.value } }];
		case "recv_credit":
			return [s.phase === "open" && input ? { ...s, out: addCredit(s.out, e.n) } : s, none];
		case "recv_done":
		case "recv_error": {
			const app: AppEvent | undefined = !active ? undefined : e.type === "recv_done" ? { type: "result", value: e.value } : { type: "error", code: receivedCode(e.code) };
			return [{ ...s, phase: "closed" }, app ? { send: [], app } : none]; // ID frei, auch aus ABBRUCH
		}
		case "cancel":
			if (!active) return [s, none];
			return [{ ...s, phase: "aborting" }, { send: [{ type: "error", id: s.id, code: CODE.canceled }] }];
		case "consumed":
			return active && output ? consumed(s) : [s, none];
		case "conn_lost":
			return [{ ...s, phase: "closed" }, active ? { send: [], app: { type: "error", code: CODE.connectionLost } } : none];
		default:
			return [s, { send: [], local: "invalid" }];
	}
}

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
		case "conn_lost":
			return [{ ...s, phase: "closed" }, active ? { send: [], app: { type: "cancel" } } : none];
		default:
			return [s, { send: [], local: "invalid" }];
	}
}

/** Zählt verarbeitete ITEMs und vergibt nach STREAM_REFILL neue Credits (SPEC 6.3). */
function consumed(s: CallState): [CallState, CallStep] {
	if (s.used + 1 < STREAM_REFILL) return [{ ...s, used: s.used + 1 }, { send: [] }];
	return [{ ...s, used: 0, in: addCredit(s.in, STREAM_REFILL) }, { send: [{ type: "credit", id: s.id, n: STREAM_REFILL }] }];
}
