import { test } from "node:test"
import assert from "node:assert/strict"
import { alreadyLost, excluded, isPeerId, keyLines, type KeyStatus, renewArg, renewed } from "./network-key.ts"
import { peerArg } from "./invitations.ts"

const A = `b${"a".repeat(55)}`
const status = (o: Partial<KeyStatus> = {}): KeyStatus => ({ role: "leads", since: 0, next: null, old: null, out: [], waiting: [], renews: null, ...o })

test("network key: what applies, in at most four lines", () => {
	assert.deepEqual(keyLines(status()), [{ text: "netkey.first" }])
	assert.deepEqual(keyLines(status({ next: 7 })), [{ text: "netkey.first" }, { text: "netkey.next", time: 7 }])
	assert.deepEqual(keyLines(status({ since: 5, next: 7, old: 9 })), [{ text: "netkey.since", time: 5 }, { text: "netkey.next", time: 7 }, { text: "netkey.old", time: 9 }])
	assert.deepEqual(keyLines(status({ future: 8 })), [{ text: "netkey.first" }, { text: "netkey.future", time: 8 }])
})

test("network key: the answer names the other devices of somebody excluded, an older node none", () => {
	assert.deepEqual(renewed({ from: null }), { from: null, also: [] })
	assert.deepEqual(renewed({ from: 5, also: [peerArg(A)] }), { from: 5, also: [A] })
})

test("network key: excluded ones without a peer ID are only counted", () => {
	assert.deepEqual(excluded(status()), { known: [], others: 0 })
	assert.deepEqual(excluded(status({ out: [{ peer: null, time: 3 }, { peer: A, time: 2 }, { peer: null, time: 1 }] })), { known: [{ peer: A, time: 2 }], others: 2 })
})

test("network key: only what was chosen goes to the node", () => {
	assert.deepEqual(renewArg({}), {})
	assert.deepEqual(renewArg({ fast: false, later: false, out: [], back: [] }), {})
	assert.deepEqual(renewArg({ fast: true }), { fast: true })
	assert.deepEqual(renewArg({ later: true, out: [A] }), { later: true, out: [peerArg(A)] })
	assert.deepEqual(renewArg({ back: [A] }), { back: [peerArg(A)] })
})

test("network key: a peer ID has 34 or 68 bytes", () => {
	assert.ok(isPeerId(A) && isPeerId(` ${A} `) && isPeerId(`b${"a".repeat(109)}`))
	for (const t of ["", "b", A.slice(0, -2), `${A}aaa`, `x${A}`, "Anna"]) assert.ok(!isPeerId(t), t)
})

test("network key: only a node that has heard of the loss already counts as done", () => {
	const failed = (text: string) => ({ code: "callFailed", params: { code: 400, text } })
	assert.ok(alreadyLost(failed("device already lost")))
	for (const e of [failed("no such device"), { code: "timeout" }, new Error("device already lost"), undefined]) assert.ok(!alreadyLost(e))
})
