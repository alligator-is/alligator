import { test } from "node:test"
import assert from "node:assert/strict"
import { columnKey, issuedState, rightsMatrix, timeline } from "./issued.ts"
import type { IssuedEntry } from "../core/identities.ts"

const e = (holder: string, issuedMs: number, expiresMs: number, more: Partial<IssuedEntry> = {}): IssuedEntry =>
	({ issuedMs, expiresMs, rootId: "r", profile: "pq", holder, rights: [], prefixes: [], groups: [], out: null, ...more })

test("state", () => {
	assert.equal(issuedState(e("a", 0, 10), 5), "valid")
	assert.equal(issuedState(e("a", 0, 10), 10), "expired")
	assert.equal(issuedState(e("a", 0, 10, { revokedMs: 3 }), 5), "revoked")
})

test("timeline: span from first issue to last end, revoked ones end early", () => {
	const t = timeline([e("a", 0, 100), e("b", 50, 200, { revokedMs: 100 })], 150)
	assert.deepEqual([t.start, t.end, t.now], [0, 150, 100])
	assert.deepEqual(t.bars.map((b) => [b.from, b.to, b.state]), [[0, 66.7, "expired"], [33.3, 66.7, "revoked"]])
	assert.deepEqual(timeline([], 5).bars, [])
})

test("rights matrix: union per holder, only valid unless all", () => {
	const list = [
		e("a", 0, 100, { rights: ["hello"], prefixes: ["admin."] }),
		e("a", 0, 100, { rights: ["echo"], groups: ["ops"] }),
		e("b", 0, 100, { rights: ["hello"], revokedMs: 1 }),
	]
	const m = rightsMatrix(list, 50)
	assert.deepEqual(m.columns.map(columnKey), ["right:echo", "right:hello", "prefix:admin.", "group:ops"])
	assert.deepEqual(m.rows.map((r) => [r.holder, r.tokens, [...r.cells].sort()]), [["a", 2, ["group:ops", "prefix:admin.", "right:echo", "right:hello"]]])
	assert.equal(rightsMatrix(list, 50, true).rows.length, 2)
})
