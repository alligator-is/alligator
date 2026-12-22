import { test } from "node:test"
import assert from "node:assert/strict"
import { createStore } from "../core/store.ts"
import type { INetworkService, NodeEntry, StreamEvent } from "../core/identities.ts"
import { readInviteConfig, watchPending, type NodePending } from "./invite-watch.ts"

const tick = () => new Promise((r) => setTimeout(r, 5))

function node(id: number, invite: boolean, methods = ["admin.invites.pending"]): NodeEntry & { invite: boolean } {
	return { id, peer: `b${id}`, kind: "local", to: `C:\\n${id}\\node.json`, status: {}, methods: methods.map((name) => ({ name, kind: 2 })), invite }
}

function fakeNetwork(list: (NodeEntry & { invite: boolean })[]) {
	const nodes = createStore<NodeEntry[]>(list)
	const streams = new Map<number, (e: StreamEvent) => void>()
	const closed: number[] = []
	const network = {
		nodes,
		call: async (id: number, method: string) => {
			assert.equal(method, "admin.config.get")
			const n = list.find((x) => x.id === id)!
			return { profile: "pq", invite: n.invite ? { groups: ["chat"], confirm: true } : null }
		},
		openStream: async (id: number, method: string, args: unknown[], onEvent: (e: StreamEvent) => void) => {
			assert.equal(method, "admin.invites.pending")
			assert.deepEqual(args, [true])
			streams.set(id, onEvent)
			return { dispose: () => closed.push(id) }
		},
	} as unknown as INetworkService
	return { network, nodes, streams, closed }
}

test("invite watch: config of a node", async () => {
	const { network } = fakeNetwork([node(1, true), node(2, false)])
	assert.deepEqual(await readInviteConfig(network, 1), { groups: ["chat"], confirm: true })
	assert.equal(await readInviteConfig(network, 2), null)
})

test("invite watch: one live stream per inviting node, new ones reported", async () => {
	const { network, nodes, streams, closed } = fakeNetwork([node(1, true), node(2, false), node(3, true, [])])
	const fresh: NodePending[] = []
	const w = watchPending(network, (p) => fresh.push(p))
	await tick()
	assert.deepEqual([...streams.keys()], [1], "only the node with invite and the method")
	const item = { id: "aa", peer: "hex:01", label: "Anna", groups: ["chat"], sas: "012 345", since: 10 }
	streams.get(1)!({ item })
	await tick()
	assert.deepEqual(w.pending.get(), [{ ...item, node: 1 }])
	assert.deepEqual(fresh.map((p) => p.id), ["aa"])
	// decided: the item with end leaves
	streams.get(1)!({ item: { ...item, end: 20 } })
	await tick()
	assert.deepEqual(w.pending.get(), [])
	assert.equal(fresh.length, 1)
	// the node goes away: its stream is closed
	streams.get(1)!({ item: { ...item, id: "bb" } })
	await tick()
	nodes.set([])
	assert.deepEqual(closed, [1])
	assert.deepEqual(w.pending.get(), [])
	w.dispose()
})
