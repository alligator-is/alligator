import { test } from "node:test"
import assert from "node:assert/strict"
import { engineFields, nodeName, stateIntent } from "./run-forms.ts"
import { createRunService, TRAY_KEYS } from "./run-service.ts"
import { createI18nService } from "./i18n-service.ts"
import type { Invoke, RunNode } from "../core/identities.ts"

test("fields per engine, node name, state colour", () => {
	assert.deepEqual(engineFields("rust"), { program: false, modules: false })
	assert.deepEqual(engineFields("go"), { program: true, modules: false })
	assert.deepEqual(engineFields("node"), { program: true, modules: true })
	assert.equal(nodeName("C:\\nodes\\chat\\node.json"), "chat")
	assert.equal(nodeName("/srv/a/node.json"), "a")
	assert.equal(nodeName("node.json"), "node.json")
	assert.equal(stateIntent("running"), "success")
	assert.equal(stateIntent("failed"), "danger")
	assert.equal(stateIntent("ended"), "informative")
})

test("run service: start selects the node, tray texts follow the language", async () => {
	const calls: [string, unknown][] = []
	let list: RunNode[] = []
	const node = (id: number, state: RunNode["state"]): RunNode => ({
		id, path: `C:\\n${id}\\node.json`, engine: "rust", program: null, modules: [], state, peer: "p", addresses: [], local: null, discovery: [], methods: 0,
		exit: null, error: null, sinceMs: 0, lines: 0,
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
		if (cmd === "pick_path") return (args?.kind === "folder" ? "C:\\Users\\x\\mein-netz" : null) as T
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
		assert.equal(await s.pickPath("folder"), "C:\\Users\\x\\mein-netz", "a plain path, not parsed")
		assert.equal(await s.pickPath("open", "C:\\a", ["JSON", ["json"]]), undefined, "cancelled")
		assert.deepEqual(calls.findLast(([c]) => c === "pick_path")?.[1], { kind: "open", start: "C:\\a", filter: ["JSON", ["json"]] })
		assert.deepEqual(await s.copyFolder("C:\\a", "E:\\b"), { dir: "E:\\b", files: ["a.root"] })
	} finally {
		s.dispose()
	}
})
