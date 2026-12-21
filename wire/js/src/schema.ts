/**
 * Argument-Schemas (SPEC 7.2, 9.3, PLANUNG 3b.4): prüft einen Wert gegen ein Schema und
 * meldet den ersten Verstoß mit Pfad und Grund. Gleich in Go (schema.go) und Rust
 * (schema.rs), geprüft mit vectors/schema.json.
 *
 * Reihenfolge: an jeder Stelle erst der Typ, dann `enum`, dann `min`/`max`, dann die
 * Kinder. Arrays und Tupel nach Index; Maps und Structs nach ihren Schlüsseln in der
 * Reihenfolge von W5 (bytewise nach der CBOR-Codierung des Schlüssels), bei Structs die
 * Schlüssel aus Schema und Wert zusammen. Gründe: `type`, `enum`, `min`, `max`,
 * `missing` (Pflichtfeld bzw. -element fehlt), `unknown` (Feld bzw. Element zu viel).
 */
import { compareBytes } from "./bytes.ts";
import { encodeValue, type Value } from "./cbor.ts";
import { parsePeerId } from "./identity.ts";

export type SchemaPath = Array<string | number>;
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

/** Einträge einer Map in der Reihenfolge von W5. */
function entries(v: Map<string | number | bigint, Value> | Obj): Array<[string | number | bigint, Value]> {
	const e: Array<[string | number | bigint, Value]> = v instanceof Map ? [...v.entries()] : Object.entries(v);
	return e.sort((a, b) => compareBytes(encodeValue(a[0] as Value), encodeValue(b[0] as Value)));
}

function sameValue(a: Value, b: Value): boolean {
	return compareBytes(encodeValue(a), encodeValue(b)) === 0;
}

function isInt(v: Value): v is number | bigint {
	return typeof v === "bigint" || (typeof v === "number" && Number.isInteger(v) && !Object.is(v, -0));
}

/** Länge bzw. Wert, an dem `min`/`max` gemessen werden; `undefined` = keine Grenze. */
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
			return false; // unbekannter Typ: nichts passt
	}
}

function num(v: Value | undefined): number | bigint | undefined {
	return typeof v === "number" || typeof v === "bigint" ? v : undefined;
}

/** Erster Verstoß von `v` gegen `schema`, sonst `undefined`. */
export function checkSchema(schema: Value, v: Value, path: SchemaPath = []): SchemaError | undefined {
	const t = get(schema, "t");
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

/** Pfad als Text: `args[0].limits` (Index in Klammern, Schlüssel mit Punkt). */
export function schemaPathText(root: string, path: SchemaPath): string {
	return root + path.map((p) => (typeof p === "number" ? `[${p}]` : `.${p}`)).join("");
}

/** Meldung für `ERROR 400` (9.3): `args[0].x: unknown`. */
export function schemaMessage(e: SchemaError): string {
	return `${schemaPathText("args", e.path)}: ${e.reason}`;
}
