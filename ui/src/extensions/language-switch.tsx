import { Button, Tooltip } from "@fluentui/react-components"
import { defineService } from "../core/service-container.ts"
import { I18nServiceIdentity, ShellServiceIdentity } from "../core/identities.ts"
import { useService, useStore } from "../shell/use-store.ts"

/** Button at the end of the left tab strip: switches between German and English. */
export function LanguageSwitch() {
	const i18n = useService(I18nServiceIdentity)
	const lang = useStore(i18n.lang)
	return (
		<Tooltip content={i18n.t("shell.language")} relationship="label" positioning="after">
			<Button size="small" appearance="subtle" style={{ minWidth: "32px", padding: 0 }} aria-label={i18n.t("shell.language")}
				onClick={() => i18n.lang.set(lang === "de" ? "en" : "de")}>
				{lang.toUpperCase()}
			</Button>
		</Tooltip>
	)
}

/** Extension "Language": the switch in the left dock. */
export const languageExtension = defineService({
	friendlyName: "language",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addToolbarItem({ key: "language", dock: "left", placement: "bottom", order: 100, component: LanguageSwitch }),
})
