import { Button, Tooltip } from "@fluentui/react-components"
import { EyeOffRegular, EyeRegular, WeatherMoonRegular, WeatherSunnyRegular } from "@fluentui/react-icons"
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

/** Button above it: hides IDs on the screen or shows them again (the eye at each ID still shows one). */
export function HideIdsSwitch() {
	const i18n = useService(I18nServiceIdentity)
	const appearance = useService(AppearanceServiceIdentity)
	const hidden = useStore(appearance.hideIds)
	useStore(i18n.lang)
	const label = i18n.t(hidden ? "shell.showIds" : "shell.hideIds")
	return (
		<Tooltip content={label} relationship="label" positioning="after">
			<Button size="small" appearance={hidden ? "primary" : "subtle"} style={{ minWidth: "32px", padding: 0 }} aria-pressed={hidden} data-hide-ids={hidden}
				icon={hidden ? <EyeOffRegular /> : <EyeRegular />} onClick={() => appearance.hideIds.set(!hidden)} />
		</Tooltip>
	)
}

/** Extension "Appearance": the switches in the left dock, above the language. */
export const appearanceExtension = defineService({
	friendlyName: "appearance",
	consumes: [ShellServiceIdentity],
	factory: (shell) => {
		const a = shell.addToolbarItem({ key: "hideIds", dock: "left", placement: "bottom", order: 85, component: HideIdsSwitch })
		const b = shell.addToolbarItem({ key: "appearance", dock: "left", placement: "bottom", order: 90, component: AppearanceSwitch })
		return { dispose: () => { a.dispose(); b.dispose() } }
	},
})
