import { test } from "node:test"
import assert from "node:assert/strict"
import { takesProgram, nodeName, stateIntent } from "./run-forms.ts"
import { createRunService, TRAY_KEYS } from "./run-service.ts"
import { createI18nService } from "./i18n-service.ts"
import type { Invoke, RunNode } from "../core/identities.ts"

test("own program per engine, node name, state colour", () => {
	assert.deepEqual((["rust", "go", "node"] as const).map(takesProgram), [false, true, true])
	assert.equal(nodeName("C:\\nodes\\chat\\node.json"), "chat")
	assert.equal(nodeName("/srv/a/node.json"), "a")
	assert.equal(nodeName("node.json"), "node.json")
	assert.equal(nodeName("C:\\code\\camera\\node\\node.json"), "camera", "a service from `alligator new service`")
	assert.equal(nodeName("node/node.json"), "node")
	assert.equal(nodeName("C:\\node\\node.json"), "node")
	assert.equal(stateIntent("running"), "success")
	assert.equal(stateIntent("failed"), "danger")
	assert.equal(stateIntent("ended"), "informative")
})

test("run service: start selects the node, tray texts follow the language", async () => {
	const calls: [string, unknown][] = []
	let list: RunNode[] = []
	const node = (id: number, state: RunNode["state"]): RunNode => ({
		id, path: `C:\\n${id}\\node.json`, engine: "rust", program: null, state, peer: "p", addresses: [], local: null, discovery: [], methods: 0,
		exit: null, error: null, sinceMs: 0, dhtPort: null, dhtPortTaken: null, pkarrError: null, appKeyName: null, lines: 0,
	})
	const invoke: Invoke = async <T>(cmd: string, args?: Record<string, unknown>) => {
		calls.push([cmd, args])
		if (cmd === "node_list") return JSON.stringify(list) as T
		if (cmd === "node_start") {
			list = [node(2, "running"), ...list]
			return JSON.stringify(list[0]) as T
		}
		if (cmd === "node_stop") {
			list = list.map((n) => n.id === args?.id ? { ...n, state: "stopped" as const } : n)
			return undefined as T
		}
		if (cmd === "config_read") return "{\n}" as T
		if (cmd === "pick_path") return (args?.kind === "folder" ? "C:\\Users\\x\\my-network" : null) as T
		if (cmd === "editor_info") return JSON.stringify(args?.program ? { folder: "C:\\code", apps: ["vscode", "claude"] } : { folder: null, apps: [] }) as T
		if (cmd === "copy_folder") return JSON.stringify({ dir: args?.to, files: ["a.root"] }) as T
		return undefined as T
	}
	const i18n = createI18nService(undefined, "de")
	i18n.addTexts({ de: Object.fromEntries(TRAY_KEYS.map((k) => [`tray.${k}`, `de-${k}`])), en: Object.fromEntries(TRAY_KEYS.map((k) => [`tray.${k}`, `en-${k}`])) })
	const s = createRunService(invoke, undefined, i18n, undefined)
	try {
		const tray = () => calls.filter(([c]) => c === "set_tray_texts").map(([, a]) => (a as { values: Record<string, string> }).values.quit)
		assert.deepEqual(tray(), ["de-quit"])
		i18n.lang.set("en")
		assert.deepEqual(tray(), ["de-quit", "en-quit"])
		const n = await s.start({ path: "C:\\n2\\node.json", engine: "rust" })
		assert.equal(n.id, 2)
		assert.equal(s.selected.get(), 2)
		assert.equal(s.nodes.get()[0]?.state, "running")
		await s.stop(2)
		assert.equal(s.nodes.get()[0]?.state, "stopped")
		assert.equal(await s.readConfig("x"), "{\n}", "read as text, not parsed")
		assert.equal(await s.pickPath("folder"), "C:\\Users\\x\\my-network", "a plain path, not parsed")
		assert.equal(await s.pickPath("open", "C:\\a", ["JSON", ["json"]]), undefined, "cancelled")
		assert.deepEqual(calls.findLast(([c]) => c === "pick_path")?.[1], { kind: "open", start: "C:\\a", filter: ["JSON", ["json"]] })
		assert.deepEqual(await s.codeInfo("C:\\n\\node.json"), { folder: null, apps: [] }, "no code of its own")
		assert.deepEqual(await s.codeInfo("C:\\n\\node.json", "C:\\code\\main.ts"), { folder: "C:\\code", apps: ["vscode", "claude"] })
		await s.openCode("C:\\n\\node.json", "claude")
		assert.deepEqual(calls.findLast(([c]) => c === "editor_open")?.[1], { path: "C:\\n\\node.json", program: null, app: "claude" })
		assert.deepEqual(await s.copyFolder("C:\\a", "E:\\b"), { dir: "E:\\b", files: ["a.root"] })
	} finally {
		s.dispose()
	}
})

