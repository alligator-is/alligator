import assert from "node:assert/strict"
import { test } from "node:test"
import { dhtWeakKey, randomAppKey, weakAppKey } from "./app-key.ts"

test("a random app key: 26 characters of base32, all 128 bits in it", () => {
	assert.equal(randomAppKey((b) => b.fill(0)), "a".repeat(26))
	assert.equal(randomAppKey((b) => b.fill(255)), "7".repeat(25) + "4")
	// RFC 4648: "foobar" is mzxw6ytboi
	assert.ok(randomAppKey((b) => { b.set(new TextEncoder().encode("foobar")); return b }).startsWith("mzxw6ytboi"))
	const keys = new Set(Array.from({ length: 100 }, () => randomAppKey()))
	assert.equal(keys.size, 100)
	for (const k of keys) assert.match(k, /^[a-z2-7]{25}[aeimquy4]$/)
})

test("an app key that can be guessed: short, or a name in it", () => {
	const names = ["my-stack", "prod", "greeter"]
	for (const [key, want] of [
		["my-stack-prod", { why: "name", name: "my-stack" }],
		["a-long-key-for-PROD-2026-12", { why: "name", name: "prod" }],
		["test", { why: "short" }],
		["nineteen characters", { why: "short" }],
		["twenty characters!!!", undefined],
		["", undefined],
		// chance: the form of a random key
		["k7m2x5prodvtd6hn4wpzc2ryjb", undefined],
		["abcdefghprodabcdefghabcdef", { why: "name", name: "prod" }],
	] as const) assert.deepEqual(weakAppKey(key, names), want, key)
	assert.equal(weakAppKey("something quite long here", ["it", ""]), undefined, "two letters are in too many keys")
	// one random key in about 250 has no digit; then a short name can be in it by chance (PLANUNG AK13, AK23)
	for (let i = 0; i < 1000; i++) {
		const key = randomAppKey()
		if (/[2-7]/.test(key)) assert.equal(weakAppKey(key, ["dev", "app"]), undefined, key)
	}
})

test("weak-key in the DHT of admin.status; an older node does not report it", () => {
	assert.equal(dhtWeakKey({ mode: "server", "weak-key": true }), true)
	for (const d of [undefined, null, {}, { "weak-key": false }]) assert.equal(dhtWeakKey(d), false)
})
