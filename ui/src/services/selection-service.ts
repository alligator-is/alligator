import { defineService } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { NetworkServiceIdentity, SelectionServiceIdentity, type INetworkService, type ISelectionService } from "../core/identities.ts"

/**
 * The selected node and method. A node that goes away is deselected; the first connected node is selected
 * when nothing is.
 */
export function createSelectionService(network: INetworkService | undefined): ISelectionService & { dispose(): void } {
	const node = createStore<number | undefined>(undefined)
	const method = createStore<string | undefined>(undefined)
	node.subscribe(() => method.set(undefined))
	const off = network?.nodes.subscribe(() => {
		const list = network.nodes.get()
		const current = node.get()
		if (current !== undefined && !list.some((n) => n.id === current)) node.set(list[0]?.id)
		else if (current === undefined && list.length > 0) node.set(list[0]!.id)
	})
	return { node, method, dispose: () => off?.() }
}

export const selectionServiceDefinition = defineService({
	friendlyName: "Selection",
	produces: [SelectionServiceIdentity],
	optional: [NetworkServiceIdentity],
	factory: (network) => createSelectionService(network),
})
