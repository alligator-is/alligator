import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { TEXTS } from "../texts.ts"
import {
	changeCount, configChanges, forwardTargets, LIMIT_GROUPS, limitGroups, limitRanges, limitStops, limitText, limitValue, LOG_PERIODS, logHints, stopOf, type LimitRange,
} from "./config-form.ts"

/** Name, default, smallest and largest value of every limit, from the Rust library. */
const source = readFileSync(new URL("../../../rust/src/config.rs", import.meta.url), "utf8")
const num = (s: string) => s.includes("<<") ? Number(s.split("<<")[0]) * 2 ** Number(s.split("<<")[1]) : Number(s.replaceAll("_", ""))
const RANGES: Record<string, LimitRange> = Object.fromEntries([...source.matchAll(/^ {4}\("(\w+)", ([^,]+), ([^,]+), ([^)]+)\),$/gm)]
	.map((m) => [m[1]!, { default: num(m[2]!), min: num(m[3]!), max: num(m[4]!) }]))
const unitOf = (name: string) => LIMIT_GROUPS.find((g) => name in g.limits)!.limits[name]!

test("settings: every limit of a node is in a group and has its texts in every language", () => {
	const names = Object.keys(RANGES)
	assert.ok(names.length >= 23, `limits found: ${names.length}`)
	assert.deepEqual(LIMIT_GROUPS.flatMap((g) => Object.keys(g.limits)).sort(), [...names].sort())
	for (const lang of Object.keys(TEXTS) as (keyof typeof TEXTS)[]) {
		const has = (k: string) => assert.equal(typeof (TEXTS[lang] as Record<string, string>)[k], "string", `${lang} ${k}`)
		names.forEach((n) => has(`config.limit.${n}`));
		[...LIMIT_GROUPS.map((g) => g.key), "other", "access", "log"].forEach((k) => has(`config.group.${k}`))
	}
})

test("settings: ranges from the schema, groups only for what the node has", () => {
	const props = Object.fromEntries(Object.entries(RANGES).map(([n, r]) => [n, { type: "integer", minimum: r.min, maximum: r.max, default: r.default }]))
	const ranges = limitRanges({ properties: { limits: { properties: { ...props, later: { minimum: 1, maximum: 5, default: 2 } } } } })
	assert.deepEqual(ranges.admissionS, { min: 1, max: 60, default: 10 })
	assert.deepEqual(limitRanges(undefined), {})
	assert.deepEqual(limitRanges({ properties: {} }), {})
	const groups = limitGroups({ connections: 5, later: 2, unknown: 3 }, ranges)
	assert.deepEqual(groups.map((g) => [g.key, Object.keys(g.limits)]), [["connections", ["connections"]], ["other", ["later"]]])
})

test("settings: a slider reaches both ends, the default and the value now, and is not too fine", () => {
	for (const [name, r] of Object.entries(RANGES)) {
		const stops = limitStops(r, unitOf(name).unit, r.default)
		assert.equal(stops[0], r.min, name)
		assert.equal(stops.at(-1), r.max, name)
		assert.ok(stops.includes(r.default), `${name} default`)
		assert.ok(stops.length >= 15 && stops.length <= 101, `${name}: ${stops.length} stops`)
		assert.ok(stops.every((s, i) => Number.isInteger(s) && (i === 0 || s > stops[i - 1]!)), `${name} ascending whole numbers`)
	}
	const stops = limitStops(RANGES.connections!, "count", 1024, 777)
	assert.ok(stops.includes(777) && stops.includes(1024) && !stops.includes(1000) && !stops.includes(800))
	assert.equal(stops[stopOf(stops, 1030)], 1024)
	assert.equal(stopOf(stops, 0), 0)
})

