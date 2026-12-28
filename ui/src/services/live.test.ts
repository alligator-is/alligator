/** Live lists and the inputs of the admin views (headless, PLANUNG 61 step 5.2). */
import { test } from "node:test"
import assert from "node:assert/strict"
import type { INetworkService, StreamEvent } from "../core/identities.ts"
import { filterLog, logItem, logKinds, logKindText, logReducer, openLive, peersReducer, type PeerItem } from "./live.ts"
import { configArgs, daysValid, flatten, groups, inputValue, rootInfos, scopeForm, scopeLine, scopeText, words } from "./admin-forms.ts"

/** A network whose stream is driven by the test. */
function fakeNetwork(fail = false) {
	let send: ((e: StreamEvent) => void) | undefined
	let closed = 0
	const network = {
		async openStream(_id: number, _m: string, _a: unknown[], onEvent: (e: StreamEvent) => void) {
			if (fail) throw { code: "callFailed", params: { method: "admin.peers", code: "403", text: "" } }
			send = onEvent
			return { dispose: () => { closed++ } }
		},
	} as unknown as INetworkService
	return { network, send: (e: StreamEvent) => send!(e), closed: () => closed }
}

const tick = () => new Promise((r) => setTimeout(r, 0))
const peer = (id: string, extra: Partial<PeerItem> = {}): PeerItem =>
	({ "peer-id": id, address: "pipe", since: 1, direction: "in", "open-calls": 0, ...extra })

test("live peers: add, update, remove on end; dispose closes the stream", async () => {
	const f = fakeNetwork()
	const live = openLive(f.network, 1, "admin.peers", [true], peersReducer)
	assert.equal(live.state.get().status, "opening")
	await tick()
	assert.equal(live.state.get().status, "live")
	f.send({ item: peer("a") })
	f.send({ item: peer("b") })
	f.send({ item: peer("a", { "open-calls": 3 }) })
	assert.deepEqual(live.state.get().items.map((p) => [p["peer-id"], p["open-calls"]]), [["a", 3], ["b", 0]])
	f.send({ item: peer("a", { end: 99 }) })
	assert.deepEqual(live.state.get().items.map((p) => p["peer-id"]), ["b"])
	live.dispose()
	assert.equal(f.closed(), 1)
})

test("live: end and error end the list; failing to open is an error", async () => {
	const f = fakeNetwork()
	const live = openLive(f.network, 1, "admin.log", [0, false], logReducer(10))
	await tick()
	f.send({ end: 0 })
	assert.equal(live.state.get().status, "ended")
	f.send({ error: { code: "callFailed" } })
	assert.equal(live.state.get().status, "error")
	const g = fakeNetwork(true)
	const failed = openLive(g.network, 1, "admin.peers", [true], peersReducer)
	await tick()
	assert.equal(failed.state.get().status, "error")
})

test("disposed before the stream is open: it is closed right away", async () => {
	const f = fakeNetwork()
	const live = openLive(f.network, 1, "admin.peers", [true], peersReducer)
	live.dispose()
	await tick()
	assert.equal(f.closed(), 1)
})

test("log entries: read, limited to the newest, filtered", () => {
	assert.deepEqual(logItem([5, "forbidden", "hex:ab", "127.0.0.1", "echo"]), { time: 5, kind: "forbidden", peer: "ab", ip: "127.0.0.1", detail: "echo" })
	assert.deepEqual(logItem([5, "conn", null, null, "x"]), { time: 5, kind: "conn", peer: undefined, ip: undefined, detail: "x" })
	const reduce = logReducer(2)
	const items = [1, 2, 3].reduce((l, t) => reduce(l, [t, "conn", null, null, `d${t}`]), [] as ReturnType<typeof logItem>[])
	assert.deepEqual(items.map((e) => e.time), [2, 3])
	assert.deepEqual(filterLog(items, "D3").map((e) => e.time), [3])
	assert.equal(filterLog(items, " ").length, 2)
	// many accesses push out no other entry (LF12)
	const busy = ["forbidden", "call", "call", "open", "conn", "call"].reduce((l, kind, i) => logReducer(3)(l, [i, kind, null, null, ""]), [] as ReturnType<typeof logItem>[])
	assert.deepEqual(busy.map((e) => [e.time, e.kind]), [[0, "forbidden"], [4, "conn"], [5, "call"]])
	assert.equal(logKindText("call", (k) => `<${k}>`), "<log.kind.call>")
	assert.equal(logKindText("future", (k) => `<${k}>`), "future", "an unknown kind has its name (LF13)")
	const mixed = [...items, logItem([4, "forbidden", null, null, "d4"])]
	assert.deepEqual(filterLog(mixed, "", "forbidden").map((e) => e.time), [4])
	assert.deepEqual(filterLog(mixed, "d2", "conn").map((e) => e.time), [2])
	assert.deepEqual(logKinds(mixed), [{ kind: "conn", n: 2 }, { kind: "forbidden", n: 1 }])
})

test("admin inputs like alligator node …", () => {
	assert.deepEqual(words(" echo, admin.status  x "), ["echo", "admin.status", "x"])
	assert.equal(inputValue("5"), 5)
	assert.equal(inputValue("open"), "open")
	assert.deepEqual(configArgs("mode=open\nlimits.admissionS=5\n\nlimits.x=\"t\""), { mode: "open", limits: { admissionS: 5, x: "t" } })
	assert.equal(configArgs("nokey"), undefined)
	assert.equal(configArgs("=1"), undefined)
	assert.deepEqual(flatten({ mode: "closed", limits: { a: 1, b: [2] } }), [["mode", "closed"], ["limits.a", "1"], ["limits.b", "[2]"]])
	assert.deepEqual(groups([["ops", ["echo"], ["admin."]], "bad"]), [{ name: "ops", rights: ["echo"], prefixes: ["admin."] }])
})

test("scopes of roots (PLANUNG BR11): column, editing, unrestricted", () => {
	assert.deepEqual(rootInfos([{ id: "ed01a" }, { id: "ed01b", scope: { prefixes: ["compute."], groups: [] } }, { x: 1 }, "bad"]),
		[{ id: "ed01a" }, { id: "ed01b", scope: { prefixes: ["compute."], groups: [] } }])
	assert.deepEqual(rootInfos({}), [])
	const text = (all: boolean, prefixes: string, groups: string, maxDays = "") => scopeText({ all, prefixes, groups, maxDays })
	assert.equal(text(true, "compute.", "org:x", "7"), "null")
	assert.equal(text(false, "compute., contacts.", " org:x "), '{"prefixes":["compute.","contacts."],"groups":["org:x"]}')
	assert.equal(text(false, '""', ""), '{"prefixes":[""],"groups":[]}')
	assert.equal(text(false, "", ""), '{"prefixes":[],"groups":[]}', "restricted with nothing: no rights")
	const scope = { prefixes: ["", "a."], groups: ["g"], maxDays: 7 }
	assert.equal(scopeText(scopeForm(scope)), JSON.stringify(scope), "what is there stays when it is edited")
	assert.equal(scopeText(scopeForm()), "null")
	assert.deepEqual(rootInfos([{ id: "r", scope }]), [{ id: "r", scope }])
	assert.deepEqual(["", " 7 ", "365", "0", "366", "1.5", "x"].map(daysValid), [true, true, true, false, false, false, false])
	assert.deepEqual(scopeLine({ prefixes: ["compute."], groups: [] }), ["compute.*", "-"])
	assert.deepEqual(scopeLine({ prefixes: [], groups: ["org:x", "zone:ch"] }), ["-", "org:x zone:ch"])
})
