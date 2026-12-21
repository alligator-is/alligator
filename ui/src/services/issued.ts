/**
 * The tokens this app issued (PLANUNG 61, step 5.7): as a timeline (issued → expires, revoked ones end
 * early) and as a matrix of who holds which rights. Pure functions of the list in the signing service.
 */
import type { IssuedEntry } from "../core/identities.ts"

/** State of an issued token at `now`. */
export type IssuedState = "valid" | "expired" | "revoked"

export function issuedState(e: IssuedEntry, now: number): IssuedState {
	return e.revokedMs !== undefined ? "revoked" : e.expiresMs <= now ? "expired" : "valid"
}

/** A bar of the timeline: from/to in percent of the whole span. */
export type Bar = { entry: IssuedEntry, from: number, to: number, state: IssuedState }

/** The timeline: span from the first issue to the last end (at least up to `now`), `now` in percent, one bar per token. */
export function timeline(entries: IssuedEntry[], now: number): { start: number, end: number, now: number, bars: Bar[] } {
	if (entries.length === 0) return { start: now, end: now, now: 0, bars: [] }
	const endOf = (e: IssuedEntry) => e.revokedMs ?? e.expiresMs
	const start = Math.min(now, ...entries.map((e) => e.issuedMs))
	const end = Math.max(now, ...entries.map(endOf))
	const span = Math.max(1, end - start)
	const pct = (t: number) => Math.round(((t - start) / span) * 1000) / 10
	return {
		start, end, now: pct(now),
		bars: entries.map((entry) => ({ entry, from: pct(entry.issuedMs), to: Math.max(pct(entry.issuedMs) + 0.5, pct(endOf(entry))), state: issuedState(entry, now) })),
	}
}

/** A column of the rights matrix: a right, a prefix (shown with `*`) or a group. */
export type RightColumn = { kind: "right" | "prefix" | "group", name: string }

const columnKey = (c: RightColumn) => `${c.kind}:${c.name}`

/**
 * Who holds which rights: a row per holder, a column per right, prefix and group of their tokens. Only valid
 * tokens unless `all`; a holder with several tokens gets the union.
 */
export function rightsMatrix(entries: IssuedEntry[], now: number, all = false): { columns: RightColumn[], rows: { holder: string, cells: Set<string>, tokens: number }[] } {
	const used = entries.filter((e) => all || issuedState(e, now) === "valid")
	const columns = new Map<string, RightColumn>()
	const rows = new Map<string, { holder: string, cells: Set<string>, tokens: number }>()
	for (const e of used) {
		const row = rows.get(e.holder) ?? { holder: e.holder, cells: new Set<string>(), tokens: 0 }
		row.tokens++
		const add = (c: RightColumn) => {
			columns.set(columnKey(c), c)
			row.cells.add(columnKey(c))
		}
		e.rights.forEach((name) => add({ kind: "right", name }))
		e.prefixes.forEach((name) => add({ kind: "prefix", name }))
		e.groups.forEach((name) => add({ kind: "group", name }))
		rows.set(e.holder, row)
	}
	const order = { right: 0, prefix: 1, group: 2 }
	return {
		columns: [...columns.values()].sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name)),
		rows: [...rows.values()],
	}
}

/** Key of a column in a row's `cells`. */
export { columnKey }
