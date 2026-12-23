/**
 * Canonical CBOR for Alligator v2 (value model: PLANUNG.md section 13). Own small
 * codec, so that all three languages have exactly the same rules.
 *
 * In JS: `null`, `boolean`, `number` (integers up to 2^53 − 1 and floats), `bigint`
 * (larger integers), `Uint8Array`, `string`, arrays, objects (map with text keys)
 * and `Map` (keys text or integer). Integral `number`s are encoded as integers,
 * `-0` as a float.
 */
import { concatBytes } from "./bytes.ts";
import { alligatorError } from "./errors.ts";

/** Key of a `Map`: text or integer. */
export type MapKey = string | number | bigint;
/** A value of the value model (SPEC 5.4) as it is encoded in canonical CBOR. */
export type Value = null | boolean | number | bigint | Uint8Array | string | Value[] | Map<MapKey, Value> | { [key: string]: Value };

/**
 * An integer of the value model (−2^63 … 2^64 − 1), not a float: JS has one type for both, Go
 * and Rust keep them apart. `-0` and whole numbers from 2^64 on are floats (SPEC 5.4).
 */
export const isInt = (v: unknown): v is number | bigint =>
	typeof v === "bigint" || (typeof v === "number" && Number.isInteger(v) && !Object.is(v, -0) && v >= -9223372036854775808 && v < 18446744073709551616);

/** An unsigned integer up to 2^53 − 1, as Appendix C wants for IDs, times and sizes; the float `-0` is none. */
export const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);

/** Maximum nesting depth of a frame (the frame array counts as 1). */
export const MAX_DEPTH = 40;
const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const utf8 = new TextEncoder();
const utf8Strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function cborError() {
	return alligatorError("cbor", "invalid or non-canonical CBOR");
}

function valueError() {
	return alligatorError("value", "value not encodable");
}

// --- Encoding ---

function head(major: number, n: bigint | number): Uint8Array {
	const m = major << 5;
	const v = BigInt(n);
	if (v < 24n) return Uint8Array.of(m | Number(v));
	if (v <= 0xffn) return Uint8Array.of(m | 24, Number(v));
	if (v <= 0xffffn) return Uint8Array.of(m | 25, Number(v >> 8n), Number(v & 0xffn));
	const size = v <= 0xffffffffn ? 4 : 8;
	const out = new Uint8Array(1 + size);
	out[0] = m | (size === 4 ? 26 : 27);
	const dv = new DataView(out.buffer);
	if (size === 4) dv.setUint32(1, Number(v));
	else dv.setBigUint64(1, v);
	return out;
}

function encodeInt(v: bigint): Uint8Array {
	if (v > U64_MAX || v < I64_MIN) throw valueError();
	return v >= 0n ? head(0, v) : head(1, -1n - v);
}

function halfFromFloat32Bits(bits: number): number | undefined {
	const sign = (bits >>> 16) & 0x8000;
	const exp = (bits >>> 23) & 0xff;
	const mant = bits & 0x7fffff;
	if (exp === 0xff) return mant === 0 ? sign | 0x7c00 : undefined;
	if (exp === 0) return mant === 0 ? sign : undefined;
	const e = exp - 127;
	if (e > 15) return undefined;
	if (e >= -14) return (mant & 0x1fff) === 0 ? sign | ((e + 15) << 10) | (mant >>> 13) : undefined;
	const full = mant | (1 << 23);
	const shift = -(e + 1);
	if (shift >= 32 || (full & ((1 << shift) - 1)) !== 0) return undefined;
	const m = full >>> shift;
	return m < 1024 ? sign | m : undefined;
}

function encodeNumber(x: number): Uint8Array {
	if (isInt(x)) return encodeInt(BigInt(x));
	if (Number.isNaN(x)) return Uint8Array.of(0xf9, 0x7e, 0x00);
	if (Math.fround(x) === x) {
		const f = new DataView(new ArrayBuffer(4));
		f.setFloat32(0, x);
		const h = halfFromFloat32Bits(f.getUint32(0));
		if (h !== undefined) return Uint8Array.of(0xf9, h >>> 8, h & 0xff);
		return Uint8Array.of(0xfa, ...new Uint8Array(f.buffer));
	}
	const d = new DataView(new ArrayBuffer(8));
	d.setFloat64(0, x);
	return Uint8Array.of(0xfb, ...new Uint8Array(d.buffer));
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}

function isPlainObject(v: object): v is { [key: string]: Value } {
	const p = Object.getPrototypeOf(v);
	return p === null || p === Object.prototype;
}

function encodeMap(entries: Array<[MapKey, Value]>, depth: number): Uint8Array {
	const enc = entries.map(([k, v]) => {
		if (typeof k !== "string" && !isInt(k)) throw valueError();
		return [encodeAt(k, depth + 1), encodeAt(v, depth + 1)] as const;
	});
	enc.sort((a, b) => compareBytes(a[0], b[0]));
	for (let i = 1; i < enc.length; i++) if (compareBytes(enc[i]![0], enc[i - 1]![0]) === 0) throw valueError();
	return concatBytes(head(5, enc.length), ...enc.flat());
}

