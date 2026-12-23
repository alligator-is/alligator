import { test } from "node:test"
import assert from "node:assert/strict"
import { dhtTile } from "./dht.ts"

test("tile of the DHT: role, contacts, own entry, alone; nothing while it is off", () => {
	assert.equal(dhtTile(undefined), undefined)
	assert.equal(dhtTile(null), undefined)
	const status = { mode: "server", state: "ready", contacts: 12, stored: 3, published: 8, inbound: 5, verified: null }
	assert.deepEqual(dhtTile(status), { value: "center.tile.dhtServer", hint: "center.tile.dhtReady", params: { contacts: 12, published: 8 } })
	assert.equal(dhtTile({ ...status, mode: "client", state: "starting" })?.hint, "center.tile.dhtStarting")
	const alone = dhtTile({ ...status, mode: "client", state: "alone", contacts: 0, published: 0 })
	const verify = dhtTile({ ...status, verified: 11 })
	assert.deepEqual([verify?.hint, verify?.params], ["center.tile.dhtReadyVerify", { contacts: 11, published: 8 }])
	assert.equal(dhtTile({ ...status, state: "alone", contacts: 0, verified: 0 })?.hint, "center.tile.dhtAloneVerify")
	assert.deepEqual([alone?.value, alone?.hint, alone?.level], ["center.tile.dhtClient", "center.tile.dhtAlone", "warning"])
})
