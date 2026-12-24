import { test } from "node:test"
import assert from "node:assert/strict"
import { mainlineNotes, mainlineTile } from "./mainline.ts"
import { warnings } from "./overview.ts"
import type { NodeEntry } from "../core/identities.ts"

const status = { state: "ready", contacts: 57, published: 8, "weak-key": false, "too-large": false }

test("tile of Mainline: contacts and own entry, alone; nothing while it is off", () => {
	assert.equal(mainlineTile(undefined), undefined)
	assert.equal(mainlineTile(null), undefined)
	assert.deepEqual(mainlineTile(status), { value: "center.tile.mainlineReady", hint: "center.tile.mainlineCount", params: { contacts: 57, published: 8 } })
	assert.equal(mainlineTile({ ...status, state: "starting" })?.value, "center.tile.mainlineStarting")
	const alone = mainlineTile({ ...status, state: "alone", contacts: 0, published: 0 })
	assert.deepEqual([alone?.value, alone?.hint, alone?.level], ["center.tile.mainlineAlone", "center.tile.mainlineNobody", "warning"])
})

test("while Mainline is on: strangers see the IP, always; a short appKey is a warning, also on the overview", () => {
	assert.deepEqual(mainlineNotes(undefined), [])
	assert.deepEqual(mainlineNotes(status), [{ key: "center.mainline.seen", level: "info" }])
	assert.deepEqual(mainlineNotes({ ...status, "weak-key": true }).map((n) => n.key), ["center.mainline.seen", "center.mainline.weakKey"])
	assert.deepEqual(mainlineNotes({ ...status, published: 0, "too-large": true }).map((n) => [n.key, n.level]), [["center.mainline.seen", "info"], ["center.mainline.tooLarge", "warning"]])
	const node = (id: number, mainline?: unknown) => ({ id, peer: "p", kind: "local", to: `to${id}`, status: { mainline }, methods: [], problem: undefined }) as unknown as NodeEntry
	const w = warnings({ nodes: [node(1), node(2, status), node(3, { ...status, "weak-key": true })], run: [], roots: [], issued: [], now: 0 })
	assert.deepEqual(w, [{ level: "warning", key: "overview.warn.mainlineKey", params: { to: "to3" }, about: { node: 3 } }])
})
