/**
 * Items of the status bar (PLANUNG 61, step 5.7): connected and running nodes, when the next root locks
 * itself, the warnings of the overview, and the history of the notifications (toasts go away, it stays).
 */
import { useEffect, useRef, useState } from "react"
import {
	Badge, Body1, Button, Caption1, CounterBadge, makeStyles, Popover, PopoverSurface, PopoverTrigger, tokens, Tooltip,
} from "@fluentui/react-components"
import {
	AlertRegular, ErrorCircleRegular, InfoRegular, KeyRegular, LockClosedRegular, PlugConnectedRegular, WarningRegular, CheckmarkCircleRegular,
} from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	NetworkServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, ShellServiceIdentity, SigningServiceIdentity,
	type IShellService, type NotificationEntry,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { clock, warnings } from "../services/overview.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { MessageText } from "./node-view.tsx"

const useStyles = makeStyles({
	item: {
		display: "inline-flex", alignItems: "center", gap: "4px", height: "22px", padding: "0 6px", border: "none", background: "none",
		color: "inherit", font: "inherit", cursor: "pointer", borderRadius: tokens.borderRadiusSmall, whiteSpace: "nowrap",
		":hover": { backgroundColor: tokens.colorNeutralBackground3Hover },
	},
	warn: { color: tokens.colorPaletteYellowForeground2 },
	error: { color: tokens.colorPaletteRedForeground1 },
	history: { display: "flex", flexDirection: "column", gap: "6px", width: "380px", maxHeight: "420px", overflow: "auto" },
	entry: { display: "flex", gap: "8px", alignItems: "flex-start", padding: "4px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}` },
	entryText: { display: "flex", flexDirection: "column", minWidth: 0, flexGrow: 1, wordBreak: "break-word" },
	hint: { color: tokens.colorNeutralForeground3 },
	head: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" },
})

const EMPTY = createStore<never[]>([])
const ZERO = createStore(0)

/** Connected and running nodes; a click opens the overview. */
function NodesItem() {
	const styles = useStyles()
	const t = useText()
	const shell = useService(ShellServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const run = useOptionalService(RunServiceIdentity)
	const nodes = useStore(network.nodes)
	const started = useStore(run?.nodes ?? EMPTY)
	const running = started.filter((n) => n.state === "running").length
	return (
		<button type="button" className={styles.item} data-status="nodes" onClick={() => shell.selectWorkspace("overview")}>
			<PlugConnectedRegular />{t("statusbar.nodes", { n: nodes.length, r: running })}
		</button>
	)
}

/** When the next unlocked root locks itself (counts down every second); nothing while no root is unlocked. */
function RootItem() {
	const styles = useStyles()
	const t = useText()
	const shell = useService(ShellServiceIdentity)
	const signing = useOptionalService(SigningServiceIdentity)
	const roots = useStore(signing?.roots ?? EMPTY)
	// `locksInS` is as of the last refresh: count from there
	const at = useRef(Date.now())
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => { at.current = Date.now() }, [roots])
	useEffect(() => {
		if (roots.length === 0) return
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [roots.length])
	if (roots.length === 0) return null
	const left = Math.min(...roots.map((r) => r.locksInS ?? Infinity)) - (now - at.current) / 1000
	const soon = Number.isFinite(left) && left < 120
	return (
		<Tooltip content={t("statusbar.rootHint", { n: roots.length })} relationship="description">
			<button type="button" className={`${styles.item} ${soon ? styles.warn : ""}`} data-status="root" onClick={() => shell.selectWorkspace("access")}>
				{soon ? <LockClosedRegular /> : <KeyRegular />}
				{Number.isFinite(left) ? t("statusbar.rootLocks", { t: clock(left) }) : t("statusbar.rootOpen", { n: roots.length })}
			</button>
		</Tooltip>
	)
}

/** The number of warnings of the overview; a click opens it. */
function WarningsItem() {
	const styles = useStyles()
	const t = useText()
	const shell = useService(ShellServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const run = useOptionalService(RunServiceIdentity)
	const signing = useOptionalService(SigningServiceIdentity)
	const nodes = useStore(network.nodes)
	const started = useStore(run?.nodes ?? EMPTY)
	const roots = useStore(signing?.roots ?? EMPTY)
	const issued = useStore(signing?.issued ?? EMPTY)
	const list = warnings({ nodes, run: started, roots, issued, now: Date.now() })
	if (list.length === 0) return null
	const error = list.some((w) => w.level === "error")
	return (
		<button type="button" className={`${styles.item} ${error ? styles.error : styles.warn}`} data-status="warnings" onClick={() => shell.selectWorkspace("overview")}>
			{error ? <ErrorCircleRegular /> : <WarningRegular />}{t("statusbar.warnings", { n: list.length })}
		</button>
	)
}

const INTENT_ICON = {
	error: <ErrorCircleRegular style={{ color: tokens.colorPaletteRedForeground1, flexShrink: 0 }} />,
	warning: <WarningRegular style={{ color: tokens.colorPaletteYellowForeground2, flexShrink: 0 }} />,
	success: <CheckmarkCircleRegular style={{ color: tokens.colorPaletteGreenForeground1, flexShrink: 0 }} />,
	info: <InfoRegular style={{ flexShrink: 0 }} />,
}

/** The bell: notifications so far, with the number of unread ones. */
function HistoryItem() {
	const styles = useStyles()
	const t = useText()
	const notifications = useOptionalService(NotificationServiceIdentity)
	const history = useStore<NotificationEntry[]>(notifications?.history ?? EMPTY)
	const unread = useStore(notifications?.unread ?? ZERO)
	if (!notifications) return null
	return (
		<Popover positioning="above-end" onOpenChange={(_, d) => { if (d.open) notifications.markRead() }}>
			<PopoverTrigger disableButtonEnhancement>
				<button type="button" className={styles.item} data-status="history" aria-label={t("statusbar.history")}>
					<AlertRegular />{unread > 0 ? <CounterBadge size="small" count={unread} overflowCount={99} /> : null}
				</button>
			</PopoverTrigger>
			<PopoverSurface>
				<div className={styles.history} data-history="list">
					<div className={styles.head}>
						<Body1 style={{ fontWeight: tokens.fontWeightSemibold }}>{t("statusbar.history")}</Body1>
						{history.length ? <Button size="small" appearance="subtle" onClick={() => notifications.clearHistory()}>{t("statusbar.clear")}</Button> : null}
					</div>
					{history.length === 0 ? <Caption1 className={styles.hint}>{t("statusbar.historyNone")}</Caption1> : null}
					{history.map((n, i) => (
						<div key={`${n.time} ${i}`} className={styles.entry}>
							{INTENT_ICON[n.intent]}
							<div className={styles.entryText}>
								<Body1><MessageText text={n.title} /></Body1>
								{n.body ? <Caption1><MessageText text={n.body} /></Caption1> : null}
								<Caption1 className={styles.hint}>{new Date(n.time).toLocaleTimeString()}</Caption1>
							</div>
						</div>
					))}
				</div>
			</PopoverSurface>
		</Popover>
	)
}

/** Shortcut to the command palette. */
function PaletteItem() {
	const styles = useStyles()
	const t = useText()
	return (
		<button type="button" className={styles.item} data-status="palette" onClick={() => window.dispatchEvent(new CustomEvent("alligator:palette"))}>
			<Badge size="small" appearance="outline">Ctrl+K</Badge>{t("statusbar.palette")}
		</button>
	)
}

/** Extension "Status bar": its items. */
export const statusBarExtension = defineService({
	friendlyName: "status-bar",
	consumes: [ShellServiceIdentity],
	factory: (shell: IShellService): IDisposable => {
		const list = [
			shell.addStatusItem({ key: "nodes", side: "start", order: 0, component: NodesItem }),
			shell.addStatusItem({ key: "root", side: "start", order: 10, component: RootItem }),
			shell.addStatusItem({ key: "warnings", side: "start", order: 20, component: WarningsItem }),
			shell.addStatusItem({ key: "palette", side: "end", order: 0, component: PaletteItem }),
			shell.addStatusItem({ key: "history", side: "end", order: 10, component: HistoryItem }),
		]
		return { dispose: () => list.forEach((d) => d.dispose()) }
	},
})
