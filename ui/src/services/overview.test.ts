import { test } from "node:test"
import assert from "node:assert/strict"
import { clock, counts, latestEvents, layoutGraph, leftText, nextExpiring, sparkline, warnings } from "./overview.ts"
import { addSamples } from "./metrics-service.ts"
import { createNotificationService, HISTORY_MAX } from "./notification-service.ts"
import { createNicknameService } from "./nickname-service.ts"
import type { IssuedEntry, NodeEntry, RootInfo, RunNode } from "../core/identities.ts"

const node = (id: number, peer: string, kind: "local" | "network", problem?: unknown): NodeEntry =>
	({ id, peer, kind, to: "to" + id, status: {}, methods: [], problem })
const run = (id: number, state: RunNode["state"], exit: number | null = null) =>
	({ id, path: "n" + id, state, exit, dhtPort: null, dhtPortTaken: null, pkarrError: null } as unknown as RunNode)
const entry = (holder: string, expiresMs: number, revokedMs?: number): IssuedEntry =>
	({ issuedMs: 0, expiresMs, rootId: "r", profile: "pq", holder, rights: [], prefixes: [], groups: [], out: null, revokedMs })

test("warnings: failed and ended nodes, no answer, root about to lock, token running out", () => {
	const now = 1_000_000_000
	const w = warnings({
		nodes: [node(1, "a", "local"), node(2, "b", "network", { code: "x" }), node(3, "c", "network", { code: "callFailed", params: { code: "403" } })],
		run: [run(1, "failed"), run(2, "ended", 1), run(3, "ended", 0), run(4, "running")],
		roots: [{ path: "p", rootId: "r", profile: "pq", locksInS: 60 } as RootInfo, { path: "q", rootId: "s", profile: "pq", locksInS: 600 } as RootInfo],
		issued: [entry("soon", now + 2 * 86400_000), entry("later", now + 30 * 86400_000), entry("gone", now - 1), entry("revoked", now + 1000, 5)],
		now,
	})
	assert.deepEqual(w.map((x) => x.key), [
		"overview.warn.runFailed", "overview.warn.runEnded", "overview.warn.noAnswer", "overview.warn.forbidden", "overview.warn.rootLocks", "overview.warn.tokenSoon",
	])
	assert.equal(w[3]?.level, "warning")
	assert.equal(w[5]?.params.days, 2)
	assert.deepEqual(w[2]?.about, { node: 2 })
})

test("warning: the DHT runs on another port than wanted", () => {
	const dht = (id: number, state: RunNode["state"], dhtPort: number, dhtPortTaken: number | null) => ({ ...run(id, state), dhtPort, dhtPortTaken })
	const w = warnings({ nodes: [], run: [dht(1, "running", 4101, 4100), dht(2, "running", 4200, null), dht(3, "stopped", 4301, 4300)], roots: [], issued: [], now: 0 })
	assert.deepEqual(w, [{ level: "warning", key: "overview.warn.dhtPort", params: { path: "n1", port: 4101, taken: 4100 }, about: { run: 1 } }])
})

test("warning: a pkarr relay did not take the entry", () => {
	const at = (id: number, state: RunNode["state"], pkarrError: string | null) => ({ ...run(id, state), pkarrError })
	const w = warnings({ nodes: [], run: [at(1, "running", "x: 500"), at(2, "running", null), at(3, "stopped", "x")], roots: [], issued: [], now: 0 })
	assert.deepEqual(w, [{ level: "warning", key: "overview.warn.pkarr", params: { path: "n1", text: "x: 500" }, about: { run: 1 } }])
})

test("warnings: a DHT with an app key that can be guessed, by its length or by a name in it", () => {
	const named = (id: number, state: RunNode["state"], appKeyName: string | null) => ({ ...run(id, state), appKeyName })
	const dht = (id: number, status: unknown) => ({ ...node(id, `p${id}`, "local"), status }) as NodeEntry
	const weak = { "weak-key": true }
	const w = warnings({
		nodes: [dht(1, { dht: weak }), dht(2, { dht: { "weak-key": false } }), dht(3, { dht: weak, mainline: weak }), dht(4, {})],
		run: [named(1, "running", "prod"), named(2, "running", null), named(3, "stopped", "prod")], roots: [], issued: [], now: 0,
	})
	assert.deepEqual(w, [
		{ level: "warning", key: "overview.warn.keyName", params: { path: "n1", name: "prod" }, about: { run: 1 } },
		{ level: "warning", key: "overview.warn.dhtKey", params: { to: "to1" }, about: { node: 1 } },
		{ level: "warning", key: "overview.warn.mainlineKey", params: { to: "to3" }, about: { node: 3 } },
	])
})

