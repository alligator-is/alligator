import { defineService } from "../core/service-container.ts"
import { createStore, subscribeAll } from "../core/store.ts"
import {
	NetworkServiceIdentity, RunServiceIdentity, SelectionServiceIdentity, type INetworkService, type IRunService, type ISelectionService, type NodeEntry,
} from "../core/identities.ts"
import { samePath } from "./node-rows.ts"

/**
 * The selected node and method. The first connected node is selected when nothing is, and when the
 * selected one goes away; but a node started here that is stopped or starts again stays the selected
 * one (`waiting`), and one that was just started is selected (PLANUNG RF22).
 */
export function createSelectionService(
	network: INetworkService | undefined, run?: Pick<IRunService, "nodes" | "selected">,
): ISelectionService & { dispose(): void } {
	const node = createStore<number | undefined>(undefined)
	const method = createStore<string | undefined>(undefined)
	const waiting = createStore<string | undefined>(undefined)
	const connections = () => network?.nodes.get() ?? []
	const connected = (path: string) => connections().find((n) => n.kind === "local" && samePath(n.to, path))
	const isStarted = (path: string) => !!run?.nodes.get().some((r) => samePath(r.path, path))
	/** The selected node as last seen: once its connection is gone, its path is known only from here. */
	let shown: NodeEntry | undefined
	/** The started node (id) the selection has already followed. */
	let followed: number | undefined
	node.subscribe(() => {
		method.set(undefined)
		const id = node.get()
		if (id !== undefined) waiting.set(undefined)
		shown = connections().find((n) => n.id === id)
	})
	const showLocal = (path: string) => {
		const n = connected(path)
		if (n) return node.set(n.id)
		waiting.set(path)
		node.set(undefined)
	}
	/** Selects what was just started or chosen in the list of started nodes. */
	const follow = () => {
		const id = run?.selected.get()
		const r = run?.nodes.get().find((x) => x.id === id)
		// a node just started is selected a moment before it is in the list
		if (id === followed || (id !== undefined && !r)) return
		const before = followed
		followed = id
		// the one before was only removed from the list: what is shown stays
		const removed = before !== undefined && !run!.nodes.get().some((x) => x.id === before)
		if (r && !(removed && node.get() !== undefined)) showLocal(r.path)
	}
	const update = () => {
		follow()
		const path = waiting.get()
		if (path !== undefined) {
			const n = connected(path)
			if (n) return node.set(n.id)
			if (isStarted(path)) return
			waiting.set(undefined)
		}
		const id = node.get()
		const current = connections().find((n) => n.id === id)
		if (current) shown = current
		else if (id !== undefined && shown?.kind === "local" && isStarted(shown.to)) showLocal(shown.to)
		else node.set(connections()[0]?.id)
	}
	const off = subscribeAll([...(network ? [network.nodes] : []), ...(run ? [run.nodes, run.selected] : [])], update)
	update()
	return { node, method, waiting, showLocal, dispose: off }
}

export const selectionServiceDefinition = defineService({
	friendlyName: "Selection",
	produces: [SelectionServiceIdentity],
	optional: [NetworkServiceIdentity, RunServiceIdentity],
	factory: (network, run) => createSelectionService(network, run),
})