function encodeAt(v: Value, depth: number): Uint8Array {
	if (depth > MAX_DEPTH) throw valueError();
	if (v === null) return Uint8Array.of(0xf6);
	switch (typeof v) {
		case "boolean":
			return Uint8Array.of(v ? 0xf5 : 0xf4);
		case "number":
			return encodeNumber(v);
		case "bigint":
			return encodeInt(v);
		case "string": {
			if (!v.isWellFormed()) throw valueError();
			const b = utf8.encode(v);
			return concatBytes(head(3, b.length), b);
		}
		case "object":
			if (v instanceof Uint8Array) return concatBytes(head(2, v.length), v);
			if (Array.isArray(v)) return concatBytes(head(4, v.length), ...v.map((e) => encodeAt(e, depth + 1)));
			if (v instanceof Map) return encodeMap([...v.entries()], depth);
			if (isPlainObject(v)) return encodeMap(Object.entries(v), depth);
	}
	throw valueError();
}

/** Encodes a value canonically. */
export function encodeValue(v: Value): Uint8Array {
	return encodeAt(v, 1);
}

// --- Decoding ---

type Reader = { b: Uint8Array; dv: DataView; p: number };

function float16(h: number): number {
	const sign = h & 0x8000 ? -1 : 1;
	const exp = (h >>> 10) & 0x1f;
	const mant = h & 0x3ff;
	if (exp === 0) return sign * mant * 2 ** -24;
	if (exp === 31) return mant === 0 ? sign * Infinity : NaN;
	return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

function readHead(r: Reader): { major: number; ai: number; n: bigint } {
	if (r.p >= r.b.length) throw cborError();
	const ib = r.b[r.p++]!;
	const major = ib >>> 5;
	const ai = ib & 31;
	if (ai < 24) return { major, ai, n: BigInt(ai) };
	const size = ai === 24 ? 1 : ai === 25 ? 2 : ai === 26 ? 4 : ai === 27 ? 8 : 0;
	if (size === 0 || r.p + size > r.b.length) throw cborError();
	const at = r.p;
	r.p += size;
	const n = size === 1 ? BigInt(r.b[at]!) : size === 2 ? BigInt(r.dv.getUint16(at)) : size === 4 ? BigInt(r.dv.getUint32(at)) : r.dv.getBigUint64(at);
	return { major, ai, n };
}

function toInt(v: bigint): number | bigint {
	return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
}

function decodeAt(r: Reader, depth: number): Value {
	if (depth > MAX_DEPTH) throw cborError();
	const { major, ai, n } = readHead(r);
	const rest = BigInt(r.b.length - r.p);
	switch (major) {
		case 0:
			return toInt(n);
		case 1:
			if (n > (1n << 63n) - 1n) throw cborError();
			return toInt(-1n - n);
		case 2:
		case 3: {
			if (n > rest) throw cborError();
			const s = r.b.slice(r.p, r.p + Number(n));
			r.p += Number(n);
			if (major === 2) return s;
			try {
				return utf8Strict.decode(s);
			} catch {
				throw cborError();
			}
		}
		case 4: {
			if (n > rest) throw cborError();
			const out: Value[] = [];
			for (let i = 0n; i < n; i++) out.push(decodeAt(r, depth + 1));
			return out;
		}
		case 5: {
			if (n * 2n > rest) throw cborError();
			const entries: Array<[MapKey, Value]> = [];
			const seen = new Set<string>();
			for (let i = 0n; i < n; i++) {
				const k = decodeAt(r, depth + 1);
				if (typeof k !== "string" && !isInt(k)) throw cborError();
				const id = typeof k === "string" ? "s" + k : "i" + String(k);
				if (seen.has(id)) throw cborError();
				seen.add(id);
				entries.push([k, decodeAt(r, depth + 1)]);
			}
			if (entries.every(([k]) => typeof k === "string")) {
				const o: { [key: string]: Value } = Object.create(null);
				for (const [k, v] of entries) o[k as string] = v;
				return o;
			}
			return new Map(entries);
		}
		case 7:
			if (ai === 20) return false;
			if (ai === 21) return true;
			if (ai === 22) return null;
			if (ai === 25) return float16(Number(n));
			if (ai === 26) return r.dv.getFloat32(r.p - 4);
			if (ai === 27) return r.dv.getFloat64(r.p - 8);
	}
	throw cborError(); // tags, undefined, other simple values
}

function decodeCanonical(r: Reader, depth: number): Value {
	const start = r.p;
	const v = decodeAt(r, depth);
	let re: Uint8Array;
	try {
		re = encodeAt(v, depth);
	} catch {
		throw cborError();
	}
	if (compareBytes(re, r.b.subarray(start, r.p)) !== 0) throw cborError();
	return v;
}

function reader(b: Uint8Array): Reader {
	return { b, dv: new DataView(b.buffer, b.byteOffset, b.byteLength), p: 0 };
}

/** Reads exactly one canonical value; anything else is an error. */
export function decodeValue(b: Uint8Array): Value {
	const r = reader(b);
	const v = decodeCanonical(r, 1);
	if (r.p !== b.length) throw cborError();
	return v;
}

/** Reads a CBOR sequence up to the first value that cannot be read (e.g. written incompletely). */
export function decodeSequencePrefix(b: Uint8Array): Value[] {
	const r = reader(b);
	const out: Value[] = [];
	try {
		while (r.p < b.length) out.push(decodeCanonical(r, 1));
	} catch {
		// discard the rest
	}
	return out;
}

/** Reads a CBOR sequence of canonical values. */
export function decodeSequence(b: Uint8Array): Value[] {
	const r = reader(b);
	const out: Value[] = [];
	while (r.p < b.length) out.push(decodeCanonical(r, 1));
	return out;
}
