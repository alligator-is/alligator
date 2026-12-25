/**
 * Services of the app without browser and without the Rust part (PLANUNG 9.3b: services are tested
 * headless). The Rust part is replaced by a fake `invoke` that answers like the Tauri commands.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createServiceContainer } from "../core/service-container.ts"
import {
	CommandServiceIdentity, I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, SelectionServiceIdentity,
	ShellServiceIdentity, type Invoke, type Notification, type StreamEvent,
} from "../core/identities.ts"
import { coreServiceDefinitions, createAppContainer } from "../create-app.ts"
import { argText, createConnectionService, isAppError } from "./connection-service.ts"
import { choiceOf, createI18nService, fill, langOf, swissSpelling } from "./i18n-service.ts"
import { errorText } from "./network-service.ts"
import { createSettingsService } from "./settings-service.ts"
import { createAppearanceService } from "./appearance-service.ts"
import { TEXTS } from "../texts.ts"

/** A fake Rust part: one node with two methods; records the calls. */
function fakeInvoke() {
	const calls: { command: string, args?: Record<string, unknown> }[] = []
	let next = 1
	const invoke: Invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
		calls.push({ command, args })
		const answer = (v: unknown) => v as T
		switch (command) {
			case "connect": {
				const target = args?.target as { kind: string, node?: string }
				if (target.node === "missing.json") throw { code: "nodeConfig", params: { text: "not found" } }
				return answer(`{"id":${next++},"peer":"peer1","kind":"local","to":"pipe","status":{"version":"0.53","profile":"pq"}}`)
			}
			case "describe":
				return answer(`[{"name":"admin.status","kind":0,"desc":"Status"},{"name":"admin.log","kind":2}]`)
			case "call":
				if (args?.method === "boom") throw { code: "callFailed", params: { method: "boom", code: "403", text: "" } }
				return answer(`{"z":1,"a":${JSON.stringify(args?.args)}}`)
			case "disconnect":
				return answer(undefined)
			default:
				throw new Error("unknown command " + command)
		}
	}
	return { invoke, calls }
}

const app = (invoke: Invoke | undefined) =>
	createAppContainer({ invoke, lang: "de", persist: false })

