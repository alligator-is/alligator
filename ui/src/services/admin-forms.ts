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

/** What a group allows at the node, as a short help ("chat.send, chat.read, admin.*"). */
export function groupHelp(groups: Group[], name: string): string {
	const g = groups.find((x) => x.name === name)
	return g ? [...g.rights, ...g.prefixes.map((p) => p + "*")].join(", ") : ""
}

/** Scope of a root (PLANUNG BR1): only these method prefixes and groups count; `maxDays`: a token only if it ends within so many days (MD1). */
export type RootScope = { prefixes: string[], groups: string[], maxDays?: number }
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
		const s = scope as { prefixes?: unknown, groups?: unknown, maxDays?: unknown }
		const days = typeof s.maxDays === "number" ? { maxDays: s.maxDays } : {}
		return [{ id, scope: { prefixes: texts(s.prefixes), groups: texts(s.groups), ...days } }]
	})
}

/** What is typed for a scope: words (`""` for all methods) and the days, empty for no limit. */
export type ScopeForm = { all: boolean, prefixes: string, groups: string, maxDays: string }
/** The form for a scope; a root without one is unrestricted. */
export function scopeForm(s?: RootScope): ScopeForm {
	return {
		all: !s,
		prefixes: (s?.prefixes ?? []).map((p) => (p === "" ? '""' : p)).join(" "),
		groups: (s?.groups ?? []).join(" "),
		maxDays: s?.maxDays === undefined ? "" : String(s.maxDays),
	}
}

/** Most days in `maxDays` of a scope, as in the library. */
export const MAX_SCOPE_DAYS = 365
/** Whether the days are empty or a whole number that a node takes. */
export function daysValid(maxDays: string): boolean {
	const d = maxDays.trim()
	return d === "" || (/^\d{1,3}$/.test(d) && Number(d) >= 1 && Number(d) <= MAX_SCOPE_DAYS)
}

/** A scope as JSON text; `null` when unrestricted. */
export function scopeText(f: ScopeForm): string {
	if (f.all) return "null"
	const prefixes = words(f.prefixes).map((w) => (w === '""' ? "" : w))
	const days = f.maxDays.trim()
	return JSON.stringify({ prefixes, groups: words(f.groups), ...(days ? { maxDays: Number(days) } : {}) })
}

/** A scope for display: prefixes with `*`, groups as they are; `-` for an empty list. */
export function scopeLine(s: RootScope): [string, string] {
	const list = (xs: string[]) => (xs.length ? xs.join(" ") : "-")
	return [list(s.prefixes.map((p) => p + "*")), list(s.groups)]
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

/** A group as the network has it: the version most nodes keep, where it is, where it is missing or different. */
export type NetGroup = Group & { on: number[], missing: number[], differs: number[] }

const groupKey = (g: Group) => JSON.stringify([[...g.rights].sort(), [...g.prefixes].sort()])

/**
 * The groups of several nodes (connection id → its groups) as one list by name: a permission carries only
 * the name, so the same name should mean the same on every node. The version most nodes keep is shown.
 */
export function mergeGroups(byNode: Record<number, Group[]>): NetGroup[] {
	const ids = Object.keys(byNode).map(Number)
	const names = [...new Set(ids.flatMap((id) => byNode[id]!.map((g) => g.name)))].sort((a, b) => a.localeCompare(b))
	return names.map((name) => {
		const having = ids.map((id) => ({ id, g: byNode[id]!.find((x) => x.name === name) })).filter((x): x is { id: number, g: Group } => !!x.g)
		const counts = new Map<string, { g: Group, n: number }>()
		for (const { g } of having) { const k = groupKey(g); const c = counts.get(k); counts.set(k, { g: c?.g ?? g, n: (c?.n ?? 0) + 1 }) }
		const main = [...counts.values()].sort((a, b) => b.n - a.n)[0]!.g
		const key = groupKey(main)
		return {
			name, rights: main.rights, prefixes: main.prefixes,
			on: having.map((x) => x.id),
			missing: ids.filter((id) => !having.some((x) => x.id === id)),
			differs: having.filter((x) => groupKey(x.g) !== key).map((x) => x.id),
		}
	})
}
