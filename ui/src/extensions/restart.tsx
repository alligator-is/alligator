/** A saved change waits for the next start of the node: its bar, and starting again a node this app started. */
import { Button, makeStyles, Text, tokens } from "@fluentui/react-components"
import { ArrowClockwiseRegular } from "@fluentui/react-icons"
import { RunServiceIdentity, type NodeEntry, type RunNode } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { samePath } from "../services/node-rows.ts"
import { useOptionalService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"

const NO_RUN = createStore<RunNode[]>([])

export const useBarStyles = makeStyles({
	// stays in view while the settings scroll
	bar: {
		position: "sticky", bottom: "8px", zIndex: 1, display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", padding: "8px 12px",
		borderRadius: tokens.borderRadiusLarge, border: `1px solid ${tokens.colorBrandStroke1}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow8,
	},
	// text and buttons of the bar: side by side, below each other when it is narrow
	text: { flex: "1 1 180px", minWidth: 0 },
	buttons: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
})

/** Whether this app started the node (then it can start it again), and doing so. */
export function useRestart(node: NodeEntry | undefined): { mine: boolean, restart: () => Promise<void> } {
	const run = useOptionalService(RunServiceIdentity)
	const mine = useStore(run?.nodes ?? NO_RUN).find((r) => r.state === "running" && node && (node.kind === "local" ? samePath(r.path, node.to) : r.peer === node.peer))
	return {
		mine: mine !== undefined,
		async restart() {
			if (!run || !mine) return
			await run.stop(mine.id)
			await run.start({ path: mine.path, engine: mine.engine, ...(mine.program ? { program: mine.program } : {}) })
		},
	}
}

/** "Saved, works after the next start", with the button when this app can do it. */
export function WaitsBar({ mine, busy, onRestart }: { mine: boolean, busy: boolean, onRestart: () => void }) {
	const styles = useBarStyles()
	const t = useText()
	return (
		<div className={styles.bar} data-config-bar="waits">
			<Text size={200} className={styles.text}>{t("config.waits")}</Text>
			{mine ? <Button size="small" appearance="primary" icon={<ArrowClockwiseRegular />} disabled={busy} onClick={onRestart}>{t("config.restart")}</Button> : null}
		</div>
	)
}