test("counts", () => {
	const c = counts({ nodes: [node(1, "a", "local"), node(2, "b", "network")], run: [run(1, "running"), run(2, "stopped")], roots: [], issued: [entry("x", 10), entry("y", 1e15), entry("z", 1e15, 1)], now: 100 })
	assert.deepEqual(c, { connected: 2, local: 1, network: 1, running: 1, started: 2, roots: 0, tokensActive: 1, tokensRevoked: 1 })
})

test("graph: app in the middle, nodes once, known peers as lines, others outside", () => {
	const g = layoutGraph({
		appIds: ["app", "appC"],
		nodes: [node(1, "n1", "local"), node(2, "n1", "network"), node(3, "n2", "network", "x")],
		peersOf: { 1: ["app", "n2", "p1", "p2"] },
		width: 600, height: 400,
	})
	assert.deepEqual(g.points.map((p) => `${p.kind}:${p.id}`), ["app:app", "node:n1", "node:n2", "peer:p1", "peer:p2"])
	assert.deepEqual(g.points[0], { id: "app", kind: "app", x: 300, y: 200 })
	assert.deepEqual(g.lines.map((l) => `${l.from}-${l.to}:${l.kind}${l.problem ? "!" : ""}`), ["app-n1:local", "app-n2:network!", "n1-n2:peer", "n1-p1:peer", "n1-p2:peer"])
	// no node: only the app
	assert.equal(layoutGraph({ appIds: [], nodes: [], peersOf: {}, width: 10, height: 10 }).points.length, 1)
})

test("sparkline and clock", () => {
	assert.equal(sparkline([], 100, 20), "")
	assert.equal(sparkline([0, 2], 100, 20), "0.0,19.0 100.0,1.0")
	assert.equal(clock(65), "1:05")
	assert.equal(clock(3725), "1:02:05")
	assert.equal(clock(-3), "0:00")
})

test("samples: at most max, nodes no longer connected drop out", () => {
	let s = addSamples({}, { 1: { t: 1, connections: 1 }, 2: { t: 1, connections: 2 } }, [1, 2], 2)
	s = addSamples(s, { 1: { t: 2, connections: 3 } }, [1, 2], 2)
	s = addSamples(s, { 1: { t: 3, connections: 4 } }, [1], 2)
	assert.deepEqual(s, { 1: [{ t: 2, connections: 3 }, { t: 3, connections: 4 }] })
})

test("notification history: newest first, unread, limit", () => {
	const n = createNotificationService(() => 7)
	const seen: string[] = []
	n.notifications.on((e) => seen.push(e.title))
	const log = console.info
	console.info = () => {}
	try {
		for (let i = 0; i < HISTORY_MAX + 5; i++) n.notify({ intent: "info", title: "m" + i })
	} finally {
		console.info = log
	}
	assert.equal(n.history.get().length, HISTORY_MAX)
	assert.equal(n.history.get()[0]?.title, "m" + (HISTORY_MAX + 4))
	assert.equal(n.history.get()[0]?.time, 7)
	assert.equal(n.unread.get(), HISTORY_MAX + 5)
	n.markRead()
	assert.equal(n.unread.get(), 0)
	assert.equal(seen.length, HISTORY_MAX + 5)
	n.clearHistory()
	assert.equal(n.history.get().length, 0)
	const ticket = "alg1" + "abcd2345".repeat(12)
	n.record({ intent: "warning", title: "not connected", body: `${ticket} not reachable` })
	assert.equal(n.history.get()[0]?.body, "alg1… not reachable")
})

test("nicknames: set, cut, remove, kept in the settings", () => {
	const store = new Map<string, unknown>()
	const settings = { get: <T>(k: string, f: T) => (store.has(k) ? store.get(k) as T : f), set: (k: string, v: unknown) => void store.set(k, v), remove: (k: string) => void store.delete(k) }
	const a = createNicknameService(settings)
	a.set("p1", "  Laptop ")
	a.set("p2", "x".repeat(100))
	assert.equal(a.names.get().p1, "Laptop")
	assert.equal(a.names.get().p2?.length, 40)
	a.set("p2", "")
	assert.deepEqual(createNicknameService(settings).names.get(), { p1: "Laptop" })
})

