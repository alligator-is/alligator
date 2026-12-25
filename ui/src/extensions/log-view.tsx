/**
 * Workspace "Log": what the app reports itself (its messages, connects and disconnects) and the audit
 * logs of all answering nodes in one list, newest first, live; with filters by source, level and text,
 * and copy. Nothing is written to disk (SPEC 13.2); IDs are masked when hidden.
 */
import { useEffect, useMemo, useState, type ReactElement } from "react"
import {
	Badge, Button, Caption1, Dropdown, Input, makeStyles, mergeClasses, Option, Subtitle1, Switch, Text, ToggleButton, tokens,
} from "@fluentui/react-components"
import { CopyRegular, DeleteRegular, DocumentBulletListRegular, ErrorCircleRegular, InfoRegular, WarningRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import { NetworkServiceIdentity, NotificationServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity, type IShellService, type NodeEntry } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { levelCounts, logText, mergeLog, NO_FILTER, type LogFilter, type LogLevel, type LogRow, type LogSource } from "../services/app-log.ts"
import { logKindText, logReducer, type LogItem } from "../services/live.ts"
import { MASK } from "../services/privacy.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { PeerSymbol, shortId, timeText, useHideIds, useIdMask, useLive, useNickname } from "./node-view.tsx"

export const LOG_VIEW = "log"
/** Per node at most this many entries stay in the view. */
const REDUCE = logReducer(1000)
const NO_HISTORY = createStore<never[]>([])

const useStyles = makeStyles({
	root: {
		position: "absolute", inset: 0, pointerEvents: "auto", overflow: "hidden", boxSizing: "border-box", padding: "12px 16px",
		backgroundColor: tokens.colorNeutralBackground1, display: "flex", flexDirection: "column", gap: "10px",
	},
	head: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1 },
	hint: { color: tokens.colorNeutralForeground3 },
	list: {
		flexGrow: 1, minHeight: 0, overflow: "auto", border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusMedium,
		backgroundColor: tokens.colorNeutralBackground1,
	},
	row: {
		display: "grid", gridTemplateColumns: "20px 150px minmax(90px, 160px) 96px minmax(0, 1fr)", gap: "8px", alignItems: "center",
		padding: "4px 10px", borderBottom: `1px solid ${tokens.colorNeutralStroke3}`, fontSize: tokens.fontSizeBase200,
	},
	error: { backgroundColor: tokens.colorPaletteRedBackground1 },
	warning: { backgroundColor: tokens.colorPaletteYellowBackground1 },
	source: { display: "flex", alignItems: "center", gap: "6px", minWidth: 0, overflow: "hidden" },
	text: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: tokens.fontFamilyMonospace },
	textOpen: { whiteSpace: "pre-wrap", wordBreak: "break-word" },
	empty: { padding: "24px", textAlign: "center", color: tokens.colorNeutralForeground3 },
})

const ICON: Record<LogLevel, ReactElement> = {
	error: <ErrorCircleRegular style={{ color: tokens.colorPaletteRedForeground1 }} />,
	warning: <WarningRegular style={{ color: tokens.colorPaletteDarkOrangeForeground1 }} />,
	info: <InfoRegular style={{ color: tokens.colorNeutralForeground3 }} />,
}

/** Fetches the audit log of one node live and hands its items up. */
function NodeLog({ id, since, on, onItems }: { id: number, since: number, on: boolean, onItems: (id: number, items: LogItem[]) => void }) {
	const live = useLive<LogItem>(id, "admin.log", [since, true], REDUCE, on)
	const items = live?.items
	useEffect(() => onItems(id, items ?? []), [id, items, onItems])
	return null
}

/** The name of a source: "App", or the node's nickname or short ID. */
function useSourceName(nodes: NodeEntry[]): (s: LogSource) => string {
	const t = useText()
	const hidden = useHideIds()
	return (s) => {
		if (s === "app") return t("logView.app")
		const n = nodes.find((x) => x.id === s)
		if (!n) return t("logView.gone")
		return hidden ? MASK : shortId(n.peer, 6)
	}
}

function SourceCell({ row, nodes }: { row: LogRow, nodes: NodeEntry[] }) {
	const styles = useStyles()
	const t = useText()
	const node = row.source === "app" ? undefined : nodes.find((n) => n.id === row.source)
	const name = useNickname(node?.peer)
	const hidden = useHideIds()
	if (row.source === "app") return <span className={styles.source}><Badge size="small" appearance="tint" color="brand">{t("logView.app")}</Badge></span>
	if (!node) return <Caption1 className={styles.hint}>{t("logView.gone")}</Caption1>
	return (
		<span className={styles.source}>
			<PeerSymbol id={node.peer} size={14} />
			<Text truncate wrap={false}>{name ?? (hidden ? MASK : shortId(node.peer, 6))}</Text>
		</span>
	)
}

