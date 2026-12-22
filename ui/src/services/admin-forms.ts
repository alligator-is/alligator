/**
 * Inputs of the admin views as the node wants them (SPEC 11.1), like the command `alligator node …`:
 * pure functions, tested headless.
 */

/** Words of an input separated by spaces or commas (rights, prefixes). */
export function words(text: string): string[] {
	return text.split(/[\s,]+/).filter((w) => w.length > 0)
}

/** A value as the user types it: JSON if it reads as JSON, else the text itself. */
export function inputValue(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return text
	}
}

/**
 * Lines `key=value` (also `limits.key=value`) as the map for `admin.config.set`, like
 * `alligator node config set`; `undefined` for a line without `key=`. Empty lines are skipped.
 */
export function configArgs(text: string): Record<string, unknown> | undefined {
	const out: Record<string, unknown> = {}
	for (const raw of text.split("\n")) {
		const line = raw.trim()
		if (!line) continue
		const i = line.indexOf("=")
		if (i < 1) return undefined
		const keys = line.slice(0, i).trim().split(".")
		let m = out
		for (const k of keys.slice(0, -1)) {
			const next = m[k]
			if (typeof next !== "object" || next === null || Array.isArray(next)) m[k] = {}
			m = m[k] as Record<string, unknown>
		}
		m[keys[keys.length - 1]!] = inputValue(line.slice(i + 1).trim())
	}
	return out
}

/** A map as lines `key = value` with nested keys joined by `.` (to show `admin.config.get`). */
export function flatten(value: unknown, prefix = ""): [string, string][] {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return [[prefix, typeof value === "string" ? value : JSON.stringify(value)]]
	}
	return Object.entries(value).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k))
}

/** A group of `admin.groups.ls`: `[name, rights, prefixes]`. */
export type Group = { name: string, rights: string[], prefixes: string[] }

/** Reads the groups of `admin.groups.ls`. */
export function groups(value: unknown): Group[] {
	if (!Array.isArray(value)) return []
	const texts = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
	return value.filter(Array.isArray).map(([name, rights, prefixes]) => ({
		name: typeof name === "string" ? name : "",
		rights: texts(rights),
		prefixes: texts(prefixes),
	}))
}

/** Scope of a root (PLANUNG BR1): only these method prefixes and groups count. */
export type RootScope = { prefixes: string[], groups: string[] }
/** A root of `admin.roots.info`; without `scope` unrestricted. */
export type RootInfo = { id: string, scope?: RootScope }

/** Reads the roots of the `roots.info` operation (IDs in text form). */
export function rootInfos(value: unknown): RootInfo[] {
	if (!Array.isArray(value)) return []
	const texts = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
	return value.flatMap((r) => {
		if (typeof r !== "object" || r === null || typeof (r as { id?: unknown }).id !== "string") return []
		const { id, scope } = r as { id: string, scope?: unknown }
		if (typeof scope !== "object" || scope === null) return [{ id }]
		const s = scope as { prefixes?: unknown, groups?: unknown }
		return [{ id, scope: { prefixes: texts(s.prefixes), groups: texts(s.groups) } }]
	})
}

/** A scope from two inputs (words, `""` for all methods) as JSON text; `null` when unrestricted. */
export function scopeText(unrestricted: boolean, prefixes: string, groups: string): string {
	if (unrestricted) return "null"
	const p = words(prefixes).map((w) => (w === '""' ? "" : w))
	return JSON.stringify({ prefixes: p, groups: words(groups) })
}

/** A scope for display: prefixes with `*`, groups as they are; `-` for an empty list. */
export function scopeLine(s: RootScope): [string, string] {
	const list = (xs: string[]) => (xs.length ? xs.join(" ") : "-")
	return [list(s.prefixes.map((p) => p + "*")), list(s.groups)]
}
