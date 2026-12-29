import assert from "node:assert/strict"
import { test } from "node:test"
import { scopeText, tokenDays } from "./partners.ts"

const DAY = 86_400_000

test("mandates: what they allow on one line", () => {
	assert.equal(scopeText({ prefixes: ["shop.", "stock.read."], groups: ["org:partner"] }), "shop.*, stock.read.*, org:partner")
	assert.equal(scopeText({ prefixes: [], groups: ["a"] }), "a")
})

test("mandates: days a token may hold", () => {
	const now = 1_800_000_000_000
	const days = (maxDays: number, left: number) => tokenDays({ maxDays, untilMs: now + left }, now)
	assert.deepEqual(days(30, 90 * DAY), [1, 7, 14, 30])
	assert.deepEqual(days(7, 90 * DAY), [1, 7])
	assert.deepEqual(days(10, 90 * DAY), [1, 7, 10])
	assert.deepEqual(days(1, 90 * DAY), [1])
	// the mandate ends sooner
	assert.deepEqual(days(30, 9.5 * DAY), [1, 7, 10])
	assert.deepEqual(days(30, 0.2 * DAY), [1])
	assert.deepEqual(days(30, 0), [])
	assert.deepEqual(days(30, -DAY), [])
})
