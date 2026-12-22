import { test } from "node:test"
import assert from "node:assert/strict"
import { levelCounts, logText, mergeLog, NO_FILTER } from "./app-log.ts"

const app = [
	{ intent: "error" as const, title: "Verbinden fehlgeschlagen", body: "502", time: 30 },
	{ intent: "success" as const, title: "Verbunden", time: 10 },
]
const byNode = {
	1: [{ time: 20, kind: "forbidden", peer: "abc", detail: "admin.roots.ls" }, { time: 5, kind: "connect", detail: "in" }],
	2: [{ time: 25, kind: "call", detail: "hello" }],
}

test("app log: app and nodes together, newest first", () => {
	const rows = mergeLog(app, byNode, NO_FILTER)
	assert.deepEqual(rows.map((r) => r.time), [30, 25, 20, 10, 5])
	assert.equal(rows[0]!.text, "Verbinden fehlgeschlagen: 502")
	assert.equal(rows[0]!.level, "error")
	assert.equal(rows[2]!.level, "warning")
	assert.equal(rows[2]!.source, 1)
})

test("app log: filter by source, level, text and since", () => {
	assert.deepEqual(mergeLog(app, byNode, { ...NO_FILTER, source: "app" }).map((r) => r.time), [30, 10])
	assert.deepEqual(mergeLog(app, byNode, { ...NO_FILTER, source: 2 }).map((r) => r.time), [25])
	assert.deepEqual(mergeLog(app, byNode, { ...NO_FILTER, level: "warning" }).map((r) => r.time), [30, 20])
	assert.deepEqual(mergeLog(app, byNode, { ...NO_FILTER, level: "error" }).map((r) => r.time), [30])
	assert.deepEqual(mergeLog(app, byNode, { ...NO_FILTER, text: "HELLO" }).map((r) => r.time), [25])
	assert.deepEqual(mergeLog(app, byNode, { ...NO_FILTER, since: 20 }).map((r) => r.time), [30, 25, 20])
	assert.equal(mergeLog(app, byNode, NO_FILTER, 2).length, 2)
})

test("app log: counts and text for copying, IDs masked", () => {
	const rows = mergeLog(app, byNode, NO_FILTER)
	assert.deepEqual(levelCounts(rows), { error: 1, warning: 1, info: 3 })
	const text = logText(rows.slice(2, 3), (s) => s === "app" ? "App" : `Knoten ${s}`, (s) => s.replace("abc", "•••"))
	assert.equal(text, "1970-01-01T00:00:00.020Z\tKnoten 1\tforbidden\tadmin.roots.ls\t•••\t")
})
