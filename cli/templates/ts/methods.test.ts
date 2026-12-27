// Tests: npm test. A node with these methods and a caller run in this process and talk
// over 127.0.0.1, with fixed test keys and without node.json.
import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { after, before, test } from "node:test"
import { call, closeRpc, connectHello, createIdentity, createService, serveNode, serveRpc, source, type RpcConn } from "alligator"
import { methods } from "./methods.ts"

const seed = (b: number) => new Uint8Array(32).fill(b)
const common = { profile: "pq" as const, appKey: "test" }
const conns: RpcConn[] = []
const server = serveNode(createService(methods), {
	accept: { handshake: { ...common, seed: seed(2) } },
	onConn: (c) => conns.push(c),
})
let conn: RpcConn

before(async () => {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	const { port } = server.address() as AddressInfo
	const remote = createIdentity(seed(2), "pq").peerId
	const sc = await connectHello({ host: "127.0.0.1", port }, { ...common, seed: seed(1), remote }, { features: 0n, tokenRefs: [] })
	conn = serveRpc(sc, undefined)
})

after(() => {
	closeRpc(conn)
	for (const c of conns) closeRpc(c)
	server.close()
})

test("hello greets", async () => {
	assert.equal(await call(conn, "my-service.hello", ["Anna"]), "Hello, Anna!")
})

test("hello refuses a number", async () => {
	await assert.rejects(call(conn, "my-service.hello", [42]), (e: { callCode?: number }) => e.callCode === 400)
})

test("play moves and ends with the points", async () => {
	const s = source(conn, "my-service.play", [5])
	let last: unknown
	for await (const position of s) last = position
	// positions may be missing, the result is not; over TCP the newest one always arrives
	assert.deepEqual(last, [5, 0])
	assert.equal(await s.result, 50)
})