test("texts: languages, placeholders, all catalogs have the same keys", () => {
	assert.equal(langOf("de-DE"), "de")
	assert.equal(langOf("en-US"), "en")
	assert.equal(langOf("fr-CH"), "fr")
	assert.equal(langOf("it-CH"), "it")
	assert.equal(langOf("es-419"), "es")
	assert.equal(langOf("pt-BR"), "en")
	assert.equal(langOf(undefined), "en")
	assert.equal(fill("{a} und {b} {c}", { a: 1, b: "x" }), "1 und x {c}")
	const marks = (text: string) => [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort()
	for (const [lang, catalog] of Object.entries(TEXTS)) {
		assert.deepEqual(Object.keys(catalog), Object.keys(TEXTS.en), `${lang}: same keys in the same order as en`)
		for (const [k, v] of Object.entries(TEXTS.en)) assert.deepEqual(marks(catalog[k]!), marks(v), `${lang} ${k}: placeholders`)
	}
	const i18n = createI18nService(createSettingsService({ persist: false }), "de")
	assert.equal(i18n.t("nodes.connect"), "Verbinden")
	i18n.lang.set("en")
	assert.equal(i18n.t("nodes.connect"), "Connect")
	assert.equal(i18n.t("unknown.key"), "unknown.key")
	const extra = i18n.addTexts({ en: { "nodes.connect": "Link" } })
	assert.equal(i18n.t("nodes.connect"), "Link")
	extra.dispose()
	assert.equal(i18n.t("nodes.connect"), "Connect")
})

test("light is the default; the choice is remembered", () => {
	const settings = createSettingsService({ persist: false })
	const appearance = createAppearanceService(settings)
	assert.equal(appearance.dark.get(), false)
	appearance.dark.set(true)
	assert.equal(createAppearanceService(settings).dark.get(), true)
})

test("the chosen language is remembered in the settings", () => {
	const settings = createSettingsService({ persist: false })
	createI18nService(settings, "de").lang.set("en")
	assert.equal(createI18nService(settings, "de").lang.get(), "en")
})

test("language: by default and with 'system' the app follows the system language", () => {
	const settings = createSettingsService({ persist: false })
	const i18n = createI18nService(settings, "en")
	assert.equal(i18n.choice.get(), "system")
	assert.equal(i18n.system, "en")
	assert.equal(i18n.lang.get(), "en")
	i18n.choice.set("de")
	assert.equal(i18n.lang.get(), "de")
	assert.equal(settings.get("lang", undefined), "de")
	// a later start with another system language keeps the choice
	assert.equal(createI18nService(settings, "en").lang.get(), "de")
	i18n.choice.set("system")
	assert.equal(i18n.lang.get(), "en")
	assert.equal(settings.get("lang", undefined), undefined)
	// back to 'system': the next start takes the system language of then
	assert.equal(createI18nService(settings, "de").lang.get(), "de")
	assert.equal(createI18nService(settings, "de").choice.get(), "system")
	// the palette's toggle sets the language directly: that is a choice too
	i18n.lang.set("de")
	assert.equal(i18n.choice.get(), "de")
	assert.equal(choiceOf("xx"), "system")
	assert.equal(choiceOf(undefined), "system")
	assert.equal(choiceOf("de-CH"), "de-CH")
})

test("language: Swiss Standard German and the fallback to English", () => {
	assert.equal(langOf("de-CH"), "de-CH")
	assert.equal(langOf("de-LI"), "de-CH")
	assert.equal(langOf("de-ch-u-ca-gregory"), "de-CH")
	assert.equal(langOf("de-AT"), "de")
	assert.equal(langOf("de"), "de")
	assert.equal(langOf("rm-CH"), "en")
	assert.equal(langOf(undefined), "en")
	assert.equal(swissSpelling("Schließen „Größe“ und ‚Maß‘ STRAẞE"), "Schliessen «Grösse» und ‹Mass› STRASSE")
	const i18n = createI18nService(createSettingsService({ persist: false }), "de-CH")
	assert.equal(i18n.lang.get(), "de-CH")
	assert.equal(i18n.t("nodes.connect"), "Verbinden")
	i18n.addTexts({ de: { "t.swiss": "Größe von {x}" }, en: { "t.swiss": "Size of {x}", "t.onlyEn": "only English" } })
	// the German text in Swiss spelling; what is filled in stays as it is
	assert.equal(i18n.t("t.swiss", { x: "Straße" }), "Grösse von Straße")
	// a text missing in a language comes in English
	assert.equal(i18n.t("t.onlyEn"), "only English")
	// a Swiss text of its own wins over the German one
	i18n.addTexts({ "de-CH": { "t.swiss": "Grösse ({x})" } })
	assert.equal(i18n.t("t.swiss", { x: 1 }), "Grösse (1)")
})

test("arguments for the Rust part: hex stays, everything else as JSON", () => {
	assert.equal(argText("hex:ab01"), "hex:ab01")
	assert.equal(argText("42"), "\"42\"")
	assert.equal(argText(42), "42")
	assert.equal(argText({ a: [1] }), "{\"a\":[1]}")
	assert.equal(argText(undefined), "null")
})

test("without Tauri every call fails with noTauri", async () => {
	const c = createConnectionService(undefined)
	assert.equal(c.available, false)
	await assert.rejects(c.connect({ kind: "local", node: "x" }), (e) => isAppError(e) && e.code === "noTauri")
})

test("network: connect loads $describe, selects the node, calls keep the key order", async () => {
	const { invoke, calls } = fakeInvoke()
	const container = app(invoke)
	try {
		const network = container.get(NetworkServiceIdentity)!
		const selection = container.get(SelectionServiceIdentity)!
		const node = await network.connect({ kind: "local", node: "node.json" })
		assert.equal(node.peer, "peer1")
		assert.deepEqual(node.methods?.map((m) => m.name), ["admin.status", "admin.log"])
		assert.equal(selection.node.get(), node.id)
		assert.deepEqual(Object.keys(network.nodes.get()[0]!.status), ["version", "profile"])

		const result = await network.call(node.id, "echo", ["hex:00", "text", 7]) as Record<string, unknown>
		assert.deepEqual(Object.keys(result), ["z", "a"])
		assert.deepEqual(result.a, ["hex:00", "\"text\"", "7"])

		selection.method.set("admin.status")
		await network.disconnect(node.id)
		assert.equal(network.nodes.get().length, 0)
		assert.equal(selection.node.get(), undefined)
		assert.equal(selection.method.get(), undefined)
		// background calls of other services (tray texts, list of started nodes) do not count here
		const background = new Set(["set_tray_texts", "node_list", "root_list", "node_autostart_list", "group_roots"])
		assert.deepEqual(calls.map((c) => c.command).filter((c) => !background.has(c)), ["connect", "describe", "call", "disconnect"])
	} finally {
		container.dispose()
	}
})

test("methods in the language of the app: asked for once someone looks, again on a change, without a new connection", async () => {
	const { invoke, calls } = fakeInvoke()
	const texts: Record<string, string> = { "": "greets", de: "begrüßt", fr: "salue" }
	const late: (() => void)[] = []
	let hold = false
	const container = app(async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
		if (command !== "describe") return invoke<T>(command, args)
		calls.push({ command, args })
		const lang = String(args?.lang)
		if (hold) await new Promise<void>((r) => late.push(r))
		if (lang === "it") throw { code: "callFailed", params: { method: "$describe", code: "502", text: "" } }
		return `[{"name":"hello","kind":0,"desc":${JSON.stringify(texts[lang] ?? texts[""])}}]` as T
	})
	try {
		const network = container.get(NetworkServiceIdentity)!
		const i18n = container.get(I18nServiceIdentity)!
		const seen: Notification[] = []
		container.get(NotificationServiceIdentity)!.notifications.on((n) => seen.push(n))
		const asked = () => calls.filter((c) => c.command === "describe").map((c) => c.args?.lang)
		const desc = () => network.nodes.get()[0]!.methods![0]!.desc
		const { id } = await network.connect({ kind: "local", node: "node.json" })
		assert.deepEqual([asked(), desc()], [[""], "greets"], "connecting says nothing about the language")
		await Promise.all([network.showMethods(id), network.showMethods(id)])
		await network.showMethods(id)
		assert.deepEqual([asked(), desc()], [["", "de"], "begrüßt"], "once for two views")
		i18n.lang.set("fr")
		await network.showMethods(id)
		assert.deepEqual([asked(), desc()], [["", "de", "fr"], "salue"])
		// fails: the old texts stay, nothing pops up
		i18n.lang.set("it")
		await network.showMethods(id)
		assert.deepEqual([desc(), seen.length], ["salue", 0])
		// the language changes while the node still answers: the late answer does not count
		hold = true
		i18n.lang.set("de")
		const first = network.showMethods(id)
		i18n.lang.set("en")
		const second = network.showMethods(id)
		assert.equal(late.length, 2)
		late[1]!()
		await second
		late[0]!()
		await first
		assert.equal(desc(), "greets")
		assert.equal(calls.filter((c) => c.command === "connect").length, 1)
		await network.showMethods(99)
	} finally {
		container.dispose()
	}
})