test("first network: paths with the folder's separator", async () => {
	const { firstNetworkPlan, joinPath } = await import("./first-network.ts")
	assert.equal(joinPath("C:\\netz\\", "a"), "C:\\netz\\a")
	assert.equal(joinPath("/home/x/netz", "a"), "/home/x/netz/a")
	assert.deepEqual(firstNetworkPlan("C:\\n", "classic"), { root: "C:\\n\\root-classic.root", node: "C:\\n\\node-1", listen: ["/ip4/127.0.0.1/tcp/4100"] })
})

test("passphrase: 5 groups of 5 without look-alikes, unbiased, long enough", async () => {
	const { generatePassphrase, PASSPHRASE_MIN } = await import("./passphrase.ts")
	const p = generatePassphrase()
	assert.match(p, /^[a-km-zA-HJ-NP-Z2-9]{5}(-[a-km-zA-HJ-NP-Z2-9]{5}){4}$/)
	assert.ok(p.length >= PASSPHRASE_MIN)
	assert.notEqual(generatePassphrase(), p)
	// bytes at or above 224 (= 4 × 56) are skipped: only 255 first, then 0 → "a"
	let calls = 0
	assert.equal(generatePassphrase((b) => b.fill(calls++ === 0 ? 255 : 0)), "aaaaa-aaaaa-aaaaa-aaaaa-aaaaa")
})

test("emergency sheet: values escaped, rows and notes in order", async () => {
	const { emergencySheetHtml } = await import("./emergency-sheet.ts")
	const html = emergencySheetHtml({ title: "Notfall", date: "21.12.2026", rows: [["Passphrase", "a<b&c"], ["Root-ID", "r1"]], notes: ["\"x\""] })
	assert.ok(html.includes("<td>a&lt;b&amp;c</td>"))
	assert.ok(html.indexOf("Passphrase") < html.indexOf("Root-ID"))
	assert.ok(html.includes("<li>&quot;x&quot;</li>"))
	assert.ok(!html.includes("<script"))
})

test("palette: every word must occur, word starts first, accents ignored", async () => {
	const { findEntries, score } = await import("./palette.ts")
	assert.equal(score("Gehe zu: Übersicht", "ubers"), 1)
	assert.equal(score("Layout zurücksetzen", "zuruck lay"), 1)
	assert.equal(score("Netz", "x"), undefined)
	const e = [{ label: "Knoten: alpha" }, { label: "Netz-Graph" }, { label: "Gehe zu: Netz" }]
	assert.deepEqual(findEntries(e, "netz").map((x) => x.label), ["Netz-Graph", "Gehe zu: Netz"])
	assert.equal(findEntries(e, "").length, 3)
})

test("overview: next expiring tokens, time left, latest events of all nodes, chart with headroom", () => {
	const entry = (holder: string, expiresMs: number, revokedMs?: number) => ({
		issuedMs: 0, expiresMs, rootId: "r", profile: "pq", holder, rights: [], prefixes: [], groups: [], out: null, ...(revokedMs ? { revokedMs } : {}),
	}) as IssuedEntry
	const list = [entry("a", 5000), entry("b", 2000), entry("c", 500), entry("d", 3000, 100)]
	assert.deepEqual(nextExpiring(list, 1000).map((e) => e.holder), ["b", "a"])
	assert.deepEqual(nextExpiring(list, 1000, 1).map((e) => e.holder), ["b"])
	assert.equal(leftText(90_000), "1 min")
	assert.equal(leftText(-5), "0 s")
	assert.equal(leftText(3 * 86400_000), "3 d")
	const kind = "forbidden"
	const ev = latestEvents({ 1: [{ time: 1, kind }, { time: 5, kind }, { time: 9, kind: "call" }], 2: [{ time: 3, kind }, { time: 8, kind: "open" }] }, 2)
	assert.deepEqual(ev, [{ time: 5, kind, node: 1 }, { time: 3, kind, node: 2 }], "mere accesses are no events")
	// with an upper bound, the largest value stays below the top edge
	assert.equal(sparkline([1, 1], 10, 12, 2), "0.0,6.0 10.0,6.0")
})
