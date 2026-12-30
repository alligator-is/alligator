/**
 * Argument schemas (SPEC 7.2, 9.3, PLANUNG 3b.4): checks a value against a schema and
 * reports the first violation with path and reason. Same in Go (schema.go) and Rust
 * (schema.rs), checked with vectors/schema.json.
 *
 * Order: at each position first the type, then `enum`, then `min`/`max`, then the
 * children. Arrays and tuples by index; maps and structs by their keys in the
 * order of W5 (bytewise by the CBOR encoding of the key), for structs the
 * keys from schema and value together. Reasons: `type`, `enum`, `min`, `max`,
 * `missing` (required field or element missing), `unknown` (extra field or element), `work` (too much to check).
 * A `union` matches if one of its `elems` matches (else `type`); `media` on `bytes` is a
 * hint for tools (SPEC 0.62), the node does not check it.
 */
import { compareBytes } from "./bytes.ts";
import { encodeValue, isInt, type Value } from "./cbor.ts";
import { isLang, lowerLang } from "./describe-text.ts";
import { parsePeerId } from "./identity.ts";

/** The only value of `delivery` in the description of a method (7.2, 5.7). */
export const DELIVERY_FAST = "fast";
/** The largest `queue` in the description of a method (7.2, 5.7). */
export const MAX_FAST_QUEUE = 256;
/** What `replacedBy` may name (7.3): tools show it, so nothing in it can hide or look like something else. */
const METHOD_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;

/** Position in a value: field names and array or tuple indexes from the outside in. */
export type SchemaPath = Array<string | number>;
/** First violation of a schema: where it is and why (`type`, `enum`, `min`, `max`, `missing`, `unknown`, `work`). */
export type SchemaError = { path: SchemaPath; reason: "type" | "enum" | "min" | "max" | "missing" | "unknown" | "work" };

/**
 * Most steps of one check (9.2). With `validate` the other side chooses the schema and the value, and many
 * forms of a `union` times many elements would hold up the program for a long time.
 */
export const MAX_SCHEMA_STEPS = 1_000_000;

/** One check: the steps so far, and the values of each `enum` as encoded bytes, for a quick look-up. */
type Check = { steps: number; enums: Map<Value[], Set<string>> };

type Obj = { [key: string]: Value };

function get(schema: Value, k: string): Value | undefined {
	if (schema instanceof Map) return schema.get(k);
	if (schema !== null && typeof schema === "object" && !Array.isArray(schema) && !(schema instanceof Uint8Array)) return (schema as Obj)[k];
	return undefined;
}

function isMap(v: Value): v is Map<string | number | bigint, Value> | Obj {
	return v instanceof Map || (v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array));
}

type Key = string | number | bigint;

/** In the order of W5; each key is encoded once. */
function w5<T>(list: T[], key: (x: T) => Key): T[] {
	return list
		.map((x): [Uint8Array, T] => [encodeValue(key(x) as Value), x])
		.sort((a, b) => compareBytes(a[0], b[0]))
		.map((x) => x[1]);
}

/** Entries of a map in the order of W5. */
function entries(v: Map<Key, Value> | Obj): Array<[Key, Value]> {
	return w5<[Key, Value]>(v instanceof Map ? [...v] : Object.entries(v), (e) => e[0]);
}

/** The encoding of a value as a key: the same exactly for the same values. */
const keyOf = (v: Value) => new TextDecoder("latin1").decode(encodeValue(v));

function inEnum(c: Check, en: Value[], v: Value): boolean {
	let keys = c.enums.get(en);
	if (!keys) c.enums.set(en, (keys = new Set(en.map(keyOf))));
	const key = keyOf(v);
	c.steps += key.length >> 6;
	return keys.has(key);
}

/** Entries of a map or fields of an object. */
const count = (v: Map<string | number | bigint, Value> | Obj) => (v instanceof Map ? v.size : Object.keys(v).length);

/** Length or value against which `min`/`max` are measured; `undefined` = no limit. */
function measure(t: string, v: Value): number | bigint | undefined {
	if (t === "str") return new TextEncoder().encode(v as string).length;
	if (t === "bytes" || t === "peer-id") return (v as Uint8Array).length;
	if (t === "array") return (v as Value[]).length;
	if (t === "map" || t === "struct") return count(v as Obj);
	if (t === "int" || t === "uint" || t === "float") return v as number | bigint;
	return undefined;
}

