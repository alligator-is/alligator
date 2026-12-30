import type { MethodInfo } from "../core/identities.ts"

type Translate = (key: string) => string

/**
 * The description of a method as the app shows it: a built-in one (`admin.`, `node.`) in the language of
 * the app (`method.<name>`, PLANUNG MB1), any other as the node sends it. The names of built-in methods
 * are reserved (SPEC 7.1), so no own method gets their text. A newer node may have a built-in method the
 * app does not know: then the node's text counts too.
 */
export function methodDesc(method: Pick<MethodInfo, "name" | "desc">, t: Translate): string | undefined {
	const key = "method." + method.name
	const text = t(key)
	return text === key ? method.desc : text
}

/** Fast data (SPEC 5.7): only the newest value counts. */
export const isFast = (method: Pick<MethodInfo, "delivery">): boolean => method.delivery === "fast"

/** An old method (SPEC 7.3): what the app says about it, otherwise `undefined`. */
export function oldText(method: Pick<MethodInfo, "replacedBy" | "deprecated">, t: (key: string, params?: Record<string, string>) => string): string | undefined {
	if (method.replacedBy !== undefined) return t("methods.replaced", { name: method.replacedBy })
	return method.deprecated ? t("methods.ending") : undefined
}

/** Methods whose name or shown description contains `filter` (case ignored), sorted by name. */
export function filterMethods(methods: MethodInfo[], filter: string, t: Translate): MethodInfo[] {
	const f = filter.trim().toLowerCase()
	return methods
		.filter((m) => !f || m.name.toLowerCase().includes(f) || (methodDesc(m, t) ?? "").toLowerCase().includes(f))
		.sort((a, b) => a.name.localeCompare(b.name))
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** `v` without the `keys` whose value is no text, and with `f` over the rest. */
function texts(v: unknown, keys: string[], f: (key: string, value: unknown) => unknown): unknown {
	if (!isObject(v)) return v
	return Object.fromEntries(Object.entries(v).filter(([k, x]) => !keys.includes(k) || typeof x === "string").map(([k, x]) => [k, f(k, x)]))
}

/** A schema (SPEC 7.2) without a `desc` that is no text; a field called `desc` stays. */
function plainSchema(schema: unknown): unknown {
	return texts(schema, ["desc"], (k, v) => {
		if (k === "items" || k === "values") return plainSchema(v)
		if (k === "fields") return texts(v, [], (_, field) => plainSchema(field))
		return k === "elems" && Array.isArray(v) ? v.map(plainSchema) : v
	})
}

/**
 * The methods of a node as the views need them: every `desc` and `usage` is a text or missing. A service
 * with a library from before SPEC 7.2 had languages sends a map language → text as it is.
 */
export function plainTexts(methods: MethodInfo[]): MethodInfo[] {
	const schemas = ["args", "input", "item", "result"]
	return methods.map((m) => texts(m, ["desc", "usage"], (k, v) => schemas.includes(k) ? plainSchema(v) : v) as MethodInfo)
}
