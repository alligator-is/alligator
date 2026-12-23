import { test } from "node:test"
import assert from "node:assert/strict"
import { createStore } from "../core/store.ts"
import type { INetworkService, NodeEntry, RunNode } from "../core/identities.ts"
import { createSelectionService } from "./selection-service.ts"

const A = "C:\\a\\node.json", B = "C:\\b\\node.json"

function setup() {
	const conns = createStore<NodeEntry[]>([])
	const nodes = createStore<RunNode[]>([])
	const selected = createStore<number | undefined>(undefined)
	const s = createSelectionService({ nodes: conns } as unknown as INetworkService, { nodes, selected })
	const conn = (id: number, to: string, kind: "local" | "network" = "local") => ({ id, to, kind, peer: `p${id}`, status: {} }) as unknown as NodeEntry
	const run = (id: number, path: string, state: RunNode["state"] = "running") => ({ id, path, state }) as unknown as RunNode
	return { conns, nodes, selected, s, conn, run }
}

test("selection: a started node that starts again stays the selected one", () => {
	const { conns, nodes, selected, s, conn, run } = setup()
	nodes.set([run(2, B), run(1, A)])
	conns.set([conn(10, B), conn(11, A)])
	s.node.set(11)
	s.method.set("a.hello")
	// stopped, its connection closed: nothing else is shown in its place
	nodes.set([run(2, B), run(1, A, "stopped")])
	conns.set([conn(10, B)])
	assert.deepEqual([s.node.get(), s.waiting.get(), s.method.get()], [undefined, A, undefined])
	conns.set([conn(10, B)])
	assert.equal(s.node.get(), undefined, "also after the next update")
	// started again: selected before it is in the list, then connected (other spelling of the path)
	selected.set(3)
	nodes.set([run(3, A), run(2, B), run(1, A, "stopped")])
	conns.set([conn(10, B), conn(12, "c:/A/node.json")])
	assert.deepEqual([s.node.get(), s.waiting.get()], [12, undefined])
})

test("selection: follows a node that was just started, not one that was only removed from the list", () => {
	const { conns, nodes, selected, s, conn, run } = setup()
	nodes.set([run(1, A)])
	selected.set(1)
	conns.set([conn(10, A)])
	assert.equal(s.node.get(), 10)
	selected.set(2)
	nodes.set([run(2, B, "starting"), run(1, A)])
	assert.deepEqual([s.node.get(), s.waiting.get()], [undefined, B])
	conns.set([conn(10, A), conn(11, B)])
	assert.equal(s.node.get(), 11)
	// a node elsewhere is shown; the stopped one leaves the list, the default there is the next
	conns.set([conn(10, A), conn(11, B), conn(12, "/ip4/192.0.2.1/tcp/4100", "network")])
	s.node.set(12)
	nodes.set([run(1, A)])
	selected.set(1)
	assert.equal(s.node.get(), 12)
	// one click on it in the list
	s.showLocal(A)
	assert.equal(s.node.get(), 10)
})

test("selection: other nodes that go away, a stopped one that leaves the list, nothing connected", () => {
	const { conns, nodes, s, conn, run } = setup()
	assert.equal(s.node.get(), undefined)
	conns.set([conn(1, "/ip4/192.0.2.1/tcp/4100", "network"), conn(2, "/ip4/192.0.2.2/tcp/4100", "network")])
	assert.equal(s.node.get(), 1, "the first when nothing is selected")
	conns.set([conn(2, "/ip4/192.0.2.2/tcp/4100", "network")])
	assert.equal(s.node.get(), 2, "the next when it goes away")
	nodes.set([run(1, A, "stopped")])
	s.showLocal(A)
	assert.deepEqual([s.node.get(), s.waiting.get()], [undefined, A])
	nodes.set([])
	assert.deepEqual([s.node.get(), s.waiting.get()], [2, undefined], "no longer in the list")
	conns.set([])
	assert.equal(s.node.get(), undefined)
})
