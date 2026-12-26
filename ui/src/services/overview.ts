/**
 * What the overview shows (PLANUNG 61, step 5.7), as plain functions of the services' state: the warnings,
 * the numbers at the top and where the network graph puts its points. Everything here works headless.
 */
import type { IssuedEntry, NodeEntry, RootInfo, RunNode, MetricSample } from "../core/identities.ts"
import { dhtWeakKey } from "./app-key.ts"
import { isAccess } from "./live.ts"
import { mainlineWeakKey } from "./mainline.ts"

/** A root about to lock itself is shown from this many seconds on. */
export const ROOT_SOON_S = 120
/** A token is shown as running out this many ms before it does. */
export const TOKEN_SOON_MS = 7 * 24 * 3600_000

/** A warning: a text key with its values, and what it is about (to open it). */
export type Warning = { level: "error" | "warning", key: string, params: Record<string, string | number>, about?: { node?: number, run?: number } }

/** Warnings from the state of the app: failed nodes, nodes that don't answer, a DHT on another port, a pkarr relay without the entry, a DHT with an app key that can be guessed, roots about to lock, tokens running out. */
export function warnings(input: { nodes: NodeEntry[], run: RunNode[], roots: RootInfo[], issued: IssuedEntry[], now: number }): Warning[] {
	const out: Warning[] = []
	for (const n of input.run) {
		if (n.state === "failed") out.push({ level: "error", key: "overview.warn.runFailed", params: { path: n.path }, about: { run: n.id } })
		else if (n.state === "ended" && n.exit !== 0) out.push({ level: "warning", key: "overview.warn.runEnded", params: { path: n.path, exit: n.exit ?? "?" }, about: { run: n.id } })
		else if (n.state === "running" && n.dhtPort !== null && n.dhtPortTaken !== null) {
			out.push({ level: "warning", key: "overview.warn.dhtPort", params: { path: n.path, port: n.dhtPort, taken: n.dhtPortTaken }, about: { run: n.id } })
		}
		if (n.state === "running" && n.pkarrError !== null) out.push({ level: "warning", key: "overview.warn.pkarr", params: { path: n.path, text: n.pkarrError }, about: { run: n.id } })
	}
	for (const n of input.run) {
		if (n.state === "running" && n.appKeyName) out.push({ level: "warning", key: "overview.warn.keyName", params: { path: n.path, name: n.appKeyName }, about: { run: n.id } })
	}
	for (const n of input.nodes) {
		const s = n.status as { mainline?: unknown, dht?: unknown } | undefined
		if (mainlineWeakKey(s?.mainline)) out.push({ level: "warning", key: "overview.warn.mainlineKey", params: { to: n.to }, about: { node: n.id } })
		else if (dhtWeakKey(s?.dht)) out.push({ level: "warning", key: "overview.warn.dhtKey", params: { to: n.to }, about: { node: n.id } })
		if (n.problem === undefined) continue
		// 403: the node answers, but no longer lets this app in (e.g. token revoked, R8)
		const p = n.problem as { code?: unknown, params?: { code?: unknown } }
		if (String(p?.params?.code) === "403") out.push({ level: "warning", key: "overview.warn.forbidden", params: { to: n.to }, about: { node: n.id } })
		else out.push({ level: "error", key: "overview.warn.noAnswer", params: { to: n.to }, about: { node: n.id } })
	}
	for (const r of input.roots) {
		if (r.locksInS !== undefined && r.locksInS <= ROOT_SOON_S) out.push({ level: "warning", key: "overview.warn.rootLocks", params: { path: r.path, s: r.locksInS } })
	}
	for (const e of input.issued) {
		if (e.revokedMs !== undefined || e.expiresMs <= input.now) continue
		if (e.expiresMs - input.now <= TOKEN_SOON_MS) {
			out.push({ level: "warning", key: "overview.warn.tokenSoon", params: { holder: e.holder, days: Math.max(0, Math.ceil((e.expiresMs - input.now) / 86400_000)) } })
		}
	}
	return out
}

/** The numbers at the top of the overview. */
export function counts(input: { nodes: NodeEntry[], run: RunNode[], roots: RootInfo[], issued: IssuedEntry[], now: number }) {
	return {
		connected: input.nodes.length,
		local: input.nodes.filter((n) => n.kind === "local").length,
		network: input.nodes.filter((n) => n.kind === "network").length,
		running: input.run.filter((n) => n.state === "running" || n.state === "starting").length,
		started: input.run.length,
		roots: input.roots.length,
		tokensActive: input.issued.filter((e) => e.revokedMs === undefined && e.expiresMs > input.now).length,
		tokensRevoked: input.issued.filter((e) => e.revokedMs !== undefined).length,
	}
}

/** A point of the network graph. `kind`: the app, a connected node, or a peer only known from a node's connections. */
export type GraphPoint = { id: string, kind: "app" | "node" | "peer", x: number, y: number, node?: number }
/** A line of the graph: `local` (the app's local transport), `network` (the app over the network), `peer` (a node's connection). */
export type GraphLine = { from: string, to: string, kind: "local" | "network" | "peer", problem?: boolean }

/**
 * Lays out the graph in a `width`×`height` area: the app in the middle, the connected nodes on a ring
 * around it, the other peers of each node on a small arc outside that node. Peers that are the app or a
 * connected node become lines between those points; lines appear once.
 */
