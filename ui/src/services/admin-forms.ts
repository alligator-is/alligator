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

/** One right of a group as the editor shows it: a method, or a prefix (all methods starting with it). */
export type Right = { kind: "method" | "prefix", value: string }

/** What was typed: `chat.*` or `chat.` is the prefix `chat.`, anything else a method; `undefined` if empty or invalid. */
export function parseRight(text: string): Right | undefined {
	const v = text.trim()
	if (!v || /\s/.test(v)) return undefined
	if (v.endsWith(".*")) return v.length > 2 ? { kind: "prefix", value: v.slice(0, -1) } : undefined
	if (v.endsWith(".")) return v.length > 1 ? { kind: "prefix", value: v } : undefined
	if (v.includes("*")) return undefined
	return { kind: "method", value: v }
}

/** The text of a right in the editor: `chat.*` for a prefix. */
export const rightText = (r: Right) => r.kind === "prefix" ? `${r.value}*` : r.value

/**
 * Suggestions for the rights field while typing: the known methods and their prefixes (`chat.*` for
 * `chat.send`, also `admin.*`), matching the text anywhere, those starting with it first, without the
 * ones already chosen; what was typed itself comes last if it is valid and not known.
 */
export function rightSuggestions(methods: string[], query: string, chosen: Right[], max = 12): Right[] {
	const known: Right[] = []
	const seen = new Set<string>()
	const add = (r: Right) => { const k = rightText(r); if (!seen.has(k)) { seen.add(k); known.push(r) } }
	for (const m of [...new Set(methods)].filter((m) => !m.startsWith("$")).sort()) {
		const parts = m.split(".")
		for (let i = 1; i < parts.length; i++) add({ kind: "prefix", value: parts.slice(0, i).join(".") + "." })
		add({ kind: "method", value: m })
	}
	const taken = new Set(chosen.map(rightText))
	const q = query.trim().toLowerCase()
	const open = known.filter((r) => !taken.has(rightText(r)) && rightText(r).toLowerCase().includes(q))
	const first = open.filter((r) => rightText(r).toLowerCase().startsWith(q))
	const list = [...first, ...open.filter((r) => !first.includes(r))]
	const typed = parseRight(query)
	if (!typed || seen.has(rightText(typed)) || taken.has(rightText(typed))) return list.slice(0, max)
	return [...list.slice(0, max - 1), typed]
}

/** The rights of a group as `admin.groups.set` takes them: methods and prefixes apart. */
export function splitRights(rights: Right[]): { rights: string[], prefixes: string[] } {
	return { rights: rights.filter((r) => r.kind === "method").map((r) => r.value), prefixes: rights.filter((r) => r.kind === "prefix").map((r) => r.value) }
}

/** A group name: letters, digits, `-`, `_`, `.`, `:`; no spaces. */
export const validGroupName = (name: string) => /^[\p{L}\p{N}_.:-]+$/u.test(name.trim())
