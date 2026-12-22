/**
 * The gear at the end of the workspace bar: one dialog for everything about the app itself (language,
 * light or dark, hidden IDs, start at login, updates) instead of switches in the docks.
 */
import { createStore } from "../core/store.ts"
import {
	Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Divider, Field, makeStyles, Radio, RadioGroup, Switch, tokens, Tooltip,
} from "@fluentui/react-components"
import { SettingsRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import { AppearanceServiceIdentity, I18nServiceIdentity, ShellServiceIdentity, type Lang, type LangChoice } from "../core/identities.ts"
import { useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { AppPanel } from "./run-panels.tsx"

const open = createStore(false)

/** Each language under its own name, so it is found in any language. */
const LANG_NAMES: Record<Lang, string> = { de: "Deutsch", en: "English" }

const useStyles = makeStyles({
	surface: { maxWidth: "560px", width: "100%" },
	body: { display: "flex", flexDirection: "column", gap: "12px" },
	hint: { color: tokens.colorNeutralForeground3 },
	app: { overflowX: "hidden", "& > div": { padding: 0 } },
})

function Gear() {
	const t = useText()
	return (
		<Tooltip content={t("settings.title")} relationship="label">
			<Button size="small" appearance="subtle" icon={<SettingsRegular />} data-settings="" onClick={() => open.set(true)} />
		</Tooltip>
	)
}

function SettingsDialog() {
	const styles = useStyles()
	const t = useText()
	const shown = useStore(open)
	const i18n = useService(I18nServiceIdentity)
	const appearance = useService(AppearanceServiceIdentity)
	const choice = useStore(i18n.choice)
	const dark = useStore(appearance.dark)
	const hideIds = useStore(appearance.hideIds)
	return (
		<Dialog open={shown} onOpenChange={(_, d) => open.set(d.open)}>
			<DialogSurface className={styles.surface} aria-label={t("settings.title")}>
				<DialogBody>
					<DialogTitle>{t("settings.title")}</DialogTitle>
					<DialogContent className={styles.body}>
						<Field label={t("shell.language")}>
							<RadioGroup layout="horizontal" value={choice} onChange={(_, d) => i18n.choice.set(d.value as LangChoice)} data-lang-choice="">
								<Radio value="system" label={t("settings.langSystem", { lang: LANG_NAMES[i18n.system] })} />
								<Radio value="de" label={LANG_NAMES.de} />
								<Radio value="en" label={LANG_NAMES.en} />
							</RadioGroup>
						</Field>
						<Switch checked={dark} label={t("settings.dark")} onChange={(_, d) => appearance.dark.set(d.checked)} />
						<Switch checked={hideIds} label={t("shell.hideIds")} onChange={(_, d) => appearance.hideIds.set(d.checked)} />
						<Divider />
						<div className={styles.app}><AppPanel /></div>
					</DialogContent>
					<DialogActions>
						<Button appearance="primary" onClick={() => open.set(false)}>{t("settings.close")}</Button>
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

/** Extension "Settings": the gear and its dialog; command `ui.settings` opens it. */
export const settingsDialogExtension = defineService({
	friendlyName: "settings-dialog",
	consumes: [ShellServiceIdentity],
	factory: (shell) => {
		const parts = [
			shell.addStatusItem({ key: "settings", side: "bar", order: 100, component: Gear }),
			shell.addFullscreen({ key: "settings", component: SettingsDialog }),
		]
		return { dispose: () => parts.forEach((p) => p.dispose()) }
	},
})

/** Opens the settings dialog (e.g. from the command palette). */
export const openSettings = () => open.set(true)
