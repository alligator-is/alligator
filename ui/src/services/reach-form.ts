/**
 * How a node is reached (PLANUNG OF6, OF7): the way of a connection and the peers it keeps connected for
 * the panel "Peers", and the form for `listen`, `ws` and `proxy` in the settings. Pure, for the panels and
 * tests. `admin.config.set` does not change `ws`, `proxy` and `connect` (SPEC 11.4), so the app writes them,
 * and `listen` with them, into `node.json`.
 */
import type { ConfigIssue } from "../core/identities.ts"
import type { PeerItem } from "./live.ts"

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const texts = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []

// ---- connections (OF6) ----

/** Where a connection runs: in this computer, in the local network, over the internet, over a relay. */
export type PeerWay = "here" | "lan" | "direct" | "relay"

const HERE = /^(127\.|::1$|local$)/
const LAN = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd]|fe[89ab])/i

/** The IP of `ip:port`, `[ip6]:port` or an IP alone (behind a reverse proxy, SPEC 3.1). */
const ipOf = (address: string) => /^\[([^\]]*)\]/.exec(address)?.[1] ?? (address.split(":").length === 2 ? address.split(":")[0]! : address)

/** The way of a connection from `via` and `address`; undefined with an older node (before SPEC 0.102). */
export function peerWay(p: Pick<PeerItem, "address" | "via">): PeerWay | undefined {
	if (p.via === undefined) return undefined
	if (p.via === "relay") return "relay"
	const ip = ipOf(p.address)
	return HERE.test(ip) ? "here" : LAN.test(ip) ? "lan" : "direct"
}

const TRANSPORTS: Record<string, string> = { tcp: "TCP", ws: "WebSocket", quic: "QUIC" }

/** What a direct connection runs over; nothing for a relay, in this computer, and with a node before SPEC 0.167. */
export const transportName = (p: Pick<PeerItem, "transport">): string | undefined => TRANSPORTS[p.transport ?? ""]

/**
 * The address this node dialed, for a kept peer: `ip:port` with TCP, a multiaddr with QUIC. None over a
 * relay, over WebSocket (the connection does not tell the path) and for a connection from outside, whose
 * port is not the one the peer listens on.
 */
export function dialedAddress(p: Pick<PeerItem, "address" | "via" | "transport" | "direction">): string | undefined {
	if (p.direction !== "out" || p.via !== "direct" || p.transport === "ws") return undefined
	if (p.transport !== "quic") return p.address
	const ip = ipOf(p.address)
	return `/${ip.includes(":") ? "ip6" : "ip4"}/${ip}/udp/${p.address.slice(p.address.lastIndexOf(":") + 1)}/quic-v1`
}

/** A kept peer as the running node reports it (`keep` in `admin.status`, SPEC 12.1). */
export type KeptState = { peer: string, state: string, retryInS?: number }

/** The kept peers of the running node; none is no entry in the status. */
export function keptStates(status: Record<string, unknown> | undefined): KeptState[] {
	return (Array.isArray(status?.keep) ? status.keep : []).flatMap((e): KeptState[] =>
		isMap(e) && typeof e.peer === "string" && typeof e.state === "string"
			? [{ peer: e.peer, state: e.state, ...(typeof e.retryInS === "number" ? { retryInS: e.retryInS } : {}) }] : [])
}

/** `state`: as the node reports it, or `next`: only in the file, from the next start on; `last`: only in the running node, until then. */
export type KeptRow = { peer: string, state: string, retryInS?: number }

/** The kept peers of the file (undefined: not to be read here) and of the running node in one list. */
export function keptRows(file: string[] | undefined, running: KeptState[]): KeptRow[] {
	if (!file) return running
	const of = (peer: string) => running.find((r) => r.peer === peer)
	return [
		...file.map((peer) => of(peer) ?? { peer, state: "next" }),
		...running.filter((r) => !file.includes(r.peer)).map(({ peer }) => ({ peer, state: "last" })),
	]
}

/** Whether the running node keeps other peers than its file says: it needs a new start. */
export const keptWaits = (rows: KeptRow[]): boolean => rows.some((r) => r.state === "next" || r.state === "last")

// ---- settings (OF7) ----