test("settings: numbers to read and to type", () => {
	const t = (k: string) => ({ "config.never": "nie", "config.none": "keine" })[k] ?? k
	const text = (v: number, name: string) => limitText(v, unitOf(name), t, "de")
	assert.deepEqual([300, 45, 5400, 86_400, 0].map((v) => text(v, "idleTimeoutS")), ["5 min", "45 s", "1 h 30 min", "24 h", "nie"])
	assert.equal(text(0, "holds"), "keine")
	assert.equal(text(8 << 20, "bufferedBytes"), "8 MB")
	assert.equal(text(5, "datalogTimeMs"), "5 ms")
	assert.equal(text(1024, "connections"), "1.024")
	const r = RANGES.admissionS!
	assert.deepEqual(["7", " 60 ", "61", "0", "", "1.5", "-1", "1e1"].map((s) => limitValue(s, r)), [7, 60, undefined, undefined, undefined, undefined, undefined, undefined])
})

test("settings: only what was changed is sent, the text lines win", () => {
	const now = { mode: "closed", metadata: 1, listen: ["a"], limits: { dials: 8, holds: 256 } }
	assert.deepEqual(configChanges(now, { mode: "closed", limits: { dials: 8 } }, {}), {})
	const c = configChanges(now, { mode: "open", metadata: 1, limits: { dials: 9, holds: 256 } }, { limits: { dials: 10 }, listen: ["a", "b"] })
	assert.deepEqual(c, { mode: "open", limits: { dials: 10 }, listen: ["a", "b"] })
	assert.equal(changeCount(c), 3)
	assert.equal(changeCount({}), 0)
})

test("settings: the targets of port forwarding, by name", () => {
	assert.deepEqual(forwardTargets({ forward: { web: "[::1]:8080", ssh: "127.0.0.1:22" } }), [["ssh", "127.0.0.1:22"], ["web", "[::1]:8080"]])
	for (const older of [{}, { forward: null }, { forward: {} }, { forward: ["127.0.0.1:22"] }]) assert.deepEqual(forwardTargets(older), [])
	assert.deepEqual(configChanges({ forward: { ssh: "127.0.0.1:22" } }, {}, {}), {})
})

test("settings: the periods of the log, their texts and what a change means", () => {
	const schema = { properties: { log: { properties: { keepDays: { minimum: 1, maximum: 730, default: 30 }, ipDays: { minimum: 0, maximum: 730, default: 7 } } } } }
	const ranges = limitRanges(schema, "log")
	assert.deepEqual(ranges.keepDays, { min: 1, max: 730, default: 30 })
	assert.deepEqual(limitRanges(schema), {})
	const stops = limitStops(ranges.keepDays!, "days", 200)
	for (const d of [1, 7, 30, 180, 200, 365, 730]) assert.ok(stops.includes(d), `${d} days`)
	assert.ok(!stops.includes(0) && stops.length < 25)
	assert.deepEqual(limitStops({ min: 0, max: 5, default: 5 }, "days"), [0, 1, 2, 3, 4, 5])
	const t = (k: string, p?: Record<string, string | number>) => k === "config.days" ? `${p!.n} Tage` : k
	assert.deepEqual([0, 1, 30].map((v) => limitText(v, LOG_PERIODS.ipDays, t, "de")), ["config.atOnce", "config.day", "30 Tage"])

	const now = { keepDays: 30, ipDays: 7 }
	assert.deepEqual(logHints(now, now), [])
	assert.deepEqual(logHints(now, { keepDays: 180, ipDays: 7 }), ["config.log.reason", "config.log.longer"])
	assert.deepEqual(logHints(now, { keepDays: 5, ipDays: 5 }), ["config.log.shorter", "config.log.shorterIp"])
	assert.deepEqual(logHints({ keepDays: 180, ipDays: 7 }, { keepDays: 90, ipDays: 7 }), ["config.log.reason", "config.log.shorter"])
	for (const lang of Object.keys(TEXTS) as (keyof typeof TEXTS)[]) {
		const texts = TEXTS[lang] as Record<string, string>
		for (const k of ["hint", "keepDays", "ipDays", "reason", "shorter", "shorterIp", "longer", "onlyHere"]) assert.equal(typeof texts[`config.log.${k}`], "string", `${lang} ${k}`)
		assert.ok(texts["config.log.shorter"]!.includes("{days}"), lang)
	}

	const set = configChanges({ log: now }, { log: { keepDays: 5, ipDays: 7 } }, {})
	assert.deepEqual(set, { log: { keepDays: 5 } })
	assert.equal(changeCount({ log: { keepDays: 5, ipDays: 5 } }), 2)
})