function typeOk(t: string, v: Value): boolean {
	switch (t) {
		case "any":
		case "enum":
			return true;
		case "str":
			return typeof v === "string";
		case "bytes":
			return v instanceof Uint8Array;
		case "int":
			return isInt(v);
		case "uint":
			return isInt(v) && v >= 0;
		case "float":
			return typeof v === "number" || typeof v === "bigint";
		case "bool":
			return typeof v === "boolean";
		case "null":
			return v === null;
		case "array":
		case "tuple":
			return Array.isArray(v);
		case "map":
			return isMap(v);
		case "struct":
			return isMap(v) && (!(v instanceof Map) || [...v.keys()].every((k) => typeof k === "string"));
		case "peer-id":
			if (!(v instanceof Uint8Array)) return false;
			try {
				parsePeerId(v);
				return true;
			} catch {
				return false;
			}
		default:
			return false; // unknown type: nothing matches
	}
}

function num(v: Value | undefined): number | bigint | undefined {
	return typeof v === "number" || typeof v === "bigint" ? v : undefined;
}

/** First violation of `schema` by `v`, otherwise `undefined`. `work`: more than {@link MAX_SCHEMA_STEPS} steps. */
export function checkSchema(schema: Value, v: Value, path: SchemaPath = []): SchemaError | undefined {
	return checkAt({ steps: 0, enums: new Map() }, schema, v, path);
}

const childCount = (v: Value | undefined) => (Array.isArray(v) ? v.length : v !== undefined && isMap(v) ? count(v) : 0);

/**
 * Steps, the same in all languages: one for each value against each schema, and more where that looks at more:
 * one for each entry of a map, for each of the `fields` and `elems` of the schema (of a `union` they count
 * themselves), for every 8 keys of the schema, and with `enum` for every 64 bytes of the encoded value.
 */
function checkAt(c: Check, schema: Value, v: Value, path: SchemaPath): SchemaError | undefined {
	c.steps += 1 + (isMap(v) ? count(v) : 0) + (isMap(schema) ? count(schema) >> 3 : 0);
	if (get(schema, "t") !== "union") c.steps += childCount(get(schema, "fields")) + childCount(get(schema, "elems"));
	if (c.steps > MAX_SCHEMA_STEPS) return { path, reason: "work" };
	const t = get(schema, "t");
	if (t === "union") {
		const alts = get(schema, "elems");
		let fits = false;
		for (const a of Array.isArray(alts) ? alts : []) {
			const e = checkAt(c, a, v, path);
			if (e?.reason === "work") return e;
			if ((fits = e === undefined)) break;
		}
		if (!fits) return { path, reason: "type" };
		const en = get(schema, "enum");
		if (Array.isArray(en) && !inEnum(c, en, v)) return { path, reason: "enum" };
		return undefined;
	}
	if (typeof t !== "string" || !typeOk(t, v)) return { path, reason: "type" };
	const en = get(schema, "enum");
	if (Array.isArray(en) && !inEnum(c, en, v)) return { path, reason: "enum" };
	const n = measure(t, v);
	const min = num(get(schema, "min"));
	const max = num(get(schema, "max"));
	if (n !== undefined) {
		if (min !== undefined && !(n >= min)) return { path, reason: "min" };
		if (max !== undefined && !(n <= max)) return { path, reason: "max" };
	}
	if (t === "array") {
		const items = get(schema, "items");
		if (items !== undefined) for (const [i, x] of (v as Value[]).entries()) {
			const e = checkAt(c, items, x, [...path, i]);
			if (e) return e;
		}
	} else if (t === "tuple") {
		const elems = (get(schema, "elems") as Value[] | undefined) ?? [];
		const a = v as Value[];
		for (let i = 0; i < Math.max(a.length, elems.length); i++) {
			if (i >= elems.length) return { path: [...path, i], reason: "unknown" };
			if (i >= a.length) {
				if (get(elems[i]!, "opt") === true) continue;
				return { path: [...path, i], reason: "missing" };
			}
			const e = checkAt(c, elems[i]!, a[i]!, [...path, i]);
			if (e) return e;
		}
	} else if (t === "map") {
		const values = get(schema, "values");
		if (values !== undefined) for (const [k, x] of entries(v as Obj)) {
			const e = checkAt(c, values, x, [...path, typeof k === "bigint" ? Number(k) : k]);
			if (e) return e;
		}
	} else if (t === "struct") {
		const fields = get(schema, "fields");
		const own = (x: Value | undefined) => (x instanceof Map ? Object.fromEntries(x) : x ?? {}) as Obj;
		const f = own(fields !== undefined && isMap(fields) ? fields : undefined);
		const value = own(v);
		const keys = w5([...new Set([...Object.keys(f), ...Object.keys(value)])], (k) => k);
		for (const k of keys) {
			if (!Object.hasOwn(f, k)) return { path: [...path, k], reason: "unknown" };
			if (!Object.hasOwn(value, k)) {
				if (get(f[k]!, "opt") === true) continue;
				return { path: [...path, k], reason: "missing" };
			}
			const e = checkAt(c, f[k]!, value[k]!, [...path, k]);
			if (e) return e;
		}
	}
	return undefined;
}

