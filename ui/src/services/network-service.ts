import { defineService } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	ConnectionServiceIdentity, I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity,
	type IConnectionService, type II18nService, type INetworkService, type INotificationService, type NodeEntry,
} from "../core/identities.ts"
import { isAppError } from "./connection-service.ts"
import { withoutSecrets } from "./privacy.ts"

/** Text of an error for a notification: catalog text for app errors, else the message. */
export function errorText(e: unknown, i18n: II18nService | undefined): string {
	if (isAppError(e)) return i18n ? withoutSecrets(i18n.t("error." + e.code, e.params)) : e.code
	return withoutSecrets(e instanceof Error ? e.message : String(e))
}

/**
 * The nodes the app is connected to, as a store. Connecting loads `$describe` right away, so the method
 * views have what they need, but without a language: the app also connects when nobody looks (at the
 * start, retries). Errors are reported as notifications and rethrown to the caller.
 */
export function createNetworkService(
	connection: IConnectionService, notifications: INotificationService | undefined, i18n: II18nService | undefined,
): INetworkService {
	const nodes = createStore<NodeEntry[]>([])
	/** Node → language its methods are being asked for in. */
	const asking = new Map<number, string>()
	const update = (id: number, change: (node: NodeEntry) => NodeEntry) =>
		nodes.set((list) => list.map((node) => node.id === id ? change(node) : node))
	const report = (titleKey: string, e: unknown) => {
		notifications?.notify({ intent: "error", title: i18n?.t(titleKey) ?? titleKey, body: errorText(e, i18n) })
	}
	const guarded = async <T>(titleKey: string, f: () => Promise<T>): Promise<T> => {
		try {
			return await f()
		} catch (e) {
			report(titleKey, e)
			throw e
		}
	}
	// quiet attempts (on start, retries) are not shown, only noted in the app's log
	const noted = async <T>(titleKey: string, f: () => Promise<T>): Promise<T> => {
		try {
			return await f()
		} catch (e) {
			notifications?.record({ intent: "warning", title: i18n?.t(titleKey) ?? titleKey, body: errorText(e, i18n) })
			throw e
		}
	}
	return {
		nodes,
		connect: (target, quiet) => (quiet ? <T>(_: string, f: () => Promise<T>) => noted("network.connectFailed", f) : guarded)("network.connectFailed", async () => {
			const info = await connection.connect(target)
			notifications?.record({ intent: "info", title: i18n?.t("network.connected", { to: info.peer }) ?? "connected" })
			// without admin rights: shown as "no admin rights" like after a refused status check
			const entry: NodeEntry = { ...info, methods: undefined, ...(info.forbidden ? { problem: { code: "callFailed", params: { method: "admin.status", code: "403" } } } : {}) }
			nodes.set((list) => [...list.filter((node) => node.id !== info.id), entry])
			try {
				const methods = await connection.describe(info.id)
				update(info.id, (node) => ({ ...node, methods }))
				return { ...entry, methods }
			} catch (e) {
				// a quiet attempt (on start, a node just started) counts as failed: closed, so it is tried again
				if (quiet) {
					nodes.set((list) => list.filter((node) => node.id !== info.id))
					await connection.disconnect(info.id).catch(() => {})
					throw e
				}
				report("network.describeFailed", e)
				update(info.id, (node) => ({ ...node, methods: [] }))
				return { ...entry, methods: [] }
			}
		}),
		async disconnect(id) {
			const peer = nodes.get().find((node) => node.id === id)?.peer
			if (peer) notifications?.record({ intent: "info", title: i18n?.t("network.disconnected", { to: peer }) ?? "disconnected" })
			nodes.set((list) => list.filter((node) => node.id !== id))
			await guarded("network.disconnectFailed", () => connection.disconnect(id))
		},
		keep: (target, peer) => noted("network.keepFailed", () => connection.keep(target, peer)).catch(() => {}),
		kept: () => connection.kept(),
		forget: (peer, kind) => noted("network.keepFailed", () => connection.forget(peer, kind)).catch(() => {}),
		async refresh(id, quiet) {
			try {
				const status = await connection.call(id, "admin.status", []) as Record<string, unknown>
				update(id, (node) => ({ ...node, status, problem: undefined }))
			} catch (e) {
				update(id, (node) => ({ ...node, problem: e }))
				if (!quiet) report("network.refreshFailed", e)
				throw e
			}
		},
		async showMethods(id) {
			const lang = i18n?.lang.get()
			const node = nodes.get().find((n) => n.id === id)
			// without a language the node sends English where it has it (SPEC 7.2)
			if (!lang || !node?.methods?.length || (node.methodsLang ?? "en") === lang || asking.get(id) === lang) return
			asking.set(id, lang)
			try {
				const methods = await connection.describe(id, lang)
				// an answer in a language the user has left meanwhile does not count
				if (i18n?.lang.get() === lang) update(id, (n) => ({ ...n, methods, methodsLang: lang }))
			} catch (e) {
				notifications?.record({ intent: "warning", title: i18n?.t("network.describeFailed") ?? "network.describeFailed", body: errorText(e, i18n) })
			} finally {
				if (asking.get(id) === lang) asking.delete(id)
			}
		},
		call: (id, method, args) => connection.call(id, method, args),
		candidates: (method, kind, needs) => connection.candidates(method, kind, needs),
		balancedCall: (method, args, options) => connection.balancedCall(method, args, options),
		openStream: (id, method, args, onEvent, options) => guarded("network.streamFailed", async () => {
			let open = true
			const stream = await connection.openStream(id, method, args, (e) => { if (open) onEvent(e) }, options)
			return {
				dispose() {
					if (!open) return
					open = false
					connection.closeStream(stream).catch(() => {})
				},
			}
		}),
		admin: (id, op, args, quiet) => quiet ? connection.admin(id, op, args) : guarded("network.adminFailed", () => connection.admin(id, op, args)),
	}
}

export const networkServiceDefinition = defineService({
	friendlyName: "Network",
	produces: [NetworkServiceIdentity],
	consumes: [ConnectionServiceIdentity],
	optional: [NotificationServiceIdentity, I18nServiceIdentity],
	factory: (connection, notifications, i18n) => createNetworkService(connection, notifications, i18n),
})
