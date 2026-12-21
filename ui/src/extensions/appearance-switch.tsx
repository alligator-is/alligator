import { Button, Tooltip } from "@fluentui/react-components"
import { WeatherMoonRegular, WeatherSunnyRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import { AppearanceServiceIdentity, I18nServiceIdentity, ShellServiceIdentity } from "../core/identities.ts"
import { useService, useStore } from "../shell/use-store.ts"

/** Button at the end of the left tab strip: switches between dark (default) and light. */
export function AppearanceSwitch() {
	const i18n = useService(I18nServiceIdentity)
	const appearance = useService(AppearanceServiceIdentity)
	const dark = useStore(appearance.dark)
	useStore(i18n.lang)
	const label = i18n.t(dark ? "shell.light" : "shell.dark")
	return (
		<Tooltip content={label} relationship="label" positioning="after">
			<Button size="small" appearance="subtle" style={{ minWidth: "32px", padding: 0 }}
				icon={dark ? <WeatherSunnyRegular /> : <WeatherMoonRegular />} onClick={() => appearance.dark.set(!dark)} />
		</Tooltip>
	)
}

/** Extension "Appearance": the switch in the left dock, above the language. */
export const appearanceExtension = defineService({
	friendlyName: "appearance",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addToolbarItem({ key: "appearance", dock: "left", placement: "bottom", order: 90, component: AppearanceSwitch }),
})