/** Path as text: `args[0].limits` (index in brackets, key with dot). */
export function schemaPathText(root: string, path: SchemaPath): string {
	return root + path.map((p) => (typeof p === "number" ? `[${p}]` : `.${p}`)).join("");
}

/** Message for `ERROR 400` (9.3): `args[0].x: unknown`; for items of the input stream `input…`. */
export function schemaMessage(e: SchemaError, root = "args"): string {
	return `${schemaPathText(root, e.path)}: ${e.reason}`;
}

const TYPES = ["str", "bytes", "int", "uint", "float", "bool", "null", "any", "array", "map", "struct", "tuple", "enum", "peer-id", "union"];
/** A media type for `media` (RFC 6838, the subtype may be `*`): `image/png`, `image/*`. */
const MEDIA = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$/;
/** Keys with child schemas and the type they belong to. */
const CHILD_FOR: { [k: string]: string } = { items: "array", values: "map", fields: "struct", elems: "tuple" };

/**
 * Error in the schema itself (7.2), the first in this order: not a map (`schema`), `t`
 * missing or unknown (`t`), then the keys by W5: unknown or not allowed for this type
 * (`key`), wrong value (`value`), child schemas recursively, in a tuple a
 * required element after an optional one (`opt`); finally `enum` without list and `union`
 * without alternatives (`missing`). `media` only for `bytes`: a media type or a list of them.
 */
export type SchemaFault = { path: SchemaPath; reason: "schema" | "t" | "key" | "value" | "missing" | "opt" };

/** Checks a schema itself (7.2) and returns its first error, or `undefined` if it is valid. */
export function schemaFault(schema: Value, path: SchemaPath = []): SchemaFault | undefined {
	if (!isMap(schema)) return { path, reason: "schema" };
	const t = get(schema, "t");
	if (typeof t !== "string" || !TYPES.includes(t)) return { path: [...path, "t"], reason: "t" };
	for (const [k, v] of entries(schema)) {
		if (typeof k !== "string") return { path, reason: "key" };
		const p = [...path, k];
		switch (k) {
			case "t":
				break;
			case "opt":
				if (typeof v !== "boolean") return { path: p, reason: "value" };
				break;
			case "min":
			case "max":
				if (typeof v !== "number" && typeof v !== "bigint") return { path: p, reason: "value" };
				break;
			case "desc": {
				const f = textFault(v, p);
				if (f) return f;
				break;
			}
			case "enum":
				if (!Array.isArray(v)) return { path: p, reason: "value" };
				break;
			case "media":
				if (t !== "bytes") return { path: p, reason: "key" };
				if (!(typeof v === "string" ? MEDIA.test(v) : Array.isArray(v) && v.length > 0 && v.every((m) => typeof m === "string" && MEDIA.test(m)))) return { path: p, reason: "value" };
				break;
			case "items":
			case "values": {
				if (t !== CHILD_FOR[k]) return { path: p, reason: "key" };
				const f = schemaFault(v, p);
				if (f) return f;
				break;
			}
			case "fields": {
				if (t !== "struct") return { path: p, reason: "key" };
				if (!isMap(v)) return { path: p, reason: "value" };
				for (const [fk, fv] of entries(v)) {
					if (typeof fk !== "string") return { path: p, reason: "value" };
					const f = schemaFault(fv, [...p, fk]);
					if (f) return f;
				}
				break;
			}
			case "elems": {
				if (t !== "tuple" && t !== "union") return { path: p, reason: "key" };
				if (!Array.isArray(v)) return { path: p, reason: "value" };
				let opt = false;
				for (const [i, el] of v.entries()) {
					const f = schemaFault(el, [...p, i]);
					if (f) return f;
					if (t !== "tuple") continue;
					if (get(el, "opt") === true) opt = true;
					else if (opt) return { path: [...p, i], reason: "opt" };
				}
				break;
			}
			default:
				return { path: p, reason: "key" };
		}
	}
	if (t === "enum" && get(schema, "enum") === undefined) return { path: [...path, "enum"], reason: "missing" };
	if (t === "union") {
		const alts = get(schema, "elems");
		if (!Array.isArray(alts) || alts.length === 0) return { path: [...path, "elems"], reason: "missing" };
	}
	return undefined;
}

