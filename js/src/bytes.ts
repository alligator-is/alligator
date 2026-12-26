/** Small helper functions for bytes, hex and base32 (RFC 4648, lowercase, without padding). */

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Length of a text in UTF-8 without encoding it (lone surrogates count 3, like U+FFFD). */
export function utf8Length(s: string): number {
	let n = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x80) n += 1;
		else if (c < 0x800) n += 2;
		else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
			n += 4;
			i++;
		} else n += 3;
	}
	return n;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
	return d === 0;
}

/** Bytewise order (like W5): negative, 0 or positive. */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}

export function startsWith(a: Uint8Array, prefix: Uint8Array): boolean {
	return a.length >= prefix.length && equalBytes(a.subarray(0, prefix.length), prefix);
}

/** Bytes as lowercase hex text. */
export function toHex(b: Uint8Array): string {
	return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Bytes from hex text (upper or lower case); throws on an odd length or other characters. */
export function fromHex(s: string): Uint8Array {
	if (s.length % 2 !== 0 || /[^0-9a-f]/i.test(s)) throw new Error("invalid hex");
	const out = new Uint8Array(s.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
	return out;
}

/** base32 per RFC 4648, lowercase, without padding. */
export function base32Encode(b: Uint8Array): string {
	let out = "";
	let bits = 0;
	let value = 0;
	for (const x of b) {
		value = (value << 8) | x;
		bits += 8;
		while (bits >= 5) {
			out += B32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += B32[(value << (5 - bits)) & 31];
	return out;
}

/** Lowers A to Z and nothing else, so that every language reads the same (2, PLANUNG IW8). */
export const lowerText = (s: string): string => s.replace(/[A-Z]+/g, (x) => x.toLowerCase());
/** Removes spaces, tabs, CR and LF around a text that somebody has copied, and nothing else. */
export const trimText = (s: string): string => s.replace(/^[ \t\r\n]+/, "").replace(/[ \t\r\n]+$/, "");

/**
 * base32 without padding, case-insensitive. Returns `undefined` for foreign
 * characters, impossible length or non-zero fill bits (canonical encoding only).
 */
export function base32Decode(s: string): Uint8Array | undefined {
	const l = lowerText(s);
	if ([1, 3, 6].includes(l.length % 8)) return undefined;
	const out = new Uint8Array(Math.floor((l.length * 5) / 8));
	let bits = 0;
	let value = 0;
	let o = 0;
	for (const c of l) {
		const v = B32.indexOf(c);
		if (v < 0) return undefined;
		value = ((value << 5) | v) & 0xffff;
		bits += 5;
		if (bits >= 8) {
			out[o++] = (value >>> (bits - 8)) & 0xff;
			bits -= 8;
		}
	}
	if ((value & ((1 << bits) - 1)) !== 0) return undefined;
	return out;
}
