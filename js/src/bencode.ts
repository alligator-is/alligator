/**
 * Bencoding (BEP 3) for the packets of the Mainline DHT (SPEC 2.5): integers, byte strings, lists
 * and dictionaries. Whoever sends such a packet is a stranger, so reading has limits: at most
 * `BENCODE_MAX` bytes, `BENCODE_DEPTH` levels, integers up to ±(2^53 − 1) and every number in its
 * only form. Same in Go (`bencode.go`) and Rust (`bencode.rs`), checked with vectors/mainline.json.
 */
import { alligatorError } from "./errors.ts";

/** A value; the keys of a dictionary are bytes too, here as text with one character per byte. */
export type Bencode = number | Uint8Array | Bencode[] | Map<string, Bencode>;

/** Longest input when reading: the size of the largest packet that counts. */
export const BENCODE_MAX = 1500;
/** So many lists and dictionaries inside each other at most. */
export const BENCODE_DEPTH = 8;

/** Byte string as text with one character per byte, as in the keys of a dictionary. */
export const byteText = (b: Uint8Array): string => String.fromCharCode(...b);
const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Encodes a value; the keys of a dictionary go out sorted by their bytes. */
export function encodeBencode(v: Bencode): Uint8Array {
	const parts: Uint8Array[] = [];
	const text = (s: string) => parts.push(bytesOf(s));
	const write = (x: Bencode): void => {
		if (typeof x === "number") text(`i${x}e`);
		else if (x instanceof Uint8Array) {
			text(`${x.length}:`);
			parts.push(x);
		} else if (Array.isArray(x)) {
			text("l");
			x.forEach(write);
			text("e");
		} else {
			text("d");
			for (const k of [...x.keys()].sort()) {
				text(`${k.length}:${k}`);
				write(x.get(k)!);
			}
			text("e");
		}
	};
	write(v);
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

/**
 * Reads exactly one value; fails with the code `bencode` for anything else. The keys of a
 * dictionary may come in any order, because some programs do not sort them, but none twice.
 */
export function decodeBencode(b: Uint8Array): Bencode {
	const bad = () => alligatorError("bencode", "invalid bencoding");
	if (b.length > BENCODE_MAX) throw bad();
	let at = 0;
	/** The digits up to `end`, at most 16, without a zero in front; the place after `end`. */
	const digits = (end: number): number => {
		const from = at;
		while (at < b.length && b[at]! >= 0x30 && b[at]! <= 0x39) at++;
		const n = at - from;
		if (n === 0 || n > 16 || (n > 1 && b[from] === 0x30) || b[at] !== end) throw bad();
		const value = Number(byteText(b.subarray(from, at++)));
		if (!Number.isSafeInteger(value)) throw bad();
		return value;
	};
	const string = (): Uint8Array => {
		const n = digits(0x3a);
		if (n > b.length - at) throw bad();
		return b.slice(at, (at += n));
	};
	const read = (depth: number): Bencode => {
		const c = b[at];
		if (c === undefined) throw bad();
		if (c === 0x69) {
			at++;
			const minus = b[at] === 0x2d;
			if (minus) at++;
			const n = digits(0x65);
			if (minus && n === 0) throw bad();
			return minus ? -n : n;
		}
		if (c !== 0x6c && c !== 0x64) return string();
		if (depth === BENCODE_DEPTH) throw bad();
		at++;
		const list: Bencode[] = [];
		const map = new Map<string, Bencode>();
		while (b[at] !== 0x65) {
			if (c === 0x6c) list.push(read(depth + 1));
			else {
				const k = byteText(string());
				if (map.has(k)) throw bad();
				map.set(k, read(depth + 1));
			}
		}
		at++;
		return c === 0x6c ? list : map;
	};
	const v = read(0);
	if (at !== b.length) throw bad();
	return v;
}