export type ProxyMode = "system" | "none" | "own"
/** The fields of the form; lists are one entry per line. */
export type ReachForm = { listen: string, origins: string, proxies: string, tls: boolean, cert: string, key: string, proxy: ProxyMode, proxyUrl: string }

const lines = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)

/** The form for the settings of a node (`admin.config.get`); undefined with an older node without `ws`. */
export function reachForm(config: Record<string, unknown>): ReachForm | undefined {
	const { ws, proxy } = config
	if (!isMap(ws)) return undefined
	const tls = isMap(ws.tls) ? ws.tls : undefined
	return {
		listen: texts(config.listen).join("\n"),
		origins: texts(ws.origins).join("\n"),
		proxies: texts(ws.trustedProxies).join("\n"),
		tls: tls !== undefined,
		cert: String(tls?.cert ?? ""),
		key: String(tls?.key ?? ""),
		proxy: proxy === false ? "none" : typeof proxy === "string" ? "own" : "system",
		proxyUrl: typeof proxy === "string" ? proxy : "",
	}
}

const wsOf = (f: ReachForm) => ({ origins: lines(f.origins), trustedProxies: lines(f.proxies), tls: f.tls ? { cert: f.cert.trim(), key: f.key.trim() } : null })
const proxyOf = (f: ReachForm) => f.proxy === "system" ? null : f.proxy === "none" ? false : f.proxyUrl.trim()
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** What goes into `node.json`: only the changed keys, `null` for a default (the key is taken out). */
export function reachChanges(now: ReachForm, next: ReachForm): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	if (!same(lines(now.listen), lines(next.listen))) out.listen = lines(next.listen)
	const ws = wsOf(next)
	if (!same(wsOf(now), ws)) out.ws = ws.origins.length || ws.trustedProxies.length || ws.tls ? ws : null
	if (!same(proxyOf(now), proxyOf(next))) out.proxy = proxyOf(next)
	return out
}

/** Number of changed settings of the form. */
export function reachCount(now: ReachForm, next: ReachForm): number {
	const [a, b] = [wsOf(now), wsOf(next)]
	return [[lines(now.listen), lines(next.listen)], [a.origins, b.origins], [a.trustedProxies, b.trustedProxies], [a.tls, b.tls], [proxyOf(now), proxyOf(next)]]
		.filter(([x, y]) => !same(x, y)).length
}

/** The part of the form a finding belongs to, and the line in a list (from 1). */
export function issueField(path: string): { field: "listen" | "origins" | "proxies" | "tls" | "proxy" | undefined, line?: number } {
	const m = /^(listen|ws\.origins|ws\.trustedProxies|ws\.tls|proxy)(?:\[(\d+)\])?(?:\.|$)/.exec(path)
	const field = m && ({ "listen": "listen", "ws.origins": "origins", "ws.trustedProxies": "proxies", "ws.tls": "tls", "proxy": "proxy" } as const)[m[1]!]
	return { field: field ?? undefined, ...(m?.[2] ? { line: Number(m[2]) + 1 } : {}) }
}

/** The findings for one part of the form as text; without a field: those for none of them. */
export function issuesOf(issues: ConfigIssue[], field: ReturnType<typeof issueField>["field"], t: (key: string, params?: Record<string, string | number>) => string): string | undefined {
	const list = issues.flatMap((i) => {
		const at = issueField(i.path)
		if (at.field !== field) return []
		return [at.line ? t("config.reach.line", { n: at.line, text: i.message }) : field ? i.message : `${i.path}: ${i.message}`]
	})
	return list.length ? list.join("\n") : undefined
}

/** Whether every address is for QUIC: nodes without it and networks that block UDP do not reach the node (SPEC 3.2). */
export function onlyQuic(f: ReachForm): boolean {
	const listen = lines(f.listen)
	return listen.length > 0 && listen.every((a) => /\/quic-v1(\/|$)/.test(a))
}

/** Entries that do nothing because no address is there for them: WebSocket, WebSocket with TLS. */
export function reachUnused(f: ReachForm): { ws: boolean, tls: boolean } {
	const listen = lines(f.listen)
	const tls = listen.some((a) => /\/(tls\/ws|wss)(\/|$)/.test(a))
	const ws = tls || listen.some((a) => /\/ws(\/|$)/.test(a))
	return { ws: !ws && lines(f.origins).length > 0, tls: !tls && f.tls }
}
