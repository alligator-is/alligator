/**
 * The "Log" workspace: what the app itself reports (its notifications, connects and disconnects) and the
 * audit logs (`admin.log`, SPEC 13) of the answering nodes in one list, newest first. Only shown, kept in
 * memory while the app runs, never written anywhere (SPEC 13.2).
 */
import type { NotificationEntry } from "../core/identities.ts"
import type { LogItem } from "./live.ts"

/** Where an entry comes from: the app, or a node by its connection id. */
export type LogSource = "app" | number
/** How serious: app entries by their intent, node entries by their kind. */
export type LogLevel = "error" | "warning" | "info"

export type LogRow = {
	time: number, source: LogSource, level: LogLevel,
	/** The app's intent ("success" …) or the node's log kind ("forbidden" …). */
	kind: string,
	text: string, peer?: string, ip?: string,
}

/** Node log kinds (SPEC 13) that mean something was refused; the node logs no errors of its own. */
const NODE_WARN = new Set(["forbidden", "busy", "rejected", "dropped"])

export function appRow(e: NotificationEntry): LogRow {
	const level: LogLevel = e.intent === "error" ? "error" : e.intent === "warning" ? "warning" : "info"
	return { time: e.time, source: "app", level, kind: e.intent, text: e.body ? `${e.title}: ${e.body}` : e.title }
}

export function nodeRow(node: number, e: LogItem): LogRow {
	const level: LogLevel = NODE_WARN.has(e.kind) ? "warning" : "info"
	return { time: e.time, source: node, level, kind: e.kind, text: e.detail, peer: e.peer, ip: e.ip }
}

export type LogFilter = {
	/** `"all"`, `"app"` or a connection id. */
	source: "all" | LogSource
	/** The least level shown: `"info"` all, `"warning"` warnings and errors, `"error"` only errors. */
	level: LogLevel
	text: string
	/** Entries before this time are hidden ("clear" in the view). */
	since: number
}
export const NO_FILTER: LogFilter = { source: "all", level: "info", text: "", since: 0 }

const RANK: Record<LogLevel, number> = { info: 0, warning: 1, error: 2 }

/** App and node entries together, filtered, newest first, at most `max`. */
export function mergeLog(app: NotificationEntry[], byNode: Record<number, LogItem[]>, filter: LogFilter, max = 1000): LogRow[] {
	const rows: LogRow[] = []
	if (filter.source === "all" || filter.source === "app") rows.push(...app.map(appRow))
	for (const [id, items] of Object.entries(byNode)) {
		const node = Number(id)
		if (filter.source === "all" || filter.source === node) rows.push(...items.map((e) => nodeRow(node, e)))
	}
	const f = filter.text.trim().toLowerCase()
	return rows
		.filter((r) => r.time >= filter.since && RANK[r.level] >= RANK[filter.level]
			&& (!f || [r.kind, r.text, r.peer, r.ip].some((x) => x?.toLowerCase().includes(f))))
		.sort((a, b) => b.time - a.time)
		.slice(0, max)
}

/** How many entries per level, for the chips above the list. */
export function levelCounts(rows: LogRow[]): Record<LogLevel, number> {
	const n: Record<LogLevel, number> = { error: 0, warning: 0, info: 0 }
	for (const r of rows) n[r.level]++
	return n
}

/** The rows as plain text lines (tab separated), for "copy"; `mask` hides IDs if they are hidden. */
export function logText(rows: LogRow[], sourceName: (s: LogSource) => string, mask: (s: string) => string = (s) => s): string {
	return rows.map((r) => [new Date(r.time).toISOString(), sourceName(r.source), r.kind, mask(r.text), r.peer ? mask(r.peer) : "", r.ip ?? ""].join("\t")).join("\n")
}