test("node rows: started nodes joined with their local connection, others after; auto connect and disconnect", async () => {
	const { newestRuns, nodeRows, toConnect, toDisconnect } = await import("./node-rows.ts")
	const r = (id: number, path: string, state: RunNode["state"], local: string | null = "pipe"): RunNode => ({
		id, path, engine: "rust", program: null, state, peer: null, addresses: [], local, discovery: [], methods: 0, exit: null, error: null, sinceMs: 0, dhtPort: null, dhtPortTaken: null, pkarrError: null, appKeyName: null, lines: 0,
	})
	const c = (id: number, kind: "local" | "network", to: string) => ({ id, peer: `p${id}`, kind, to, status: {}, methods: undefined })
	const run = [r(2, "C:\\a\\node.json", "running"), r(1, "C:\\b\\node.json", "stopped")]
	const conns = [c(7, "network", "/ip4/1.2.3.4/tcp/4100"), c(8, "local", "c:/A/node.json")]
	const rows = nodeRows(run, conns)
	assert.deepEqual(rows.map((x) => [x.key, x.name, x.here, x.conn?.id]), [["run:2", "a", true, 8], ["run:1", "b", true, undefined], ["conn:7", "", false, 7]])
	assert.deepEqual(toConnect(run, [], new Set()).map((x) => x.id), [2])
	assert.deepEqual(toConnect(run, conns, new Set()), [], "already connected")
	assert.deepEqual(toConnect(run, [], new Set([2])), [], "tried before")
	assert.deepEqual(toConnect([r(3, "C:\\d\\node.json", "running", null)], [], new Set()), [], "no local transport")
	assert.deepEqual(toDisconnect([r(2, "C:\\a\\node.json", "stopped")], conns).map((x) => x.id), [8])
	assert.deepEqual(toDisconnect(run, conns), [], "still running")
	// the same node reached twice (same peer ID): one row, the local connection preferred, the other under `also`
	const twice = nodeRows(run, [...conns, { ...c(9, "network", "/ip4/5.6.7.8/tcp/4100"), peer: "p8" }, { ...c(10, "local", "C:/e/node.json"), peer: "p7" }])
	assert.deepEqual(twice.map((x) => [x.key, x.conn?.id, x.also?.map((y) => y.id)]), [["run:2", 8, [9]], ["run:1", undefined, undefined], ["conn:10", 10, [7]]])
	const started = nodeRows([{ ...r(3, "C:\\f\\node.json", "running"), peer: "px" }], [{ ...c(11, "network", "/ip4/9.9.9.9/tcp/1"), peer: "px" }])
	assert.deepEqual(started.map((x) => [x.key, x.conn?.id, x.also?.map((y) => y.id)]), [["run:3", undefined, [11]]])
	// started again: only the newest start of a node.json is a row
	// the overview counts a restarted node once, too (PLANUNG RF27)
	assert.deepEqual(newestRuns([r(6, "C:\\h\\node.json", "stopped"), r(5, "C:\\g\\node.json", "running"), r(4, "c:/G/node.json", "stopped")]).map((x) => x.id), [6, 5])
	assert.deepEqual(nodeRows([r(5, "C:\\g\\node.json", "running"), r(4, "c:/G/node.json", "stopped")], []).map((x) => x.key), ["run:5"])
})

test("next listen address: same host and transport, port after the highest in use", async () => {
	const { nextListen } = await import("./node-rows.ts")
	assert.equal(nextListen(["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/tcp/4102", "/ip4/0.0.0.0/udp/4101/quic-v1"]), "/ip4/127.0.0.1/tcp/4103")
	assert.equal(nextListen(["/ip4/0.0.0.0/udp/4100/quic-v1"]), "/ip4/0.0.0.0/udp/4101/quic-v1")
	assert.equal(nextListen(["/ip4/0.0.0.0/udp/4100/quic-v1", "/ip4/127.0.0.1/tcp/4100"]), "/ip4/127.0.0.1/tcp/4101", "not every node has QUIC")
	assert.equal(nextListen([]), "")
	assert.equal(nextListen(["/dns4/x/tcp/1"]), "")
	assert.equal(nextListen(["/ip4/127.0.0.1/tcp/65535"]), "")
})

test("LAN switch: listen hosts and mdns together", async () => {
	const { lanOf, withLan } = await import("./lan.ts")
	assert.equal(lanOf({ listen: ["/ip4/127.0.0.1/tcp/4100"] }), false)
	assert.equal(lanOf({ listen: ["/ip4/127.0.0.1/tcp/4100", "/ip4/0.0.0.0/udp/4100/quic-v1"] }), true)
	assert.equal(lanOf({}), false, "no listen: only calls others")
	assert.equal(lanOf({ listen: [] }), false)
	assert.deepEqual(withLan({ appKey: "k", listen: ["/ip4/127.0.0.1/tcp/4101", "/ip6/::1/tcp/4101"], mdns: false }, true),
		{ appKey: "k", listen: ["/ip4/0.0.0.0/tcp/4101", "/ip6/::/tcp/4101"], mdns: true })
	assert.deepEqual(withLan({ listen: ["/ip4/192.168.1.5/tcp/4100", "/ip4/0.0.0.0/tcp/4100"] }, false), { listen: ["/ip4/127.0.0.1/tcp/4100"], mdns: false })
	assert.deepEqual(withLan({ listen: [] }, true), { listen: ["/ip4/0.0.0.0/tcp/4100"], mdns: true })
	assert.deepEqual(withLan({ listen: [] }, false), { listen: [], mdns: false })
	assert.deepEqual(withLan({ listen: ["/dns4/x/tcp/1"] }, true), { listen: ["/dns4/x/tcp/1"], mdns: true })
})
