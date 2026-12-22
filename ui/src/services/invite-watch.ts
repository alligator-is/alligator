/**
 * Waiting redemptions of all connected nodes that invite (PLANUNG 68.6 "Bestätigung", SPEC 11.1
 * `admin.invites.pending` with `live`): one live stream per node with `invite` in `node.json`, as one store,
 * so a dialog can ask the person while the inviting node waits (at most 110 s). Works headless.
 */
import { createStore, type ReadonlyStore } from "../core/store.ts"
import type { IDisposable } from "../core/service-container.ts"
import type { INetworkService, NodeEntry } from "../core/identities.ts"
import { openLive, type Live } from "./live.ts"
import { pendingNext, type InviteConfig, type Pending } from "./invitations.ts"

/** A waiting redemption at a node (connection id). */
export type NodePending = Pending & { node: number }

/** `invite` of a node from `admin.config.get` (null: invitations off, or not readable). */
export async function readInviteConfig(network: Pick<INetworkService, "call">, id: number): Promise<InviteConfig> {
	const c = await network.call(id, "admin.config.get", []) as { invite?: { groups?: unknown, confirm?: unknown } | null } | null
	const inv = c?.invite
	if (!inv || !Array.isArray(inv.groups)) return null
	return { groups: inv.groups.filter((g): g is string => typeof g === "string"), confirm: inv.confirm === true }
}

/** Whether the app may manage invitations at this node (admin rights, and the node knows the methods). */
export function invites(n: NodeEntry, method = "admin.invites.pending"): boolean {
	return n.problem === undefined && (n.methods ?? []).some((m) => m.name === method)
}

/**
 * Watches the nodes: for each one that invites a live stream of waiting redemptions; `onNew` for each new
 * one (to bring the app to the front). A node that leaves or stops inviting takes its items along.
 */
export function watchPending(network: INetworkService, onNew?: (p: NodePending) => void): IDisposable & { readonly pending: ReadonlyStore<NodePending[]>, check(): void } {
	const pending = createStore<NodePending[]>([])
	const lives = new Map<number, { live: Live<Pending>, off: () => void }>()
	const checking = new Set<number>()
	// nodes whose config said "no invitations" (checked again after a new connection, a new id)
	const without = new Set<number>()
	let disposed = false
	const publish = () => {
		const all: NodePending[] = []
		for (const [node, { live }] of lives) for (const p of live.state.get().items) all.push({ ...p, node })
		pending.set(all.sort((a, b) => a.since - b.since))
	}
	const stop = (id: number) => {
		const l = lives.get(id)
		if (!l) return
		l.off()
		l.live.dispose()
		lives.delete(id)
		publish()
	}
	const start = (id: number) => {
		const live = openLive<Pending>(network, id, "admin.invites.pending", [true], (items, item) => {
			const p = item as Pending
			const next = pendingNext(items, p)
			if (p.end === undefined && !items.some((x) => x.id === p.id && x.peer === p.peer)) queueMicrotask(() => onNew?.({ ...p, node: id }))
			return next
		})
		const off = live.state.subscribe(() => {
			const s = live.state.get()
			// a stream that ends (node stopped, error) is opened again with the next check
			if (s.status === "ended" || s.status === "error") { stop(id); without.delete(id) }
			else publish()
		})
		lives.set(id, { live, off })
	}
	const check = () => {
		if (disposed) return
		const nodes = network.nodes.get()
		const ids = new Set(nodes.map((n) => n.id))
		for (const id of [...lives.keys()]) if (!ids.has(id) || !invites(nodes.find((n) => n.id === id)!)) stop(id)
		for (const id of [...without]) if (!ids.has(id)) without.delete(id)
		for (const n of nodes) {
			if (!invites(n) || lives.has(n.id) || checking.has(n.id) || without.has(n.id)) continue
			checking.add(n.id)
			void readInviteConfig(network, n.id).then((c) => {
				checking.delete(n.id)
				if (disposed || !network.nodes.get().some((x) => x.id === n.id)) return
				if (c) start(n.id)
				else without.add(n.id)
			}, () => { checking.delete(n.id); without.add(n.id) })
		}
	}
	const off = network.nodes.subscribe(check)
	check()
	return {
		pending,
		/** Looks at every node again (after invitations were switched on). */
		check() { without.clear(); check() },
		dispose() {
			disposed = true
			off()
			for (const id of [...lives.keys()]) stop(id)
		},
	}
}
