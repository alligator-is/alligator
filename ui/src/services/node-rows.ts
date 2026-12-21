/**
 * The one list of nodes in the area "Nodes": nodes started on this computer and connected nodes, joined
 * where a started node is connected locally (same `node.json`). Pure, for the panel and tests.
 */
import type { NodeEntry, RunNode } from "../core/identities.ts"
import { nodeName } from "./run-forms.ts"

/** A row: a node on this computer (`run`, maybe connected) or one connected elsewhere (`conn` only). */
export type NodeRow = { key: string, name: string, here: boolean, run?: RunNode, conn?: NodeEntry }

/** Paths compared without case and with one kind of slash (Windows). */
export const samePath = (a: string, b: string) => a.trim().replaceAll("\\", "/").toLowerCase() === b.trim().replaceAll("\\", "/").toLowerCase()

/** Started nodes first (newest first, as `run` lists them), then the other connections. */
export function nodeRows(run: RunNode[], conns: NodeEntry[]): NodeRow[] {
	const used = new Set<number>()
	const here = run.map((r): NodeRow => {
		const conn = conns.find((c) => c.kind === "local" && !used.has(c.id) && samePath(c.to, r.path))
		if (conn) used.add(conn.id)
		return { key: `run:${r.id}`, name: nodeName(r.path), here: true, run: r, conn }
	})
	const other = conns.filter((c) => !used.has(c.id)).map((c): NodeRow => ({ key: `conn:${c.id}`, name: c.kind === "local" ? nodeName(c.to) : "", here: c.kind === "local", conn: c }))
	return [...here, ...other]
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
 * Listen address for one more node on this computer: like the first one given (same host and transport),
 * on the port after the highest in use, so it does not collide with the nodes already there. Empty when
 * none is given (the node's default then).
 */
export function nextListen(inUse: string[]): string {
	const re = /^(\/ip[46]\/[^/]+\/(?:tcp|udp)\/)(\d+)(.*)$/
	const found = inUse.map((a) => re.exec(a.trim())).filter((m): m is RegExpExecArray => m !== null)
	if (found.length === 0) return ""
	const port = Math.max(...found.map((m) => Number(m[2]))) + 1
	return port > 65535 ? "" : `${found[0]![1]}${port}${found[0]![3]}`
}
