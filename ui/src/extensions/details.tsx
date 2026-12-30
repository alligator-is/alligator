/**
 * Fold-out sections with a title (each panel brings its own plain sentence), for what used to be the expert view (wish of
 * the user: no separate expert view; everything where it makes sense, understandable). Which sections
 * are open is kept in the settings.
 */
import { Button, makeStyles, tokens } from "@fluentui/react-components"
import { ChevronDownRegular, ChevronRightRegular } from "@fluentui/react-icons"
import { SettingsServiceIdentity } from "../core/identities.ts"
import { useOptionalService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { useEffect, useRef, useState } from "react"
import { createStore } from "../core/store.ts"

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
/** The section somebody asked for; the view that has it opens it and brings it into sight. */
const wanted = createStore<string | undefined>(undefined)
export const openDetail = (key: string) => wanted.set(key)

/** The sections, each folded until clicked. */
export function Details({ sections }: { sections: DetailSection[] }) {
	const styles = useStyles()
	const t = useText()
	const settings = useOptionalService(SettingsServiceIdentity)
	const [open, setOpen] = useState<string[]>(() => settings?.get<string[]>(OPEN_KEY, []) ?? [])
	const save = (next: string[]) => {
		setOpen(next)
		settings?.set(OPEN_KEY, next)
	}
	const toggle = (key: string) => save(open.includes(key) ? open.filter((k) => k !== key) : [...open, key])
	const ask = useStore(wanted)
	const root = useRef<HTMLDivElement>(null)
	useEffect(() => {
		if (ask === undefined || !sections.some((s) => s.key === ask)) return
		wanted.set(undefined)
		if (!open.includes(ask)) save([...open, ask])
		setTimeout(() => root.current?.querySelector(`[data-details="${ask}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" }), 50)
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ask])
	return (
		<div ref={root} className={styles.root}>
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
