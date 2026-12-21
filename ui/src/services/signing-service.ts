import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	I18nServiceIdentity, NotificationServiceIdentity, SigningServiceIdentity,
	type AppError, type II18nService, type INotificationService, type ISigningService, type Invoke, type RootInfo,
} from "../core/identities.ts"
import { errorText } from "./network-service.ts"

/** How often the list of unlocked roots is reloaded (they lock themselves in the Rust part). */
const REFRESH_MS = 30_000

/**
 * Signing through the Rust part (PLANUNG 61, step 5.3): root file, tokens, revocations, tickets. The root
 * key never comes into the UI; the passphrase is handed over once per unlock. Errors are reported as
 * notifications and rethrown.
 */
export function createSigningService(
	invoke: Invoke | undefined, notifications: INotificationService | undefined, i18n: II18nService | undefined,
): ISigningService & IDisposable {
	const roots = createStore<RootInfo[]>([])
	const selected = createStore<string | undefined>(undefined)
	const run = async <T>(titleKey: string, command: string, args?: Record<string, unknown>): Promise<T> => {
		try {
			if (!invoke) throw { code: "noTauri" } satisfies AppError
			const text = await invoke<string>(command, args)
			return (typeof text === "string" && text ? JSON.parse(text) : text) as T
		} catch (e) {
			notifications?.notify({ intent: "error", title: i18n?.t(titleKey) ?? titleKey, body: errorText(e, i18n) })
			throw e
		}
	}
	const refresh = async () => {
		if (!invoke) return
		const list = JSON.parse(await invoke<string>("root_list")) as RootInfo[]
		roots.set(list)
		const s = selected.get()
		if (s === undefined || !list.some((r) => r.path === s)) selected.set(list[0]?.path)
	}
	const opened = async (info: RootInfo) => {
		await refresh().catch(() => {})
		selected.set(info.path)
		return info
	}
	const timer = invoke ? setInterval(() => void refresh().catch(() => {}), REFRESH_MS) : undefined
	return {
		roots,
		selected,
		createRoot: async (path, profile, passphrase) => opened(await run("signing.rootFailed", "root_init", { path, profile, passphrase })),
		unlock: async (path, passphrase) => opened(await run("signing.unlockFailed", "root_unlock", { path, passphrase })),
		async lock(path) {
			await run("signing.lockFailed", "root_lock", { path })
			await refresh()
		},
		refresh,
		issue: (input) => run("signing.issueFailed", "token_issue", { input }),
		inspect: (token, root) => run("signing.inspectFailed", "token_inspect", { token, root }),
		attenuate: (token, root, only, expiresMs, out) => run("signing.attenuateFailed", "token_attenuate", { token, root, only, expiresMs, out }),
		revoke: (root, what, block, untilMs, out) => run("signing.revokeFailed", "token_revoke", { root, what, block, untilMs, out }),
		createTicket: (node, addrs, staticEk) => run("signing.ticketFailed", "ticket_create", { node, addrs, staticEk }),
		inspectTicket: (ticket) => run("signing.ticketFailed", "ticket_inspect", { ticket }),
		dispose() {
			if (timer) clearInterval(timer)
		},
	}
}

export const signingServiceDefinition = (invoke: Invoke | undefined) => defineService({
	friendlyName: "Signing",
	produces: [SigningServiceIdentity],
	optional: [NotificationServiceIdentity, I18nServiceIdentity],
	factory: (notifications, i18n) => createSigningService(invoke, notifications, i18n),
})