test("streams through the channel; admin operations with texts", async () => {
	const commands: { command: string, args?: Record<string, unknown> }[] = []
	const invoke: Invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
		commands.push({ command, args })
		if (command === "open_stream") {
			const channel = args?.onEvent as { on: (text: string) => void }
			channel.on(`{"item":{"z":1,"a":2}}`)
			channel.on(`{"end":1}`)
			return 7 as T
		}
		if (command === "admin") return `["root1"]` as T
		return undefined as T
	}
	const c = createConnectionService(invoke, (on) => ({ on }))
	const events: StreamEvent[] = []
	assert.equal(await c.openStream(1, "admin.peers", [true], (e) => events.push(e)), 7)
	assert.deepEqual(events, [{ item: { z: 1, a: 2 } }, { end: 1 }])
	assert.deepEqual(Object.keys((events[0] as { item: object }).item), ["z", "a"])
	assert.deepEqual(commands[0]!.args?.args, ["true"])
	await c.closeStream(7)
	assert.deepEqual(await c.admin(1, "roots.ls", []), ["root1"])
	assert.deepEqual(commands.map((x) => x.command), ["open_stream", "close_stream", "admin"])
	await assert.rejects(createConnectionService(invoke).openStream(1, "x", [], () => {}), (e) => isAppError(e) && e.code === "noTauri")
})

