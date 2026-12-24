/**
 * Argument schemas (SPEC 7.2, 9.3, PLANUNG 3b.4): checks a value against a schema and
 * reports the first violation with path and reason. Same in Go (schema.go) and Rust
 * (schema.rs), checked with vectors/schema.json.
 *
 * Order: at each position first the type, then `enum`, then `min`/`max`, then the
 * children. Arrays and tuples by index; maps and structs by their keys in the
 * order of W5 (bytewise by the CBOR encoding of the key), for structs the
 * keys from schema and value together. Reasons: `type`, `enum`, `min`, `max`,
 * `missing` (required field or element missing), `unknown` (extra field or element).
 * A `union` matches if one of its `elems` matches (else `type`); `media` on `bytes` is a
 * hint for tools (SPEC 0.62), the node does not check it.
 */
import { compareBytes } from "./bytes.ts";
import { encodeValue, isInt, type Value } from "./cbor.ts";
import { isLang, lowerLang } from "./describe-text.ts";
import { parsePeerId } from "./identity.ts";

/** Position in a value: field names and array or tuple indexes from the outside in. */
export type SchemaPath = Array<string | number>;
/** First violation of a schema: where it is and why (`type`, `enum`, `min`, `max`, `missing`, `unknown`). */
export type SchemaError = { path: SchemaPath; reason: "type" | "enum" | "min" | "max" | "missing" | "unknown" };

type Obj = { [key: string]: Value };

function get(schema: Value, k: string): Value | undefined {
	if (schema instanceof Map) return schema.get(k);
	if (schema !== null && typeof schema === "object" && !Array.isArray(schema) && !(schema instanceof Uint8Array)) return (schema as Obj)[k];
	return undefined;
}

function isMap(v: Value): v is Map<string | number | bigint, Value> | Obj {
	return v instanceof Map || (v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array));
}

/** Entries of a map in the order of W5. */
function entries(v: Map<string | number | bigint, Value> | Obj): Array<[string | number | bigint, Value]> {
	const e: Array<[string | number | bigint, Value]> = v instanceof Map ? [...v.entries()] : Object.entries(v);
	return e.sort((a, b) => compareBytes(encodeValue(a[0] as Value), encodeValue(b[0] as Value)));
}

function sameValue(a: Value, b: Value): boolean {
	return compareBytes(encodeValue(a), encodeValue(b)) === 0;
}

/** Length or value against which `min`/`max` are measured; `undefined` = no limit. */
function measure(t: string, v: Value): number | bigint | undefined {
	if (t === "str") return new TextEncoder().encode(v as string).length;
	if (t === "bytes" || t === "peer-id") return (v as Uint8Array).length;
	if (t === "array") return (v as Value[]).length;
	if (t === "map" || t === "struct") return entries(v as Obj).length;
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
			return isMap(v) && entries(v).every(([k]) => typeof k === "string");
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

/** First violation of `schema` by `v`, otherwise `undefined`. */
export function checkSchema(schema: Value, v: Value, path: SchemaPath = []): SchemaError | undefined {
	const t = get(schema, "t");
	if (t === "union") {
		const alts = get(schema, "elems");
		if (!Array.isArray(alts) || !alts.some((a) => checkSchema(a, v, path) === undefined)) return { path, reason: "type" };
		const en = get(schema, "enum");
		if (Array.isArray(en) && !en.some((x) => sameValue(x, v))) return { path, reason: "enum" };
		return undefined;
	}
	if (typeof t !== "string" || !typeOk(t, v)) return { path, reason: "type" };
	const en = get(schema, "enum");
	if (Array.isArray(en) && !en.some((x) => sameValue(x, v))) return { path, reason: "enum" };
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
			const e = checkSchema(items, x, [...path, i]);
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
			const e = checkSchema(elems[i]!, a[i]!, [...path, i]);
			if (e) return e;
		}
	} else if (t === "map") {
		const values = get(schema, "values");
		if (values !== undefined) for (const [k, x] of entries(v as Obj)) {
			const e = checkSchema(values, x, [...path, typeof k === "bigint" ? Number(k) : k]);
			if (e) return e;
		}
	} else if (t === "struct") {
		const fields = get(schema, "fields");
		const f: Obj = fields !== undefined && isMap(fields) ? (fields instanceof Map ? Object.fromEntries(fields) : fields) as Obj : {};
		const value = Object.fromEntries(entries(v as Obj)) as Obj;
		const keys = [...new Set([...Object.keys(f), ...Object.keys(value)])].sort((a, b) => compareBytes(encodeValue(a), encodeValue(b)));
		for (const k of keys) {
			if (!(k in f)) return { path: [...path, k], reason: "unknown" };
			if (!(k in value)) {
				if (get(f[k]!, "opt") === true) continue;
				return { path: [...path, k], reason: "missing" };
			}
			const e = checkSchema(f[k]!, value[k]!, [...path, k]);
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
