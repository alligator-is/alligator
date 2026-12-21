/** Bündelung und Padding der Datenphase (SPEC 5 und 5.3). */
import { concatBytes } from "./bytes.ts";
import { encodeFrames } from "./frames.ts";
import { MAX_PLAINTEXT } from "./transport.ts";

/** Kleinste Zielgröße in Metadaten-Stufe 1. */
export const MIN_PADDED_SIZE = 64;

const bitLen = (n: number) => (n === 0 ? 0 : 32 - Math.clz32(n));

/** Rundet n nach Padmé (SPEC 5.3) auf. Für n < 2 bleibt n unverändert. */
export function padme(n: number): number {
	if (n < 2) return n;
	const e = bitLen(n) - 1; // floor(log2 n)
	const s = bitLen(e); // floor(log2 E) + 1
	const m = 2 ** (e - s) - 1;
	return Math.floor((n + m) / (m + 1)) * (m + 1);
}

/** Zielgröße Z für L Byte Frames: min(65519, max(64, Padmé(L + 3))). */
export function padTarget(l: number): number {
	return Math.min(MAX_PLAINTEXT, Math.max(MIN_PADDED_SIZE, padme(l + 3)));
}

const bstrHeaderLen = (k: number) => (k < 24 ? 1 : k < 256 ? 2 : 3);

/** Ein PAD-Frame, der codiert genau d Byte lang ist. */
function onePad(d: number): Uint8Array | undefined {
	for (let h = 1; h <= 3; h++) {
		const k = d - 2 - h;
		if (k >= 0 && bstrHeaderLen(k) === h) return encodeFrames([{ type: "pad", bytes: new Uint8Array(k) }]);
	}
	return undefined;
}

/**
 * PAD-Frames mit zusammen genau d Byte (d ≥ 3). Passt ein einzelner nicht genau
 * (d = 27 oder 260), kommt zuerst ein leerer PAD (3 Byte), dann einer mit d − 3.
 */
export function padFrames(d: number): Uint8Array {
	return onePad(d) ?? concatBytes(onePad(3)!, onePad(d - 3)!);
}

/** Füllt eine Nachricht nach der Metadaten-Stufe auf; fehlen weniger als 3 Byte, bleibt sie, wie sie ist. */
export function padMessage(msg: Uint8Array, level: number): Uint8Array {
	if (level === 0) return msg;
	const d = padTarget(msg.length) - msg.length;
	return d < 3 ? msg : concatBytes(msg, padFrames(d));
}

/** Fasst codierte Frames der Reihe nach zu Nachrichten mit höchstens 65519 Byte zusammen. */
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