/**
 * Error in a `desc` or `usage` (7.2): neither a text nor a map with at least one language, or a
 * language without a text (`value`); a key that is no language, or twice if case does not count (`key`).
 */
function textFault(text: Value, path: SchemaPath): SchemaFault | undefined {
	if (typeof text === "string") return undefined;
	const langs = isMap(text) ? entries(text) : [];
	if (langs.length === 0) return { path, reason: "value" };
	const seen = new Set<string>();
	for (const [k, v] of langs) {
		if (typeof k !== "string") return { path, reason: "key" };
		if (!isLang(k) || seen.has(lowerLang(k))) return { path: [...path, k], reason: "key" };
		seen.add(lowerLang(k));
		if (typeof v !== "string") return { path: [...path, k], reason: "value" };
	}
	return undefined;
}

/**
 * Checks the description of a method for `$describe` (7.2): `desc` and `usage` must be a text or a
 * map language → text, `args` (a tuple), `item`, `input` and `result` valid schemas. Returns the
 * first error as text, e.g. `args.elems[1]: opt` or `desc.de: value`.
 */
export function describeFault(d: Value): string | undefined {
	if (!isMap(d)) return "description: schema";
	// maximum duration of the handler in seconds (SPEC 4, 7.2), 0 = none
	const t = get(d, "timeoutS");
	if (t !== undefined) {
		if (!isInt(t) || t < 0 || t > 86_400) return "timeoutS: range";
	}
	const delivery = get(d, "delivery");
	if (delivery !== undefined && delivery !== DELIVERY_FAST) return "delivery: value";
	const queue = get(d, "queue");
	if (queue !== undefined) {
		if (!isInt(queue) || queue < 1 || queue > MAX_FAST_QUEUE) return "queue: range";
		if (delivery === undefined) return "queue: delivery";
	}
	const ordered = get(d, "ordered");
	if (ordered !== undefined) {
		if (typeof ordered !== "boolean") return "ordered: value";
		if (delivery === undefined) return "ordered: delivery";
	}
	const deprecated = get(d, "deprecated");
	if (deprecated !== undefined && typeof deprecated !== "boolean") return "deprecated: value";
	const next = get(d, "replacedBy");
	if (next !== undefined && !(typeof next === "string" && METHOD_NAME.test(next))) return "replacedBy: value";
	for (const k of ["desc", "usage"]) {
		const text = get(d, k);
		const f = text === undefined ? undefined : textFault(text, []);
		if (f) return `${schemaPathText(k, f.path)}: ${f.reason}`;
	}
	for (const k of ["args", "item", "input", "result"]) {
		const s = get(d, k);
		if (s === undefined) continue;
		const f = schemaFault(s);
		if (f) return `${schemaPathText(k, f.path)}: ${f.reason}`;
		if (k === "args" && get(s, "t") !== "tuple") return "args.t: t";
	}
	return undefined;
}
