/** Bundling and padding of the data phase (SPEC 5 and 5.3). */
import { concatBytes } from "./bytes.ts";
import { encodeFrames } from "./frames.ts";
import { MAX_PLAINTEXT } from "./transport.ts";

/** Smallest target size in metadata level 1. */
export const MIN_PADDED_SIZE = 64;

const bitLen = (n: number) => (n === 0 ? 0 : 32 - Math.clz32(n));

/** Rounds n up per Padmé (SPEC 5.3). For n < 2, n stays unchanged. */
export function padme(n: number): number {
	if (n < 2) return n;
	const e = bitLen(n) - 1; // floor(log2 n)
	const s = bitLen(e); // floor(log2 E) + 1
	const m = 2 ** (e - s) - 1;
	return Math.floor((n + m) / (m + 1)) * (m + 1);
}

/** Target size Z for L bytes of frames: min(65519, max(64, Padmé(L + 3))). */
export function padTarget(l: number): number {
	return Math.min(MAX_PLAINTEXT, Math.max(MIN_PADDED_SIZE, padme(l + 3)));
}

const bstrHeaderLen = (k: number) => (k < 24 ? 1 : k < 256 ? 2 : 3);

/** A PAD frame that is exactly d bytes long when encoded. */
function onePad(d: number): Uint8Array | undefined {
	for (let h = 1; h <= 3; h++) {
		const k = d - 2 - h;
		if (k >= 0 && bstrHeaderLen(k) === h) return encodeFrames([{ type: "pad", bytes: new Uint8Array(k) }]);
	}
	return undefined;
}

/**
 * PAD frames with exactly d bytes together (d ≥ 3). If a single one does not fit exactly
 * (d = 27 or 260), an empty PAD (3 bytes) comes first, then one with d − 3.
 */
export function padFrames(d: number): Uint8Array {
	return onePad(d) ?? concatBytes(onePad(3)!, onePad(d - 3)!);
}

/** Pads a message according to the metadata level; if fewer than 3 bytes are missing, it stays as it is. */
export function padMessage(msg: Uint8Array, level: number): Uint8Array {
	if (level === 0) return msg;
	const d = padTarget(msg.length) - msg.length;
	return d < 3 ? msg : concatBytes(msg, padFrames(d));
}

/** Combines encoded frames in order into messages of at most 65519 bytes. */
export function bundle(frames: Uint8Array[]): Uint8Array[] {
	const out: Uint8Array[] = [];
	let cur: Uint8Array[] = [];
	let len = 0;
	for (const f of frames) {
		if (len > 0 && len + f.length > MAX_PLAINTEXT) {
			out.push(concatBytes(...cur));
			cur = [];
			len = 0;
		}
		cur.push(f);
		len += f.length;
	}
	if (len > 0) out.push(concatBytes(...cur));
	return out;
}
