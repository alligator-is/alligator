import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	I18nServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, SettingsServiceIdentity,
	type AppError, type CodeInfo, type FoundUpdate, type II18nService, type INotificationService, type IRunService, type ISettingsService, type Invoke, type RunNode,
	type StartInput, type RootBackup,
} from "../core/identities.ts"
import { errorText } from "./network-service.ts"

/** How often the list of started nodes is reloaded (states change in the Rust part). */
const REFRESH_MS = 1500
/** Keys of the tray menu texts (`tray.<key>` in the catalog). */
export const TRAY_KEYS = ["open", "stopAll", "quit", "running", "none", "stop"] as const

/**
 * Nodes started from the app (PLANUNG 61, step 5.4) and `node.json` in the editor, through the Rust
 * part. Errors are reported as notifications and rethrown. Gives the tray menu its texts in the UI's
 * language.
 */
export function createRunService(
	invoke: Invoke | undefined, notifications: INotificationService | undefined, i18n: II18nService | undefined,
	settings: ISettingsService | undefined,
): IRunService & IDisposable {
	const nodes = createStore<RunNode[]>([])
	const selected = createStore<number | undefined>(undefined)
	const autostartNodes = createStore<StartInput[]>([])
	const configPath = createStore<string>(settings?.get<string>("run.configPath", "") ?? "")
	const unsubPath = configPath.subscribe(() => settings?.set("run.configPath", configPath.get()))
	const run = async <T>(titleKey: string, command: string, args?: Record<string, unknown>, raw = false, quiet = false): Promise<T> => {
		try {
			if (!invoke) throw { code: "noTauri" } satisfies AppError
			const out = await invoke<string>(command, args)
			return (!raw && typeof out === "string" && out ? JSON.parse(out) : out) as T
		} catch (e) {
			if (!quiet) notifications?.notify({ intent: "error", title: i18n?.t(titleKey) ?? titleKey, body: errorText(e, i18n) })
			throw e
		}
	}
	const refresh = async () => {
		if (!invoke) return
		const list = JSON.parse(await invoke<string>("node_list")) as RunNode[]
		nodes.set(list)
		const s = selected.get()
		if (s === undefined || !list.some((n) => n.id === s)) selected.set(list[0]?.id)
	}
	const timer = invoke ? setInterval(() => void refresh().catch(() => {}), REFRESH_MS) : undefined
	const trayTexts = () => {
		if (!invoke || !i18n) return
		// with the language for the questions the Rust part asks by itself
		const values = { ...Object.fromEntries(TRAY_KEYS.map((k) => [k, i18n.t(`tray.${k}`)])), lang: i18n.lang.get() }
		void invoke("set_tray_texts", { values }).catch(() => {})
	}
	trayTexts()
	if (invoke) void invoke<string>("node_autostart_list").then((s) => { if (typeof s === "string" && s) autostartNodes.set(JSON.parse(s) as StartInput[]) }, () => {})
	const unsubLang = i18n?.lang.subscribe(trayTexts)
	return {
		nodes,
		selected,
		configPath,
		async start(input) {
			try {
				const n = await run<RunNode>("run.startFailed", "node_start", { input })
				selected.set(n.id)
				return n
			} finally {
				await refresh().catch(() => {})
			}
		},
		async stop(id) {
			await run("run.stopFailed", "node_stop", { id })
			await refresh()
		},
		output: (id, from) => run("run.outputFailed", "node_output", { id, from }),
		async forget() {
			await run("run.forgetFailed", "node_forget")
			await refresh()
		},
		refresh,
		init: (input) => run("run.initFailed", "node_init", { input }, true),
		readConfig: (path, quiet) => run("run.readFailed", "config_read", { path }, true, quiet),
		appKey: (path) => run("run.readFailed", "app_key_read", { path }, true),
		checkConfig: (text) => run("run.checkFailed", "config_check", { text }),
		writeConfig: (path, text) => run("run.writeFailed", "config_write", { path, text }),
		changeConfig: (path, changes) => run("run.writeFailed", "config_change", { path, changes }),
		keptPeers: (path) => run("run.readFailed", "kept_peers", { path }, false, true),
		keepPeer: (path, peer, on, address) => run("run.writeFailed", "keep_set", { path, peer, on, address: address ?? null }),
		configSchema: () => run("run.schemaFailed", "config_schema"),
		copyFolder: (from, to) => run<RootBackup>("backup.failed", "copy_folder", { from, to }),
		async suggestDir(name) {
			if (!invoke) return undefined
			return (await invoke<string | null>("suggest_dir", { name }).catch(() => null)) ?? undefined
		},
		async codeInfo(path, program) {
			const none: CodeInfo = { folder: null, apps: [] }
			if (!invoke) return none
			return await run<CodeInfo | undefined>("center.openCodeFailed", "editor_info", { path, program: program ?? null }, false, true).catch(() => none) ?? none
		},
		openCode: (path, app, program) => run("center.openCodeFailed", "editor_open", { path, program: program ?? null, app }),
		async pickPath(kind, start, filter) {
			if (!invoke) return undefined
			// a plain path, not JSON
			const p = await run<string | null>("run.pickFailed", "pick_path", { kind, start: start || null, filter: filter ?? null }, true)
			return p ?? undefined
		},
		autostartNodes,
		async setNodeAutostart(input, on) {
			autostartNodes.set(await run<StartInput[]>("run.autostartFailed", "node_autostart_set", { input, on }))
		},
		appAutostart: () => run("system.autostartFailed", "autostart_get"),
		setAppAutostart: (on) => run("system.autostartFailed", "autostart_set", { on }),
		updateInfo: () => run("system.updateFailed", "update_info"),
		configureUpdates: (url, trust) => run("system.updateFailed", "update_configure", { url, trust: trust || null }),
		async checkUpdate() {
			return (await run<{ update: FoundUpdate | null }>("system.updateFailed", "update_check")).update
		},
		installUpdate: () => run("system.updateFailed", "update_install"),
		dispose() {
			if (timer) clearInterval(timer)
			unsubLang?.()
			unsubPath()
		},
	}
}

export const runServiceDefinition = (invoke: Invoke | undefined) => defineService({
	friendlyName: "Run",
	produces: [RunServiceIdentity],
	optional: [NotificationServiceIdentity, I18nServiceIdentity, SettingsServiceIdentity],
	factory: (notifications, i18n, settings) => createRunService(invoke, notifications, i18n, settings),
})
