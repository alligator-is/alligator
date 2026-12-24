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

/** Methods whose name or shown description contains `filter` (case ignored), sorted by name. */
export function filterMethods(methods: MethodInfo[], filter: string, t: Translate): MethodInfo[] {
	const f = filter.trim().toLowerCase()
	return methods
		.filter((m) => !f || m.name.toLowerCase().includes(f) || (methodDesc(m, t) ?? "").toLowerCase().includes(f))
		.sort((a, b) => a.name.localeCompare(b.name))
}
