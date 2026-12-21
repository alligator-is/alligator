import { defineService } from "../core/service-container.ts"
import {
	CommandServiceIdentity, NetworkServiceIdentity,
	type ICommandService, type INetworkService, type TargetInput,
} from "../core/identities.ts"

/**
 * Commands of the network service, named like the command line (`alligator node …`): one command, two
 * ways (PLANUNG 9.3b). The views call the services directly; scripts and tests use these commands.
 */
export function addNetworkCommands(commands: ICommandService, network: INetworkService) {
	const list = [
		commands.addCommand({
			id: "node.connect",
			description: "connect to a node (target as JSON: {kind: local, node} or {kind: network, …})",
			args: [{ name: "target", description: "TargetInput", required: true, type: "json" }],
			execute: async ({ target }) => {
				const n = await network.connect(target as TargetInput)
				return { id: n.id, peer: n.peer, methods: n.methods?.length ?? 0 }
			},
		}),
		commands.addCommand({
			id: "node.list",
			description: "connected nodes",
			execute: () => network.nodes.get().map(({ id, peer, kind, to }) => ({ id, peer, kind, to })),
		}),
		commands.addCommand({
			id: "node.call",
			description: "call a method of a connected node",
			args: [
				{ name: "id", description: "connection", required: true, type: "number" },
				{ name: "method", description: "method name", required: true },
				{ name: "args", description: "JSON list", type: "json" },
			],
			execute: ({ id, method, args }) => network.call(id as number, method as string, (args as unknown[] | undefined) ?? []),
		}),
		commands.addCommand({
			id: "node.disconnect",
			description: "close the connection to a node",
			args: [{ name: "id", description: "connection", required: true, type: "number" }],
			execute: ({ id }) => network.disconnect(id as number),
		}),
	]
	return { dispose: () => list.forEach((c) => c.dispose()) }
}

export const networkCommandsDefinition = defineService({
	friendlyName: "Network commands",
	consumes: [CommandServiceIdentity, NetworkServiceIdentity],
	factory: (commands, network) => addNetworkCommands(commands, network),
})
