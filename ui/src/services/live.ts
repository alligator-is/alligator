/**
 * Live lists from streams (PLANUNG 61, step 5.2): `admin.peers` and `admin.log` with `live`. The
 * state is a store, so the views only render it; everything here works headless.
 */
import { createStore, type ReadonlyStore } from "../core/store.ts"
import type { IDisposable } from "../core/service-container.ts"
import type { AppError, INetworkService, StreamEvent } from "../core/identities.ts"

/** State of a live list. */
export type LiveState<T> = {
	items: T[]
	/** "opening" until the node answers, "live" with items flowing, "ended" or "error" at the end. */
	status: "opening" | "live" | "ended" | "error"
	error?: AppError | unknown
}

/** How an item changes the list. */
export type Reducer<T> = (items: T[], item: unknown) => T[]

/** A live list: its state, and `dispose` to end the stream. */
export type Live<T> = IDisposable & { readonly state: ReadonlyStore<LiveState<T>> }

/** Opens `method` as a stream and keeps the list in a store; disposing ends the stream. */
export function openLive<T>(network: INetworkService, id: number, method: string, args: unknown[], reduce: Reducer<T>): Live<T> {
	const state = createStore<LiveState<T>>({ items: [], status: "opening" })
	let stream: IDisposable | undefined
	let disposed = false
	const onEvent = (e: StreamEvent) => {
		if ("item" in e) state.set((s) => ({ ...s, status: "live", items: reduce(s.items, e.item) }))
		else if ("end" in e) state.set((s) => ({ ...s, status: "ended" }))
		else if ("error" in e) state.set((s) => ({ ...s, status: "error", error: e.error }))
	}
	network.openStream(id, method, args, onEvent).then((s) => {
		if (disposed) s.dispose()
		else {
			stream = s
			state.set((st) => st.status === "opening" ? { ...st, status: "live" } : st)
		}
	}, (error: unknown) => state.set((s) => ({ ...s, status: "error", error })))
	return {
		state,
		dispose() {
			disposed = true
			stream?.dispose()
		},
	}
}

/** A connection of the node, item of `admin.peers` (SPEC 11.1). */
export type PeerItem = {
	"peer-id": string
	address: string
	since: number
	direction: "in" | "out"
	"open-calls": number
	/** Way of the connection and whether the node keeps this peer connected (SPEC 12.1); missing with an older node. */
	via?: "direct" | "relay"
	/** What it runs over (since SPEC 0.167): `tcp`, `ws`, `quic`, `local` or `relay`. */
	transport?: string
	keep?: boolean
	end?: number
}

const peerKey = (p: PeerItem) => `${p["peer-id"]} ${p.since} ${p.address}`

/** `admin.peers`: an item with `end` removes the connection, others replace or add it. */
export const peersReducer: Reducer<PeerItem> = (items, item) => {
	const p = item as PeerItem
	const key = peerKey(p)
	const rest = items.filter((x) => peerKey(x) !== key)
	if (p.end !== undefined) return rest
	const i = items.findIndex((x) => peerKey(x) === key)
	if (i < 0) return [...items, p]
	const copy = items.slice()
	copy[i] = p
	return copy
}

/** An entry of the audit log, item of `admin.log`: `[time ms, kind, peer, ip, detail]` (SPEC 13). */
export type LogItem = { time: number, kind: string, peer?: string, ip?: string, detail: string }

/** Reads a log item; peer pseudonyms as hex without the `hex:` prefix. */
export function logItem(item: unknown): LogItem {
	const [time, kind, peer, ip, detail] = Array.isArray(item) ? item : []
	const text = (v: unknown) => typeof v === "string" ? v : undefined
	return {
		time: typeof time === "number" ? time : 0,
		kind: text(kind) ?? "",
		peer: text(peer)?.replace(/^hex:/, ""),
		ip: text(ip),
		detail: text(detail) ?? "",
	}
}

/** Kinds of log entries the app has a text for (SPEC 9.3). */
const LOG_KINDS = new Set(["forbidden", "busy", "token", "conn", "rejected", "invite", "dropped", "open", "call"])

/** The kind of a log entry in words; one this app does not know with its name (PLANUNG LF13). */
export const logKindText = (kind: string, t: (key: string) => string): string => LOG_KINDS.has(kind) ? t(`log.kind.${kind}`) : kind

/** Allowed connections and calls (`log.access`): many, and none of them needs a look. */
export const isAccess = (e: { kind: string }): boolean => e.kind === "open" || e.kind === "call"

/**
 * `admin.log`: newest last, at most `max` entries. The oldest access falls out first, so that many
 * accesses displace nothing here either (PLANUNG LF12).
 */
export const logReducer = (max: number): Reducer<LogItem> => (items, item) => {
	const next = [...items, logItem(item)]
	if (next.length > max) next.splice(Math.max(0, next.findIndex(isAccess)), 1)
	return next
}

/** Log entries whose kind, peer, IP or detail contain `filter` (case ignored); with `kind` only that kind. */
export function filterLog(items: LogItem[], filter: string, kind = ""): LogItem[] {
	const f = filter.trim().toLowerCase()
	if (!f && !kind) return items
	return items.filter((e) => (!kind || e.kind === kind) && (!f || [e.kind, e.peer, e.ip, e.detail].some((x) => x?.toLowerCase().includes(f))))
}

/** The kinds that occur in the log, sorted, with how often. */
export function logKinds(items: LogItem[]): { kind: string, n: number }[] {
	const counts = new Map<string, number>()
	for (const e of items) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1)
	return [...counts].map(([kind, n]) => ({ kind, n })).sort((a, b) => a.kind.localeCompare(b.kind))
}