export function layoutGraph(input: {
	appIds: string[], nodes: Pick<NodeEntry, "id" | "peer" | "kind" | "problem">[], peersOf: Record<number, string[]>, width: number, height: number,
}): { points: GraphPoint[], lines: GraphLine[] } {
	const { width, height } = input
	const cx = width / 2, cy = height / 2
	const app = input.appIds[0] ?? "app"
	const points: GraphPoint[] = [{ id: app, kind: "app", x: cx, y: cy }]
	const lines: GraphLine[] = []
	const seen = new Set<string>()
	const addLine = (l: GraphLine) => {
		const key = [l.from, l.to].sort().join(" ")
		if (seen.has(key) || l.from === l.to) return
		seen.add(key)
		lines.push(l)
	}
	// the same node may be connected twice (local and over the network): one point
	const nodePeers = [...new Set(input.nodes.map((n) => n.peer))]
	const r = Math.min(width, height) * 0.3
	const angleOf = new Map<string, number>()
	nodePeers.forEach((peer, i) => {
		const a = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, nodePeers.length)
		angleOf.set(peer, a)
		const first = input.nodes.find((n) => n.peer === peer)!
		points.push({ id: peer, kind: "node", x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), node: first.id })
	})
	for (const n of input.nodes) addLine({ from: app, to: n.peer, kind: n.kind, problem: n.problem !== undefined })
	const known = new Set([...input.appIds, ...nodePeers])
	const outer = new Map<string, true>()
	for (const n of input.nodes) {
		const peers = input.peersOf[n.id] ?? []
		const others = peers.filter((p) => !known.has(p) && !outer.has(p))
		const a = angleOf.get(n.peer) ?? 0
		const nx = cx + r * Math.cos(a), ny = cy + r * Math.sin(a)
		const pr = Math.min(width, height) * 0.16
		others.forEach((p, i) => {
			const spread = Math.min(Math.PI * 0.9, 0.45 * Math.max(0, others.length - 1))
			const pa = a + (others.length > 1 ? -spread / 2 + (spread * i) / (others.length - 1) : 0)
			outer.set(p, true)
			points.push({ id: p, kind: "peer", x: nx + pr * Math.cos(pa), y: ny + pr * Math.sin(pa) })
		})
		for (const p of peers) {
			// the app's own network connection shows up as a peer of the node: already drawn
			if (input.appIds.includes(p)) continue
			addLine({ from: n.peer, to: p, kind: "peer" })
		}
	}
	return { points, lines }
}

/** The points of a sparkline in a `width`×`height` box (y grows downwards), scaled to the largest value (at least 1). */
export function sparkline(values: number[], width: number, height: number, top?: number): string {
	if (values.length === 0) return ""
	const max = top ?? Math.max(1, ...values)
	const step = values.length > 1 ? width / (values.length - 1) : 0
	return values.map((v, i) => `${(i * step).toFixed(1)},${(height - (v / max) * (height - 2) - 1).toFixed(1)}`).join(" ")
}

/** Seconds as "m:ss" (or "h:mm:ss"). */
export function clock(s: number): string {
	const t = Math.max(0, Math.round(s))
	const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60
	const mm = h ? String(m).padStart(2, "0") : String(m)
	return `${h ? h + ":" : ""}${mm}:${String(sec).padStart(2, "0")}`
}

/** Active tokens (not revoked, not expired), the next to expire first; at most `max`. */
export function nextExpiring(issued: IssuedEntry[], now: number, max = 5): IssuedEntry[] {
	return issued.filter((e) => e.revokedMs === undefined && e.expiresMs > now).sort((a, b) => a.expiresMs - b.expiresMs).slice(0, max)
}

/** Time left as "3 d", "5 h", "12 min" or "40 s" (nothing left: "0 s"). */
export function leftText(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000))
	if (s >= 86400) return `${Math.floor(s / 86400)} d`
	if (s >= 3600) return `${Math.floor(s / 3600)} h`
	if (s >= 60) return `${Math.floor(s / 60)} min`
	return `${s} s`
}

/** The log entries of several nodes, newest first, each with its node; at most `max`, without mere accesses. */
export function latestEvents<T extends { time: number, kind: string }>(byNode: Record<number, T[]>, max = 8): (T & { node: number })[] {
	return Object.entries(byNode).flatMap(([id, items]) => items.filter((e) => !isAccess(e)).map((e) => ({ ...e, node: Number(id) })))
		.sort((a, b) => b.time - a.time).slice(0, max)
}

/**
 * Connections of all nodes added up over time, for the overview's chart: the series of each node aligned
 * at their newest sample (the metrics service samples all nodes in one rhythm), as long as the longest.
 */
export function totalSeries(samples: Record<number, MetricSample[]>, ids: number[]): number[] {
	const lists = ids.map((id) => samples[id] ?? []).filter((l) => l.length > 0)
	const length = Math.max(0, ...lists.map((l) => l.length))
	const out: number[] = []
	for (let i = 0; i < length; i++) {
		out.push(lists.reduce((sum, l) => {
			const j = l.length - length + i
			return j >= 0 ? sum + l[j]!.connections : sum
		}, 0))
	}
	return out
}
