import { defineService } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { NicknameServiceIdentity, SettingsServiceIdentity, type INicknameService, type ISettingsService } from "../core/identities.ts"

const KEY = "nicknames"
/** Names longer than this are cut. */
export const NICKNAME_MAX = 40

/** Own names for peer IDs, kept in the settings (only in this app, never sent anywhere). */
export function createNicknameService(settings: ISettingsService | undefined): INicknameService {
	const stored = settings?.get<Record<string, string>>(KEY, {}) ?? {}
	const names = createStore<Record<string, string>>(typeof stored === "object" && stored ? stored : {})
	return {
		names,
		set(peer, name) {
			const clean = name.trim().slice(0, NICKNAME_MAX)
			const next = { ...names.get() }
			if (clean) next[peer] = clean
			else delete next[peer]
			names.set(next)
			settings?.set(KEY, next)
		},
	}
}

export const nicknameServiceDefinition = defineService({
	friendlyName: "Nicknames",
	produces: [NicknameServiceIdentity],
	optional: [SettingsServiceIdentity],
	factory: (settings) => createNicknameService(settings),
})