test("network: errors become notifications with catalog texts and are rethrown", async () => {
	const { invoke } = fakeInvoke()
	const container = app(invoke)
	const seen: Notification[] = []
	container.get(NotificationServiceIdentity)!.notifications.on((n) => seen.push(n))
	const network = container.get(NetworkServiceIdentity)!
	await assert.rejects(network.connect({ kind: "local", node: "missing.json" }))
	assert.equal(seen.length, 1)
	assert.equal(seen[0]!.title, "Verbinden fehlgeschlagen")
	assert.equal(seen[0]!.body, "node.json nicht lesbar: not found")
	const i18n = container.get(I18nServiceIdentity)!
	assert.equal(errorText({ code: "callFailed", params: { method: "boom", code: 403, text: "" } }, i18n), "boom: 403 ")
	assert.equal(errorText(new Error("plain"), i18n), "plain")
	container.dispose()
})

test("commands: one command, two ways", async () => {
	const { invoke } = fakeInvoke()
	const container = app(invoke)
	const commands = container.get(CommandServiceIdentity)!
	assert.deepEqual(commands.commands.get().map((c) => c.id), ["node.call", "node.connect", "node.disconnect", "node.list"])
	const r = await commands.execute("node.connect", { target: "{\"kind\":\"local\",\"node\":\"node.json\"}" }) as { id: number, methods: number }
	assert.equal(r.methods, 2)
	assert.deepEqual(await commands.execute("node.list"), [{ id: r.id, peer: "peer1", kind: "local", to: "pipe" }])
	await assert.rejects(commands.execute("node.call", { method: "x" }), /missing required argument "id"/)
	container.dispose()
})

test("built-in extensions can be left out; own ones come in through services", () => {
	const registered: string[] = []
	const ext = (name: string) => ({
		friendlyName: name,
		consumes: [ShellServiceIdentity],
		factory: () => { registered.push(name); return {} },
	})
	const container = createAppContainer({
		invoke: undefined, lang: "en", persist: false,
		extensions: [ext("nodes"), ext("methods")], exclude: ["methods"], services: [ext("own")],
	})
	assert.deepEqual(registered.sort(), ["nodes", "own"])
	assert.equal(container.pendingServices.length, 0)
	assert.equal(container.failedServices.length, 0)
	container.dispose()
})

test("all core services start", () => {
	const container = createServiceContainer("test")
	container.addServices(...coreServiceDefinitions({ invoke: undefined, lang: "en", persist: false }))
	assert.deepEqual(container.pendingServices, [])
	assert.deepEqual(container.failedServices, [])
	assert.ok(container.get(ShellServiceIdentity)!.workspaces.get().some((w) => w.key === "network"))
	container.dispose()
})
