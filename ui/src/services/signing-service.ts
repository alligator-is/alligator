import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	I18nServiceIdentity, NotificationServiceIdentity, SettingsServiceIdentity, SigningServiceIdentity,
	type AppError, type II18nService, type INotificationService, type ISettingsService, type ISigningService, type Invoke,
	type IssuedEntry, type IssuedToken, type MandateInfo, type Revoked, type RootBackup, type RootInfo, type TokenInfo,
} from "../core/identities.ts"
import { errorText } from "./network-service.ts"

/** How often the list of unlocked roots is reloaded (they lock themselves in the Rust part). */
const REFRESH_MS = 30_000
const ISSUED_KEY = "signing.issued"
const KNOWN_ROOTS_KEY = "signing.knownRoots"
/** At most this many issued tokens stay in the list. */
export const ISSUED_MAX = 500

/**
 * Signing through the Rust part (PLANUNG 61, step 5.3): root file, tokens, revocations, tickets. The root
 * key never comes into the UI; the passphrase is handed over once per unlock. Errors are reported as
 * notifications and rethrown.
 */
export function createSigningService(
	invoke: Invoke | undefined, notifications: INotificationService | undefined, i18n: II18nService | undefined,
	settings?: ISettingsService, now: () => number = Date.now,
): ISigningService & IDisposable {
	const roots = createStore<RootInfo[]>([])
	const saved = settings?.get<IssuedEntry[]>(ISSUED_KEY, []) ?? []
	const issued = createStore<IssuedEntry[]>(Array.isArray(saved) ? saved : [])
	const keep = (next: IssuedEntry[]) => {
		issued.set(next.slice(0, ISSUED_MAX))
		settings?.set(ISSUED_KEY, issued.get())
	}
	const selected = createStore<string | undefined>(undefined)
	// root IDs the app created or unlocked: they check the zones of nodes (4e.6)
	const savedRoots = settings?.get<string[]>(KNOWN_ROOTS_KEY, []) ?? []
	const knownRoots = createStore<string[]>(Array.isArray(savedRoots) ? savedRoots.filter((r) => typeof r === "string") : [])
	const sendRoots = () => {
		if (invoke) void Promise.resolve(invoke("group_roots", { roots: knownRoots.get() })).catch(() => {})
	}
	const remember = (ids: string[]) => {
		const next = [...new Set([...knownRoots.get(), ...ids.filter((x) => x)])].sort()
		if (next.length === knownRoots.get().length) return
		knownRoots.set(next)
		settings?.set(KNOWN_ROOTS_KEY, next)
		sendRoots()
	}
	sendRoots()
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
		remember(list.map((r) => r.rootId))
		const s = selected.get()
		if (s === undefined || !list.some((r) => r.path === s)) selected.set(list[0]?.path)
	}
	const opened = async (info: RootInfo) => {
		remember([info.rootId])
		await refresh().catch(() => {})
		selected.set(info.path)
		return info
	}
	const timer = invoke ? setInterval(() => void refresh().catch(() => {}), REFRESH_MS) : undefined
	return {
		roots,
		knownRoots,
		selected,
		createRoot: async (path, profile, passphrase) => opened(await run("signing.rootFailed", "root_init", { path, profile, passphrase })),
		unlock: async (path, passphrase) => opened(await run("signing.unlockFailed", "root_unlock", { path, passphrase })),
		backup: (path, dir) => run<RootBackup>("backup.failed", "root_backup", { path, dir }),
		async lock(path) {
			await run("signing.lockFailed", "root_lock", { path })
			await refresh()
		},
		refresh,
		async issue(input) {
			const token = await run<IssuedToken>("signing.issueFailed", "token_issue", { input })
			const root = roots.get().find((r) => r.path === input.root)
			// the revocation ID of the authority block, to mark the entry when the app revokes it (quietly: only a note)
			let revocationId: string | undefined
			if (invoke && root) {
				try {
					// checked against the root ID (the inspection takes an ID or an `.id` file, not the root file)
					const info = JSON.parse(await invoke<string>("token_inspect", { token: token.token, root: root.rootId })) as TokenInfo
					revocationId = info.blocks[0]?.revocationId
				} catch { /* the list just lacks it */ }
			}
			keep([{
				issuedMs: now(), expiresMs: token.expiresMs, rootId: root?.rootId ?? "", profile: root?.profile ?? "pq", holder: input.holder,
				rights: input.rights, prefixes: input.prefixes, groups: input.groups, out: token.out, revocationId,
				...(input.mandates?.length ? { partner: true as const } : {}),
			}, ...issued.get()])
			return token
		},
		inspect: async (token, root, quiet) => {
			if (!quiet) return run("signing.inspectFailed", "token_inspect", { token, root })
			if (!invoke) throw { code: "noTauri" } satisfies AppError
			return JSON.parse(await invoke<string>("token_inspect", { token, root })) as TokenInfo
		},
		attenuate: (token, root, only, expiresMs, out) => run("signing.attenuateFailed", "token_attenuate", { token, root, only, expiresMs, out }),
		async revoke(root, what, block, untilMs, out) {
			const r = await run<Revoked>("signing.revokeFailed", "token_revoke", { root, what, block, untilMs, out })
			if (issued.get().some((e) => e.revocationId === r.revocationId)) {
				keep(issued.get().map((e) => e.revocationId === r.revocationId ? { ...e, revokedMs: now() } : e))
			}
			return r
		},
		partners: async (root) => invoke && root ? JSON.parse(await invoke<string>("partner_list", { root })) as MandateInfo[] : [],
		allowPartner: (input) => run("signing.partnerFailed", "partner_allow", { input }),
		revokePartner: (root, partner) => run("signing.revokeFailed", "partner_revoke", { root, partner }),
		inspectMandate: (mandate) => run("signing.mandateFailed", "mandate_inspect", { mandate }),
		renewKey: (root, node, o) => run("netkey.failed", "network_key_renew", { root, node, fast: o.fast === true, out: o.out ?? [], back: o.back ?? [] }),
		createTicket: (node, addrs, staticEk) => run("signing.ticketFailed", "ticket_create", { node, addrs, staticEk }),
		inspectTicket: (ticket) => run("signing.ticketFailed", "ticket_inspect", { ticket }),
		qr: (text) => run("signing.ticketFailed", "qr_text", { text }),
		issued,
		forgetIssued: (filter) => keep(issued.get().filter((e) => !filter(e))),
		dispose() {
			if (timer) clearInterval(timer)
		},
	}
}

export const signingServiceDefinition = (invoke: Invoke | undefined) => defineService({
	friendlyName: "Signing",
	produces: [SigningServiceIdentity],
	optional: [NotificationServiceIdentity, I18nServiceIdentity, SettingsServiceIdentity],
	factory: (notifications, i18n, settings) => createSigningService(invoke, notifications, i18n, settings),
})
