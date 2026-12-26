/**
 * The one list of nodes in the area "Nodes": nodes started on this computer and connected nodes, joined
 * where a started node is connected locally (same `node.json`) or one node is reached twice (same peer ID).
 * Pure, for the panel and tests.
 */
import type { NodeEntry, RunNode } from "../core/identities.ts"
import { nodeName } from "./run-forms.ts"

/** A row: a node on this computer (`run`, maybe connected) or one connected elsewhere (`conn` only). */
export type NodeRow = { key: string, name: string, here: boolean, run?: RunNode, conn?: NodeEntry, also?: NodeEntry[] }

/** Paths compared without case and with one kind of slash (Windows). */
export const samePath = (a: string, b: string) => a.trim().replaceAll("\\", "/").toLowerCase() === b.trim().replaceAll("\\", "/").toLowerCase()

/** One entry per node, its newest start (`run` lists the newest first): a node started again, e.g. with another engine, is one node. */
export const newestRuns = (run: RunNode[]): RunNode[] => run.filter((r, i) => !run.slice(0, i).some((x) => samePath(x.path, r.path)))

/** Started nodes first (newest first, as `run` lists them), then the other connections. */
export function nodeRows(run: RunNode[], conns: NodeEntry[]): NodeRow[] {
	const used = new Set<number>()
	const here = newestRuns(run).map((r): NodeRow => {
		const conn = conns.find((c) => c.kind === "local" && !used.has(c.id) && samePath(c.to, r.path))
		if (conn) used.add(conn.id)
		return { key: `run:${r.id}`, name: nodeName(r.path), here: true, run: r, conn }
	})
	const other: NodeRow[] = []
	// local connections first: of two connections to the same node, the one on this computer is the row
	const rest = conns.filter((c) => !used.has(c.id)).sort((a, b) => Number(b.kind === "local") - Number(a.kind === "local"))
	for (const c of rest) {
		// the same node (same peer ID) reached a second way, e.g. a remembered connection: one row
		const same = [...here, ...other].find((row) => (row.run?.peer ?? row.conn?.peer) === c.peer)
		if (same) { same.also = [...(same.also ?? []), c]; continue }
		other.push({ key: `conn:${c.id}`, name: c.kind === "local" ? nodeName(c.to) : "", here: c.kind === "local", conn: c })
	}
	const order = new Map(conns.map((c, i) => [c.id, i]))
	return [...here, ...other.sort((a, b) => order.get(a.conn!.id)! - order.get(b.conn!.id)!)]
}

/** Started nodes that run, offer the local transport and are not connected yet: the app connects them. */
export function toConnect(run: RunNode[], conns: NodeEntry[], tried: ReadonlySet<number>): RunNode[] {
	return run.filter((r) => r.state === "running" && r.local && !tried.has(r.id)
		&& !conns.some((c) => c.kind === "local" && samePath(c.to, r.path)))
}

/** Local connections whose started node has stopped: the app closes them. */
export function toDisconnect(run: RunNode[], conns: NodeEntry[]): NodeEntry[] {
	return conns.filter((c) => c.kind === "local" && run.some((r) => samePath(c.to, r.path) && r.state !== "running" && r.state !== "starting")
		&& !run.some((r) => samePath(c.to, r.path) && (r.state === "running" || r.state === "starting")))
}

/**
 * Listen address for one more node on this computer: like the first one given (same host and transport; one
 * for QUIC only if there is no other, because not every node has QUIC), on the port after the highest in use, so it does not collide with the nodes already there. Empty when
 * none is given (the node's default then).
 */
export function nextListen(inUse: string[]): string {
	const re = /^(\/ip[46]\/[^/]+\/(?:tcp|udp)\/)(\d+)(.*)$/
	const found = inUse.map((a) => re.exec(a.trim())).filter((m): m is RegExpExecArray => m !== null)
	if (found.length === 0) return ""
	const port = Math.max(...found.map((m) => Number(m[2]))) + 1
	const like = found.find((m) => m[1]!.endsWith("/tcp/")) ?? found[0]!
	return port > 65535 ? "" : `${like[1]}${port}${like[3]}`
}
