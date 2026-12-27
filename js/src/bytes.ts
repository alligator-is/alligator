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

/**
 * Bytes that arrive in pieces: a piece costs only its own length, however many and however small they
 * are. `own` says whether `buf` belongs to the queue, or is still the piece somebody else has made.
 */
export type ByteQueue = { buf: Uint8Array; start: number; end: number; own: boolean };

export function newByteQueue(): ByteQueue {
	return { buf: new Uint8Array(0), start: 0, end: 0, own: false };
}

/** Appends a piece; a single one is only kept, not copied. */
export function pushBytes(q: ByteQueue, piece: Uint8Array): void {
	if (piece.length === 0) return;
	const n = queuedBytes(q);
	if (n === 0) return void Object.assign(q, { buf: piece, start: 0, end: piece.length, own: false });
	if (!q.own || q.end + piece.length > q.buf.length) {
		// room for as much again: so every byte is copied only a few times
		const buf = new Uint8Array(2 * (n + piece.length));
		buf.set(peekBytes(q));
		Object.assign(q, { buf, start: 0, end: n, own: true });
	}
	q.buf.set(piece, q.end);
	q.end += piece.length;
}

export function queuedBytes(q: ByteQueue): number {
	return q.end - q.start;
}

/** What is in the queue, without a copy: valid until the next {@link pushBytes}. */
export function peekBytes(q: ByteQueue): Uint8Array {
	return q.buf.subarray(q.start, q.end);
}

/** Removes the first `n` bytes; an empty queue holds no memory. */
export function dropBytes(q: ByteQueue, n: number): void {
	q.start += n;
	if (q.start >= q.end) Object.assign(q, newByteQueue());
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

/** Overwrites secrets that nobody needs any more with zeros (SPEC 4). Copies that JavaScript has made stay. */
export function wipe(...secrets: (Uint8Array | undefined)[]): void {
	for (const b of secrets) b?.fill(0);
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
