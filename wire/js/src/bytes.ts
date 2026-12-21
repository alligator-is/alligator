/** Kleine Hilfsfunktionen für Bytes, Hex und base32 (RFC 4648, klein, ohne Padding). */

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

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

/** Bytewise Reihenfolge (wie W5): negativ, 0 oder positiv. */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}

export function startsWith(a: Uint8Array, prefix: Uint8Array): boolean {
	return a.length >= prefix.length && equalBytes(a.subarray(0, prefix.length), prefix);
}

export function toHex(b: Uint8Array): string {
	return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function fromHex(s: string): Uint8Array {
	if (s.length % 2 !== 0 || /[^0-9a-f]/i.test(s)) throw new Error("ungültiges Hex");
	const out = new Uint8Array(s.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
	return out;
}

/** base32 nach RFC 4648, klein geschrieben, ohne Padding. */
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

/**
 * base32 ohne Padding, Groß-/Kleinschreibung egal. Gibt `undefined` zurück bei fremden
 * Zeichen, unmöglicher Länge oder Füllbits ungleich null (nur kanonische Codierung).
 */
export function base32Decode(s: string): Uint8Array | undefined {
	const l = s.toLowerCase();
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