/** The whole log view. */
function LogView() {
	const styles = useStyles()
	const t = useText()
	const mask = useIdMask()
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const history = useStore(notifications?.history ?? NO_HISTORY)
	const nodes = useStore(network.nodes)
	const answering = nodes.filter((n) => n.problem === undefined)
	const [since] = useState(() => Date.now() - 3600_000)
	const [on, setOn] = useState(true)
	const [filter, setFilter] = useState<LogFilter>(NO_FILTER)
	const [open, setOpen] = useState<string>()
	const [byNode, setByNode] = useState<Record<number, LogItem[]>>({})
	const onItems = useMemo(() => (id: number, items: LogItem[]) => setByNode((b) => (b[id] === items ? b : { ...b, [id]: items })), [])
	const ids = new Set(answering.map((n) => n.id))
	const shownNodes = Object.fromEntries(Object.entries(byNode).filter(([id]) => ids.has(Number(id))))
	const rows = mergeLog(history, shownNodes, filter)
	const all = mergeLog(history, shownNodes, { ...filter, level: "info" })
	const counts = levelCounts(all)
	const sourceName = useSourceName(nodes)
	const sourceLabel = filter.source === "all" ? t("logView.allSources") : sourceName(filter.source)
	const copy = () => void navigator.clipboard?.writeText(logText(rows, sourceName, mask))
	const level = (l: LogLevel, label: string, icon: ReactElement) => (
		<ToggleButton size="small" data-level={l} checked={filter.level === l} icon={icon} onClick={() => setFilter({ ...filter, level: filter.level === l ? "info" : l })}>
			{label}
		</ToggleButton>
	)
	return (
		<div className={styles.root} data-log-view="">
			{answering.map((n) => <NodeLog key={n.id} id={n.id} since={since} on={on} onItems={onItems} />)}
			<div className={styles.head}>
				<Subtitle1 className={styles.grow}>{t("workspace.log")}</Subtitle1>
				<Caption1 className={styles.hint}>{t("logView.hint")}</Caption1>
			</div>
			<div className={styles.head}>
				<Dropdown size="small" aria-label={t("logView.source")} value={sourceLabel} selectedOptions={[String(filter.source)]}
					onOptionSelect={(_, d) => setFilter({ ...filter, source: d.optionValue === "all" || d.optionValue === "app" ? d.optionValue : Number(d.optionValue) })}>
					<Option value="all">{t("logView.allSources")}</Option>
					<Option value="app">{t("logView.app")}</Option>
					{answering.map((n) => <Option key={n.id} value={String(n.id)} text={sourceName(n.id)}>{sourceName(n.id)}</Option>)}
				</Dropdown>
				{level("error", t("logView.errors", { n: counts.error }), <ErrorCircleRegular />)}
				{level("warning", t("logView.warnings", { n: counts.error + counts.warning }), <WarningRegular />)}
				<Input size="small" className={styles.grow} placeholder={t("log.filter")} value={filter.text} onChange={(_, d) => setFilter({ ...filter, text: d.value })} />
				<Switch checked={on} label={t("log.live")} onChange={(_, d) => setOn(d.checked)} />
				<Button size="small" icon={<CopyRegular />} disabled={rows.length === 0} onClick={copy}>{t("logView.copy")}</Button>
				<Button size="small" icon={<DeleteRegular />} onClick={() => { setFilter({ ...filter, since: Date.now() }); notifications?.markRead() }}>{t("log.clear")}</Button>
			</div>
			<div className={styles.list} role="log" aria-label={t("workspace.log")}>
				{rows.length === 0 ? <div className={styles.empty}>{t(all.length === 0 ? "logView.none" : "logView.noneFiltered")}</div> : null}
				{rows.map((r, i) => {
					const key = `${r.time} ${r.source} ${i}`
					const isOpen = open === key
					return (
						<div key={key} className={mergeClasses(styles.row, r.level === "error" && styles.error, r.level === "warning" && styles.warning)}
							data-log-row={r.source === "app" ? "app" : "node"} role="button" tabIndex={0}
							onClick={() => { setOpen(isOpen ? undefined : key); if (r.source !== "app") selection.node.set(r.source) }}
							onKeyDown={(e) => { if (e.key === "Enter") setOpen(isOpen ? undefined : key) }}>
							{ICON[r.level]}
							<Caption1 className={styles.hint}>{timeText(r.time)}</Caption1>
							<SourceCell row={r} nodes={nodes} />
							<Caption1>{r.source === "app" ? t("logView.intent." + r.kind) : logKindText(r.kind, t)}</Caption1>
							<span className={mergeClasses(styles.text, isOpen && styles.textOpen)} title={isOpen ? undefined : mask(r.text)}>
								{mask(r.text)}{isOpen && (r.peer || r.ip) ? `\n${[r.peer ? mask(r.peer) : "", r.ip ?? ""].filter(Boolean).join(" · ")}` : ""}
							</span>
						</div>
					)
				})}
			</div>
		</div>
	)
}

/** Extension "Log": the workspace, after Access. */
export const logViewExtension = defineService({
	friendlyName: "log view",
	consumes: [ShellServiceIdentity],
	factory: (shell: IShellService): IDisposable => shell.addWorkspace({
		key: LOG_VIEW, title: "workspace.log", icon: DocumentBulletListRegular, order: 30, kind: "tool", description: "workspace.log.desc",
		activate: () => shell.addOverlay({ key: LOG_VIEW, component: LogView, order: 100 }),
	}),
})
