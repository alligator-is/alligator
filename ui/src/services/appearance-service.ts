import { defineService } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { AppearanceServiceIdentity, SettingsServiceIdentity, type IAppearanceService, type ISettingsService } from "../core/identities.ts"

const DARK_KEY = "dark"
const HIDE_IDS_KEY = "hideIds"

/** Light or dark and hidden IDs: the user's choice from the settings, otherwise light and IDs shown. */
export function createAppearanceService(settings: ISettingsService | undefined): IAppearanceService {
	const dark = createStore<boolean>(settings?.get<boolean>(DARK_KEY, false) ?? false)
	dark.subscribe(() => settings?.set(DARK_KEY, dark.get()))
	const hideIds = createStore<boolean>(settings?.get<boolean>(HIDE_IDS_KEY, false) ?? false)
	hideIds.subscribe(() => settings?.set(HIDE_IDS_KEY, hideIds.get()))
	return { dark, hideIds }
}

export const appearanceServiceDefinition = defineService({
	friendlyName: "Appearance",
	produces: [AppearanceServiceIdentity],
	optional: [SettingsServiceIdentity],
	factory: (settings) => createAppearanceService(settings),
})
