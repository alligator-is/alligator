import { defineService } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { AppearanceServiceIdentity, SettingsServiceIdentity, type IAppearanceService, type ISettingsService } from "../core/identities.ts"

const DARK_KEY = "dark"

/** Light or dark: the user's choice from the settings, otherwise light. */
export function createAppearanceService(settings: ISettingsService | undefined): IAppearanceService {
	const dark = createStore<boolean>(settings?.get<boolean>(DARK_KEY, false) ?? false)
	dark.subscribe(() => settings?.set(DARK_KEY, dark.get()))
	return { dark }
}

export const appearanceServiceDefinition = defineService({
	friendlyName: "Appearance",
	produces: [AppearanceServiceIdentity],
	optional: [SettingsServiceIdentity],
	factory: (settings) => createAppearanceService(settings),
})
