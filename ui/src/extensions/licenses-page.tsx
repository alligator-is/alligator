/** Page of the help workspace with the licenses of the software of others in the app (PLANUNG LZ2). */
import { useEffect, useMemo, useState } from "react"
import { makeStyles, Subtitle1, Text, tokens } from "@fluentui/react-components"
import { I18nServiceIdentity, LicenseServiceIdentity } from "../core/identities.ts"
import { textBlocks } from "../services/licenses.ts"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"

/** The key of this page in the help workspace. */
export const LICENSES_ID = "licenses"

const BLOCK_LINES = 100
const LINE_PX = 16

const useStyles = makeStyles({
	page: { display: "flex", flexDirection: "column", gap: "16px" },
	intro: { maxWidth: "760px", color: tokens.colorNeutralForeground2 },
	// the browser lays out only the blocks in view, so thousands of lines cost nothing
	block: {
		margin: 0, fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, lineHeight: `${LINE_PX}px`,
		whiteSpace: "pre-wrap", overflowWrap: "anywhere", contentVisibility: "auto",
	},
	error: { color: tokens.colorPaletteRedForeground1 },
})

type State = { status: "loading" } | { status: "missing" } | { status: "error", error: unknown } | { status: "ok", text: string }

export function LicensesPage() {
	const styles = useStyles()
	const t = useText()
	const i18n = useOptionalService(I18nServiceIdentity)
	const licenses = useService(LicenseServiceIdentity)
	const [state, setState] = useState<State>({ status: "loading" })
	useEffect(() => {
		let gone = false
		const show = (s: State) => { if (!gone) setState(s) }
		licenses.thirdParty().then((text) => show(text === undefined ? { status: "missing" } : { status: "ok", text }), (error) => show({ status: "error", error }))
		return () => { gone = true }
	}, [licenses])
	const blocks = useMemo(() => state.status === "ok" ? textBlocks(state.text, BLOCK_LINES) : [], [state])
	return (
		<div className={styles.page} data-help-guide={LICENSES_ID} data-licenses={state.status}>
			<Subtitle1>{t("help.licenses")}</Subtitle1>
			{state.status === "error" ? <Text className={styles.error}>{errorText(state.error, i18n)}</Text> : null}
			{state.status === "missing" ? <Text className={styles.intro}>{t("help.licenses.missing")}</Text> : null}
			{state.status === "ok" ? <Text className={styles.intro}>{t("help.licenses.intro")}</Text> : null}
			{state.status === "ok" ? (
				<div lang="en">
					{blocks.map((b, i) => <pre key={i} className={styles.block} style={{ containIntrinsicSize: `auto ${b.lines * LINE_PX}px` }}>{b.text}</pre>)}
				</div>
			) : null}
		</div>
	)
}
