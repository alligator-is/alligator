/**
 * Fold-out sections with a title (each panel brings its own plain sentence), for what used to be the expert view (wish of
 * the user: no separate expert view; everything where it makes sense, understandable). Which sections
 * are open is kept in the settings.
 */
import { Button, makeStyles, tokens } from "@fluentui/react-components"
import { ChevronDownRegular, ChevronRightRegular } from "@fluentui/react-icons"
import { SettingsServiceIdentity } from "../core/identities.ts"
import { useOptionalService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { useState } from "react"

const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "2px" },
	head: { alignSelf: "flex-start" },
	body: {
		margin: "2px 0 10px 28px", padding: "8px 10px", borderLeft: `2px solid ${tokens.colorNeutralStroke2}`,
		display: "flex", flexDirection: "column", gap: "6px",
	},
})

export type DetailSection = { key: string, title: string, content: () => React.ReactNode }

const OPEN_KEY = "details.open"

/** The sections, each folded until clicked. */
export function Details({ sections }: { sections: DetailSection[] }) {
	const styles = useStyles()
	const t = useText()
	const settings = useOptionalService(SettingsServiceIdentity)
	const [open, setOpen] = useState<string[]>(() => settings?.get<string[]>(OPEN_KEY, []) ?? [])
	const toggle = (key: string) => {
		const next = open.includes(key) ? open.filter((k) => k !== key) : [...open, key]
		setOpen(next)
		settings?.set(OPEN_KEY, next)
	}
	return (
		<div className={styles.root}>
			{sections.map((s) => {
				const shown = open.includes(s.key)
				const Content = s.content
				return (
					<div key={s.key} data-details={s.key}>
						<Button className={styles.head} appearance="subtle" icon={shown ? <ChevronDownRegular /> : <ChevronRightRegular />}
							aria-expanded={shown} onClick={() => toggle(s.key)}>{t(s.title)}</Button>
						{shown ? <div className={styles.body}><Content /></div> : null}
					</div>
				)
			})}
		</div>
	)
}
