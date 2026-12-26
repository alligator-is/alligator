/** Frames of the data phase (SPEC 6.1, Appendix C) as a CBOR sequence. */
import { concatBytes, utf8Length } from "./bytes.ts";
import { decodeSequence, encodeValue, isUint, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";

/** A frame of the data phase (SPEC 6.1), one variant per frame type. */
export type Frame =
	| { type: "notify"; method: number; args: Value[] }
	| { type: "call"; id: number; method: number; args: Value[] }
	| { type: "item"; id: number; value: Value }
	/** `result` missing = DONE without result. */
	| { type: "done"; id: number; result?: Value }
	| { type: "error"; id: number; code: number; message?: string }
	| { type: "credit"; id: number; n: number }
	| { type: "pad"; bytes: Uint8Array };

const TYPES = ["notify", "call", "item", "done", "error", "credit", "pad"] as const;

/** Longest text of an ERROR in bytes; sender and receiver cut off the rest (SPEC 6.4). */
const MESSAGE_MAX = 1024;

/** Truncates a text to at most max bytes of UTF-8, at a character boundary (SPEC 6.4). */
export function truncateUtf8(s: string, max: number): string {
	if (utf8Length(s) <= max) return s;
	let out = "";
	let n = 0;
	for (const ch of s) {
		const len = utf8Length(ch);
		if (n + len > max) break;
		out += ch;
		n += len;
	}
	return out;
}
/** CBOR structure of a frame. */
export function frameValue(f: Frame): Value[] {
	switch (f.type) {
		case "notify":
			return [0, f.method, f.args];
		case "call":
			return [1, f.id, f.method, f.args];
		case "item":
			return [2, f.id, f.value];
		case "done":
			return "result" in f && f.result !== undefined ? [3, f.id, f.result] : [3, f.id];
		case "error":
			return f.message !== undefined ? [4, f.id, f.code, truncateUtf8(f.message, MESSAGE_MAX)] : [4, f.id, f.code];
		case "credit":
			return [5, f.id, f.n];
		case "pad":
			return [6, f.bytes];
	}
}

/** Encodes frames as a CBOR sequence (plaintext of a transport message). */
export function encodeFrames(frames: Frame[]): Uint8Array {
	return concatBytes(...frames.map((f) => encodeValue(frameValue(f))));
}

/**
 * Puts another ID into a CALL that was encoded alone with `Number.MAX_SAFE_INTEGER` as its ID, without
 * encoding the arguments again.
 */
export function callWithId(b: Uint8Array, id: number): Uint8Array {
	// array of 4, type 1, then the ID: one byte of head and eight of the number
	return concatBytes(b.subarray(0, 2), encodeValue(id), b.subarray(11));
}

function frameError() {
	return alligatorError("cbor", "frame does not conform to Appendix C");
}

/** id, method, code, n: integer 0 … 2^53 − 1. */
function uint(v: Value | undefined): number {
	if (!isUint(v)) throw frameError();
	return v;
}

function args(v: Value | undefined): Value[] {
	if (!Array.isArray(v)) throw frameError();
	return v;
}

function parseFrame(v: Value): Frame {
	if (!Array.isArray(v) || v.length < 2) throw frameError();
	const type = TYPES[uint(v[0])];
	const len = v.length;
	switch (type) {
		case "notify":
			if (len !== 3) break;
			return { type, method: uint(v[1]), args: args(v[2]) };
		case "call":
			if (len !== 4) break;
			return { type, id: uint(v[1]), method: uint(v[2]), args: args(v[3]) };
		case "item":
			if (len !== 3) break;
			return { type, id: uint(v[1]), value: v[2]! };
		case "done":
			if (len > 3) break;
			return len === 3 ? { type, id: uint(v[1]), result: v[2]! } : { type, id: uint(v[1]) };
		case "error": {
			if (len !== 3 && len !== 4) break;
			const f: Frame = { type, id: uint(v[1]), code: uint(v[2]) };
			if (len === 4) {
				if (typeof v[3] !== "string") break;
				f.message = truncateUtf8(v[3], MESSAGE_MAX);
			}
			return f;
		}
		case "credit":
			if (len !== 3) break;
			return { type, id: uint(v[1]), n: uint(v[2]) };
		case "pad":
			if (len !== 2 || !(v[1] instanceof Uint8Array)) break;
			return { type, bytes: v[1] };
	}
	throw frameError();
}

/** Reads frames and checks them per Appendix C; every error is a connection error (SPEC 5.1). */
export function decodeFrames(b: Uint8Array): Frame[] {
	return decodeSequence(b).map(parseFrame);
}
