// Tests: npm test. A service and this app run in this process and talk over 127.0.0.1, both
// with a folder of their own that is deleted at the end.
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { createInvite, isCallError, nodeCall, parseMultiaddr, runNode, type RunningNode } from "alligator"
import { callService, joinNetwork, startApp } from "./app.ts"
import { methods } from "./methods.ts"

const invite = { groups: ["users"], confirm: false }
const limits = { datalogTimeMs: 1000 } // for a slow computer

async function folder(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "my-app-"))
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
	return dir
}

/** A service whose group `users` may call the same methods, and an invitation from it. */
async function service(t: TestContext): Promise<{ node: RunningNode; invitation: string }> {
	const dir = await folder(t)
	const settings = { v: 1, seed: "node.seed", appKey: "test", listen: ["/ip4/127.0.0.1/tcp/0"], access: "access.datalog", invite, limits }
	await writeFile(join(dir, "node.json"), JSON.stringify(settings))
	await writeFile(join(dir, "access.datalog"), 'group_prefix("users", "my-app.");')
	const node = await runNode(join(dir, "node.json"), { methods })
	t.after(() => node.close())
	const address = parseMultiaddr(`/ip4/127.0.0.1/tcp/${node.addresses[0]!.split(":")[1]}`)
	const { text } = createInvite(dir, invite, node.peerId, "test", [address], { groups: ["users"], net: true, mutual: true }, Math.floor(Date.now() / 1000))
	return { node, invitation: text }
}

test("the app joins, calls the service and starts again without the invitation", async (t) => {
	const s = await service(t)
	const dir = await folder(t)
	await joinNetwork(dir, s.invitation, (number) => assert.match(number, /^\d{3} \d{3}$/))
	const first = await startApp(dir)
	assert.equal(await callService(first, "my-app.show", "Hello"), true)
	await first.node.close()

	const again = await startApp(dir)
	t.after(() => again.node.close())
	assert.equal(again.node.peer, first.node.peer)
	assert.equal(await callService(again, "my-app.show", "Hello again"), true)
	// nobody may call the app at first, not even the service
	await assert.rejects(nodeCall(s.node, again.node.peerId, "my-app.show", ["Hi"]), (e) => isCallError(e, 403))
})

test("an invitation counts once", async (t) => {
	const s = await service(t)
	await joinNetwork(await folder(t), s.invitation, () => {})
	await assert.rejects(joinNetwork(await folder(t), s.invitation, () => {}), /refused/)
})
