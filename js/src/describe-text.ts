/**
 * Texts of `$describe` in several languages (SPEC 7.2, PLANUNG MB2 to MB7): `desc` and `usage`
 * of a method and `desc` in its schemas are a text or a map from language to text. The answer
 * carries one text at each place, in the language the caller asked for. Same in Go
 * (describe_text.go) and Rust (describe_text.rs), checked with vectors/schema.json.
 */
import type { Value } from "./cbor.ts";

/** Longest language a caller may ask for with `$describe`, in bytes (SPEC 7.2). */
export const LANG_MAX = 35;

/** The language of the standard text: what a caller gets who names none, or one the node has not. */
export const STANDARD_LANG = "en";

type Key = string | number | bigint;

/** A language in the form of BCP 47, whether it exists or not: `de`, `de-CH`, `zh-Hant-TW`. */
const LANG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;

/** May `s` be a key of a map language → text? */
export function isLang(s: string): boolean {
	return s.length <= LANG_MAX && LANG.test(s);
}

/**
 * The language a call of `$describe` asks for: `[]` is the standard text (""), `[language]` has at
 * most `LANG_MAX` bytes. `undefined` for any other arguments (`ERROR 400`, SPEC 7.1). A language the
 * node has not, or none at all like "?", is no error: the standard text.
 */
export function describeLang(args: Value[]): string | undefined {
	if (args.length === 0) return "";
	const [lang] = args;
	return args.length === 1 && typeof lang === "string" && new TextEncoder().encode(lang).length <= LANG_MAX ? lang : undefined;
}

/** Languages compare without case, but only in ASCII, so that TypeScript, Go and Rust agree. */
export function lowerLang(s: string): string {
	return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Entries of a map, as `Map` or as object; `undefined` if `v` is something else. */
function entriesOf(v: Value): Array<[Key, Value]> | undefined {
	if (v instanceof Map) return [...v.entries()];
	if (v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)) return Object.entries(v);
	return undefined;
}

/**
 * The text of a map language → text for `lang` (BCP 47, e.g. `de-CH`): exactly this language,
 * then without its last parts (`de`), then the standard text: `en`, otherwise the first language
 * in the alphabet. Case does not matter. A plain text is the same in every language; `undefined`
 * if `text` is neither.
 */
export function pickText(text: Value, lang = ""): string | undefined {
	if (typeof text === "string") return text;
	const texts = new Map<string, string>();
	for (const [k, v] of entriesOf(text) ?? []) if (typeof k === "string" && typeof v === "string") texts.set(lowerLang(k), v);
	for (let l = lowerLang(lang); l !== ""; l = l.slice(0, Math.max(0, l.lastIndexOf("-")))) {
		const t = texts.get(l);
		if (t !== undefined) return t;
	}
	return texts.get(STANDARD_LANG) ?? texts.get([...texts.keys()].sort()[0] ?? "");
}

/** A copy of the map `m` with `f` over its entries; anything else stays as it is. */
function mapped(m: Value, f: (k: Key, v: Value) => Value): Value {
	const e = entriesOf(m)?.map(([k, v]): [Key, Value] => [k, f(k, v)]);
	if (!e) return m;
	return m instanceof Map ? new Map(e) : (Object.fromEntries(e) as { [key: string]: Value });
}

const textIn = (text: Value, lang: string): Value => pickText(text, lang) ?? text;

/**
 * A schema with one text per `desc`. A field may be called `desc` too: only the places where
 * 7.2 has a text count.
 */
function schemaIn(schema: Value, lang: string): Value {
	return mapped(schema, (k, v) => {
		if (k === "desc") return textIn(v, lang);
		if (k === "items" || k === "values") return schemaIn(v, lang);
		if (k === "fields") return mapped(v, (_, f) => schemaIn(f, lang));
		if (k === "elems" && Array.isArray(v)) return v.map((e) => schemaIn(e, lang));
		return v;
	});
}

/**
 * The descriptions of a service (method name → description, SPEC 7.2) with one text at each
 * place, in `lang` where there is one, chosen like `pickText`.
 */
export function descriptionsIn(all: Value, lang = ""): Value {
	return mapped(all, (_, d) =>
		mapped(d, (k, v) => {
			if (k === "desc" || k === "usage") return textIn(v, lang);
			if (k === "args" || k === "item" || k === "input" || k === "result") return schemaIn(v, lang);
			return v;
		}),
	);
}
