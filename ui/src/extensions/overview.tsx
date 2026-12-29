/**
 * Workspace "Overview" (PLANUNG 61, step 5.7), the start page: the numbers, warnings, the connected and
 * started nodes with a live chart, and the network as a graph. A tool workspace: it takes the whole area;
 * a click on a node opens it in its workspace.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react"
import {
	Badge, Body1, Button, Caption1, makeStyles, mergeClasses, shorthands, Subtitle1, Subtitle2, Text, Title3, tokens,
} from "@fluentui/react-components"
import { ArrowRightRegular, BoardRegular, ErrorCircleRegular, GridRegular, PersonAddRegular, PlayRegular, PlugConnectedRegular, QrCodeRegular, ServerRegular, SparkleRegular, TicketDiagonalRegular, WarningRegular } from "@fluentui/react-icons"
import { nodesPane } from "./nodes-panel.tsx"
import { acceptOpen, inviteOpen, joinOpen } from "./invites-view.tsx"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	CommandServiceIdentity, MetricsServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity,
	SigningServiceIdentity, type Candidate, type IShellService, type MetricSample, type NodeEntry, type NodeLoad, type RootInfo, type RunNode, type IssuedEntry,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { logKindText, logReducer, peersReducer, type LogItem, type PeerItem } from "../services/live.ts"
import {
	clock, counts, latestEvents, layoutGraph, leftText, nextExpiring, sparkline, totalSeries, warnings, type GraphPoint, type Warning,
} from "../services/overview.ts"
import { allowsText, TOKEN_SOON_MS } from "../services/renew.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { idLabel, IdText, PeerSymbol, shortId, symbolCells, timeText, useHideIds, useIdMask, useLive, useNickname } from "./node-view.tsx"
import { MASK } from "../services/privacy.ts"
import { newestRuns, samePath } from "../services/node-rows.ts"
import { ticketDialog, useOwnPeers } from "./signing-panels.tsx"
import { GroupBadges, LEVEL_COLOR } from "./candidates.tsx"
import { levelOf, usageOf, usedParts, type Part } from "../services/load.ts"
import { HelpButton } from "./help-view.tsx"

/** Key of the workspace; the app starts in it. */
export const OVERVIEW = "overview"

const useStyles = makeStyles({
	root: {
		position: "absolute", inset: 0, pointerEvents: "auto", overflow: "auto", boxSizing: "border-box", padding: "12px 16px",
		backgroundColor: tokens.colorNeutralBackground1, display: "flex", flexDirection: "column", gap: "10px",
	},
	head: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1 },
	tiles: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "8px" },
	charts: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: "12px" },
	chart: {
		display: "flex", flexDirection: "column", gap: "6px", padding: "10px 12px", borderRadius: tokens.borderRadiusLarge, minWidth: 0,
		backgroundColor: tokens.colorNeutralBackground1, border: `1px solid ${tokens.colorNeutralStroke2}`, boxSizing: "border-box",
	},
	chartPlain: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 },
	nodeCard: {
		display: "flex", flexDirection: "column", gap: "10px", padding: "12px 14px", borderRadius: tokens.borderRadiusLarge, minWidth: 0,
		backgroundColor: tokens.colorNeutralBackground1, border: `1px solid ${tokens.colorNeutralStroke2}`, boxSizing: "border-box", cursor: "pointer",
		boxShadow: tokens.shadow2, ":hover": { boxShadow: tokens.shadow8, ...shorthands.borderColor(tokens.colorBrandStroke2) },
	},
	nums: { display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" },
	num: { display: "flex", flexDirection: "column", minWidth: 0 },
	numValue: { fontSize: tokens.fontSizeBase500, lineHeight: tokens.lineHeightBase500, fontWeight: tokens.fontWeightSemibold },
	line: { display: "flex", alignItems: "baseline", gap: "8px", padding: "3px 8px", minWidth: 0, borderRadius: tokens.borderRadiusMedium },
	clip: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 },
	mono: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
	// all tiles of a row equally high: label at the top, value below, hint at the bottom
	tile: {
		display: "flex", flexDirection: "column", gap: "0px", padding: "8px 12px", borderRadius: tokens.borderRadiusLarge, minWidth: 0,
		boxSizing: "border-box", backgroundColor: tokens.colorNeutralBackground2, border: `1px solid ${tokens.colorNeutralStroke2}`,
	},
	tileLabel: { color: tokens.colorNeutralForeground3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
	tileValue: {
		fontSize: tokens.fontSizeBase600, lineHeight: tokens.lineHeightBase600, fontWeight: tokens.fontWeightSemibold,
		whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
	},
	// words instead of a number ("noch unbekannt", "pq"): smaller, so they fit in one line like the numbers
	tileWord: { fontSize: tokens.fontSizeBase400 },
	tileHint: { color: tokens.colorNeutralForeground3, marginTop: "auto", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
	tileWarn: { ...shorthands.borderColor(tokens.colorPaletteYellowBorder2) },
	tileError: { ...shorthands.borderColor(tokens.colorPaletteRedBorder2) },
	// two columns (graph | chart, nodes | next), one when narrow
	grid: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: "10px", alignItems: "stretch", "@media (max-width: 900px)": { gridTemplateColumns: "minmax(0, 1fr)" } },
	grid3: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "10px", alignItems: "start" },
	card: {
		display: "flex", flexDirection: "column", gap: "6px", padding: "10px 12px", borderRadius: tokens.borderRadiusLarge, minWidth: 0,
		backgroundColor: tokens.colorNeutralBackground2, border: `1px solid ${tokens.colorNeutralStroke2}`,
	},
	wide: { gridColumn: "1 / -1" },
	hint: { color: tokens.colorNeutralForeground3 },
	row: {
		display: "flex", alignItems: "center", gap: "8px", padding: "6px 8px", borderRadius: tokens.borderRadiusMedium, cursor: "pointer", minWidth: 0,
		":hover": { backgroundColor: tokens.colorNeutralBackground2Hover },
	},
	warn: { display: "flex", alignItems: "flex-start", gap: "8px", padding: "4px 0" },
	empty: { display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: "12px", padding: "48px 24px", maxWidth: "640px", alignSelf: "center" },
	emptyActions: { display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "center" },
	actions: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "12px", width: "100%", maxWidth: "860px" },
	action: {
		display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "4px", padding: "16px", textAlign: "left", cursor: "pointer",
		borderRadius: tokens.borderRadiusXLarge, border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
		color: tokens.colorNeutralForeground1, fontFamily: "inherit",
		":hover": { backgroundColor: tokens.colorNeutralBackground1Hover, border: `1px solid ${tokens.colorBrandStroke1}` },
		":focus-visible": { outline: `2px solid ${tokens.colorBrandStroke1}` },
	},
	actionIcon: { color: tokens.colorBrandForeground1, marginBottom: "4px" },
	actionTitle: { fontSize: tokens.fontSizeBase400, fontWeight: tokens.fontWeightSemibold },
	actionText: { fontSize: tokens.fontSizeBase200, color: tokens.colorNeutralForeground3 },
	graph: { width: "100%", height: "auto", maxHeight: "260px", display: "block" },
	nodeRow: { display: "grid", gridTemplateColumns: "10px minmax(0, 1fr) auto 64px 90px 40px", alignItems: "center", gap: "8px", padding: "5px 8px", borderRadius: tokens.borderRadiusMedium, cursor: "pointer", ":hover": { backgroundColor: tokens.colorNeutralBackground2Hover } },
	track: { height: "6px", borderRadius: "3px", backgroundColor: tokens.colorNeutralBackground5, overflow: "hidden" },
	chip: { flexShrink: 0 },
	loadTable: { display: "grid", gap: "6px 10px", alignItems: "center" },
	loadCell: { display: "flex", flexDirection: "column", gap: "2px", alignItems: "stretch", textAlign: "center", minWidth: 0 },
	loadName: { display: "flex", alignItems: "center", gap: "6px", minWidth: 0, cursor: "pointer" },
	legend: { display: "flex", gap: "16px", flexWrap: "wrap", color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
})

const ENGINE = { rust: "Rust", node: "Node.js", go: "Go" } as const
const EMPTY = createStore<never[]>([])
const NO_SAMPLES = createStore<Record<number, MetricSample[]>>({})
const NO_LOADS = createStore<Record<number, NodeLoad>>({})
const LOG = logReducer(20)

/** A series of a live chart; `dashed` for the second one. */
export type ChartSeries = { label: string, values: number[], dashed?: boolean }

/** A live chart over the last minutes: one or two series, scaled together with headroom above. */
export function LiveChart({ title, series, spanS, height = 80, plain }: { title: ReactNode, series: ChartSeries[], spanS: number, height?: number, plain?: boolean }) {
	const styles = useStyles()
	const t = useText()
	const W = 600, H = height
	const top = Math.max(1, ...series.flatMap((s) => s.values)) * 1.3
	const colors = [tokens.colorBrandForeground1, tokens.colorPaletteBerryForeground2]
	const any = series.some((s) => s.values.length > 0)
	return (
		<div className={plain ? styles.chartPlain : styles.chart} data-chart="">
			<div className={styles.head}>
				{title ? <span className={styles.grow} style={{ minWidth: 0 }}>{title}</span> : <span className={styles.grow} />}
				<Caption1 className={styles.hint}>{t("center.chartSpan", { span: clock(spanS) })}</Caption1>
			</div>
			<svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ width: "100%", height: H, display: "block" }} role="img" aria-label={series.map((s) => s.label).join(", ")}>
				{[0.25, 0.5, 0.75].map((f) => <line key={f} x1="0" x2={W} y1={H * f} y2={H * f} stroke={tokens.colorNeutralStroke3} strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
				<line x1="0" x2={W} y1={H - 1} y2={H - 1} stroke={tokens.colorNeutralStroke2} strokeWidth="1" vectorEffect="non-scaling-stroke" />
				{series.map((s, i) => {
					const line = sparkline(s.values, W, H - 2, top)
					if (!line) return null
					return (
						<g key={s.label}>
							{i === 0 ? <polygon points={`0,${H} ${line} ${s.values.length > 1 ? W : 0},${H}`} fill={tokens.colorBrandBackground2} opacity={0.6} /> : null}
							<polyline points={line} fill="none" stroke={colors[i % 2]} strokeWidth="2" strokeDasharray={s.dashed ? "6 4" : undefined} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
						</g>
					)
				})}
				{any ? null : <text x={W / 2} y={H / 2} textAnchor="middle" fontSize="13" fill={tokens.colorNeutralForeground3}>{t("center.chartWaiting")}</text>}
			</svg>
			<div className={styles.legend}>
				{series.map((s, i) => (
					<span key={s.label} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
						<svg width="18" height="6" aria-hidden="true"><line x1="0" x2="18" y1="3" y2="3" stroke={colors[i % 2]} strokeWidth="2" strokeDasharray={s.dashed ? "4 3" : undefined} /></svg>
						{`${s.label}: ${s.values.at(-1) ?? "–"}`}
					</span>
				))}
			</div>
		</div>
	)
}

/**
 * Open calls of a node: the sum of `open-calls` over its connections (`admin.peers` live, SPEC 13), and their
 * history, one value per sample of the metrics (so both lines of a chart share the time axis).
 */
export function useOpenCalls(id: number, list: MetricSample[], on = true): { now: number | undefined, values: number[] } {
	const live = useLive<PeerItem>(on ? id : undefined, "admin.peers", [true], peersReducer)
	const now = live?.items ? live.items.reduce((sum, p) => sum + (Number(p["open-calls"]) || 0), 0) : undefined
	const [values, setValues] = useState<number[]>([])
	const last = list.at(-1)?.t
	useEffect(() => {
		if (now === undefined || last === undefined) return
		setValues((v) => [...v, now].slice(-list.length))
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [last])
	return { now, values }
}

/** Connections (from the samples) and open calls (from {@link useOpenCalls}) of a node. */
export function nodeSeries(t: (key: string) => string, list: MetricSample[], calls?: number[]): { series: ChartSeries[], spanS: number } {
	const series: ChartSeries[] = [{ label: t("center.chartConnections"), values: list.map((s) => s.connections) }]
	if (calls && calls.length > 0) series.push({ label: t("center.chartCalls"), values: calls, dashed: true })
	return { series, spanS: list.length > 1 ? (list.at(-1)!.t - list[0]!.t) / 1000 : 0 }
}

/** Opens a connected node in the workspace "Network". */
function useOpen() {
	const shell = useService(ShellServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const run = useOptionalService(RunServiceIdentity)
	return {
		node(id: number) {
			selection.node.set(id)
			shell.selectWorkspace("network")
		},
		run(id: number) {
			run?.selected.set(id)
			const r = run?.nodes.get().find((x) => x.id === id)
			if (r) selection.showLocal(r.path)
			shell.selectWorkspace("network")
		},
		/** The area "Nodes" with one of the forms below its list open. */
		pane(p: "start" | "new" | "connect") {
			nodesPane.set(p)
			shell.selectWorkspace("network")
		},
		workspace: (key: string) => shell.selectWorkspace(key),
	}
}

/** Uptime in seconds as "3 d", "5 h", "12 min" or "40 s". */
export function uptimeText(s: number): string {
	if (s >= 86400) return `${Math.floor(s / 86400)} d`
	if (s >= 3600) return `${Math.floor(s / 3600)} h`
	if (s >= 60) return `${Math.floor(s / 60)} min`
	return `${Math.floor(s)} s`
}

/** Reads the connections of a local node (`admin.peers` live) for the graph; renders nothing. */
function PeersOf({ id, onPeers }: { id: number, onPeers: (id: number, peers: string[]) => void }) {
	const live = useLive<PeerItem>(id, "admin.peers", [true], peersReducer)
	const key = (live?.items ?? []).map((p) => p["peer-id"]).join(" ")
	useEffect(() => onPeers(id, key ? [...new Set(key.split(" "))] : []), [id, key, onPeers])
	return null
}

function PointLabel({ point }: { point: GraphPoint }) {
	const t = useText()
	const name = useNickname(point.id)
	const hidden = useHideIds()
	const text = point.kind === "app" ? t("overview.thisApp") : name ?? (hidden ? MASK : shortId(point.id, 4))
	return (
		<text x={point.x} y={point.y + (point.kind === "peer" ? 20 : 30)} textAnchor="middle" fontSize={point.kind === "peer" ? 10 : 12}
			fill={tokens.colorNeutralForeground2} style={{ fontFamily: point.kind === "app" || name ? undefined : tokens.fontFamilyMonospace }}>{text}</text>
	)
}

/** The network as a graph: this app, the connected nodes, and the connections of the local nodes (live). */
function NetGraph({ nodes }: { nodes: NodeEntry[] }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const own = useOwnPeers()
	const [peersOf, setPeersOf] = useState<Record<number, string[]>>({})
	const onPeers = useMemo(() => (id: number, peers: string[]) => setPeersOf((p) => (p[id]?.join(" ") === peers.join(" ") ? p : { ...p, [id]: peers })), [])
	const width = 720, height = 420
	const appIds = own ? [own.pq, own.classic] : []
	const graph = layoutGraph({ appIds, nodes, peersOf, width, height })
	const at = new Map(graph.points.map((p) => [p.id, p]))
	const lineColor = { local: tokens.colorBrandStroke1, network: tokens.colorBrandForeground1, peer: tokens.colorNeutralStroke1 }
	return (
		<>
			{nodes.filter((n) => n.kind === "local").map((n) => <PeersOf key={n.id} id={n.id} onPeers={onPeers} />)}
			<svg className={styles.graph} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={t("overview.graph")}>
				{graph.lines.map((l) => {
					const a = at.get(l.from), b = at.get(l.to)
					if (!a || !b) return null
					return <line key={`${l.from} ${l.to}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeWidth={l.kind === "peer" ? 1 : 2}
						stroke={l.problem ? tokens.colorPaletteRedBorder2 : lineColor[l.kind]} strokeDasharray={l.kind === "local" ? "5 4" : undefined} />
				})}
				{graph.points.map((p) => {
					const r = p.kind === "app" ? 20 : p.kind === "node" ? 16 : 8
					const { hue } = symbolCells(p.id)
					const fill = p.kind === "app" ? tokens.colorBrandBackground : `hsl(${hue} 45% ${p.kind === "node" ? 80 : 88}%)`
					const onClick = p.node !== undefined ? () => open.node(p.node!) : undefined
					return (
						<g key={p.id} data-graph={p.kind} style={{ cursor: onClick ? "pointer" : undefined }} onClick={onClick}>
							<title>{p.kind === "app" ? t("overview.thisApp") : p.id}</title>
							<circle cx={p.x} cy={p.y} r={r} fill={fill} stroke={tokens.colorNeutralStroke1} strokeWidth="1" />
							{p.kind !== "app" ? <g transform={`translate(${p.x - r * 0.55} ${p.y - r * 0.55}) scale(${(r * 1.1) / 5})`}>
								{symbolCells(p.id).cells.map(([x, y]) => <rect key={`${x}.${y}`} x={x} y={y} width="1" height="1" fill={`hsl(${hue} 60% 38%)`} />)}
							</g> : <text x={p.x} y={p.y + 5} textAnchor="middle" fontSize="14" fill={tokens.colorNeutralForegroundOnBrand}>A</text>}
							<PointLabel point={p} />
						</g>
					)
				})}
			</svg>
			<div className={styles.legend}>
				<span>{t("overview.legend.local")}</span>
				<span>{t("overview.legend.network")}</span>
				<span>{t("overview.legend.peer")}</span>
			</div>
		</>
	)
}

/** Tiles side by side (numbers at a glance), as on the overview. */
export function Tiles({ children, min }: { children: React.ReactNode, min?: number }) {
	return <div className={useStyles().tiles} style={min ? { gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))` } : undefined}>{children}</div>
}

/** A tile value that is a word rather than a number, a time or a count like "3/4". */
export const isWord = (value: string | number) => typeof value === "string" && /\p{L}{3,}/u.test(value)

/** A number with its label, as on the overview. */
export function Tile({ label, value, hint, level }: { label: string, value: string | number, hint?: string, level?: "warning" | "error" }) {
	const styles = useStyles()
	return (
		<div className={mergeClasses(styles.tile, level === "warning" && styles.tileWarn, level === "error" && styles.tileError)} data-tile={label}>
			<Caption1 className={styles.tileLabel} title={label}>{label}</Caption1>
			<span className={mergeClasses(styles.tileValue, isWord(value) && styles.tileWord)} title={String(value)}>{value}</span>
			{/* the hint line always, so all tiles are equally high */}
			<Caption1 className={styles.tileHint} title={hint}>{hint || "\u00a0"}</Caption1>
		</div>
	)
}

function WarningRow({ warning }: { warning: Warning }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const about = warning.about
	const mask = useIdMask()
	const hidden = useHideIds()
	// a ticket (alg1…) is long: shortened, hidden like an ID when IDs are hidden
	const target = (to: string) => /^alg1/i.test(to) ? (hidden ? "alg1…" : `${to.slice(0, 14)}…${to.slice(-6)}`) : mask(to)
	const { to, holder } = warning.params
	const nickname = useNickname(typeof holder === "string" ? holder : "")
	const params = {
		...warning.params, ...(typeof to === "string" ? { to: target(to) } : {}),
		...(typeof holder === "string" ? { holder: nickname ?? idLabel(holder, hidden) } : {}),
	}
	const onClick = about?.node !== undefined ? () => open.node(about.node!) : about?.run !== undefined ? () => open.run(about.run!)
		: about?.access ? () => open.workspace("access") : undefined
	return (
		<div className={styles.warn}>
			{warning.level === "error"
				? <ErrorCircleRegular style={{ color: tokens.colorPaletteRedForeground1, flexShrink: 0, marginTop: 2 }} />
				: <WarningRegular style={{ color: tokens.colorPaletteYellowForeground2, flexShrink: 0, marginTop: 2 }} />}
			<Body1 className={styles.grow} style={{ wordBreak: "break-word" }}>{t(warning.key, params)}</Body1>
			{onClick ? <Button size="small" appearance="subtle" icon={<ArrowRightRegular />} onClick={onClick}>{t("overview.open")}</Button> : null}
		</div>
	)
}

/** Runs the wizard "First network", if it is there. */
function useFirstNetwork(): (() => void) | undefined {
	const commands = useOptionalService(CommandServiceIdentity)
	const list = useStore(commands?.commands ?? EMPTY)
	if (!commands || !list.some((c) => c.id === "ui.firstNetwork")) return undefined
	return () => void commands.execute("ui.firstNetwork").catch(() => {})
}

/** The three big things to do: add a node, connect a device, invite a device. */
function Actions() {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const items = [
		{ key: "add", icon: <ServerRegular fontSize={28} />, title: t("overview.action.add"), text: t("overview.action.addText"), go: () => open.pane("new") },
		{ key: "invite", icon: <PersonAddRegular fontSize={28} />, title: t("overview.action.invite"), text: t("overview.action.inviteText"), go: () => inviteOpen.set({}) },
		{ key: "accept", icon: <TicketDiagonalRegular fontSize={28} />, title: t("accept.title"), text: t("overview.action.acceptText"), go: () => acceptOpen.set({}) },
		{ key: "connect", icon: <PlugConnectedRegular fontSize={28} />, title: t("overview.action.connect"), text: t("overview.action.connectText"), go: () => open.pane("connect") },
		{ key: "ticket", icon: <QrCodeRegular fontSize={28} />, title: t("overview.action.ticket"), text: t("overview.action.ticketText"), go: () => ticketDialog.set(true) },
	]
	return (
		<div className={styles.actions}>
			{items.map((a) => (
				<button key={a.key} type="button" className={styles.action} data-action={a.key} onClick={a.go}>
					<span className={styles.actionIcon}>{a.icon}</span>
					<span className={styles.actionTitle}>{a.title}</span>
					<span className={styles.actionText}>{a.text}</span>
				</button>
			))}
		</div>
	)
}

/** Nothing yet: what the app is for, and the ways to start. */
function Empty() {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const wizard = useFirstNetwork()
	return (
		<div className={styles.empty} data-empty="overview">
			<SparkleRegular fontSize={40} style={{ color: tokens.colorBrandForeground1 }} />
			<Title3>{t("overview.empty.title")}</Title3>
			<Body1>{t("overview.empty.text")}</Body1>
			<div className={styles.emptyActions}>
				{wizard ? <Button appearance="primary" size="large" icon={<SparkleRegular />} onClick={wizard}>{t("wizard.open")}</Button> : null}
				<Button size="large" icon={<TicketDiagonalRegular />} onClick={() => joinOpen.set({})} data-action="join">{t("wizard.join")}</Button>
			</div>
			<Actions />
		</div>
	)
}

/** Reads `admin.log` of a node (the last hour, live) and passes the entries up; renders nothing. */
function LogOf({ id, onItems }: { id: number, onItems: (id: number, items: LogItem[]) => void }) {
	const [since] = useState(() => Date.now() - 3600_000)
	const live = useLive<LogItem>(id, "admin.log", [since, true], LOG)
	const items = live?.items
	useEffect(() => onItems(id, items ?? []), [id, items, onItems])
	return null
}

/** The latest events in the audit logs of all answering nodes. */
function EventsCard({ nodes }: { nodes: NodeEntry[] }) {
	const styles = useStyles()
	const t = useText()
	const mask = useIdMask()
	const open = useOpen()
	const [byNode, setByNode] = useState<Record<number, LogItem[]>>({})
	const onItems = useMemo(() => (id: number, items: LogItem[]) => setByNode((b) => (b[id] === items ? b : { ...b, [id]: items })), [])
	const shown = nodes.filter((n) => n.problem === undefined)
	const ids = new Set(shown.map((n) => n.id))
	const events = latestEvents(Object.fromEntries(Object.entries(byNode).filter(([id]) => ids.has(Number(id)))), 20)
	const peerOf = (id: number) => nodes.find((n) => n.id === id)?.peer
	return (
		<section className={mergeClasses(styles.card, events.length > 0 && styles.wide)} aria-label={t("overview.events")} data-overview-events="">
			{shown.map((n) => <LogOf key={n.id} id={n.id} onItems={onItems} />)}
			<div className={styles.head}>
				<Subtitle2 className={styles.grow}>{t("overview.events")}</Subtitle2>
				{events.length > 0 ? <Button size="small" appearance="subtle" icon={<ArrowRightRegular />} onClick={() => open.workspace("log")}>{t("overview.allLog")}</Button> : null}
			</div>
			{events.length === 0 ? <Caption1 className={styles.hint}>{t("overview.eventsNone")}</Caption1> : null}
			{events.map((e, i) => {
				const peer = peerOf(e.node)
				return (
					<div key={i} className={mergeClasses(styles.row, styles.line)} role="button" tabIndex={0} onClick={() => open.node(e.node)} onKeyDown={(k) => { if (k.key === "Enter") open.node(e.node) }}>
						{peer ? <PeerSymbol id={peer} size={14} /> : null}
						<Caption1 className={styles.hint} style={{ flexShrink: 0 }}>{timeText(e.time)}</Caption1>
						<Badge size="small" appearance="tint" color={e.kind === "forbidden" ? "danger" : "informative"} style={{ flexShrink: 0 }}>{logKindText(e.kind, t)}</Badge>
						<Text className={mergeClasses(styles.clip, styles.mono)}>{mask(e.detail)}</Text>
					</div>
				)
			})}
		</section>
	)
}

/** The tokens of this app that expire next. */
function TokensCard({ issued, now }: { issued: IssuedEntry[], now: number }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const next = nextExpiring(issued, now, 5)
	return (
		<section className={styles.card} aria-label={t("overview.tokens")} data-overview-tokens="">
			<Subtitle2>{t("overview.tokens")}</Subtitle2>
			{next.length === 0 ? <Caption1 className={styles.hint}>{t("overview.tokensNone")}</Caption1> : null}
			{next.map((e, i) => {
				const left = e.expiresMs - now
				return (
					<div key={i} className={styles.row} role="button" tabIndex={0} onClick={() => open.workspace("access")} onKeyDown={(k) => { if (k.key === "Enter") open.workspace("access") }}>
						<span className={styles.grow} style={{ minWidth: 0, overflow: "hidden" }}><IdText id={e.holder} keep={6} peer /></span>
						<Caption1 className={styles.hint}>{allowsText(e, t("overview.tokenAll"), (name) => t("access.group", { name }))}</Caption1>
						<Badge size="small" appearance="tint" color={left <= TOKEN_SOON_MS ? "warning" : "subtle"}>{t("overview.expiresIn", { t: leftText(left) })}</Badge>
					</div>
				)
			})}
		</section>
	)
}

/** An unlocked root with its countdown to locking (counted down every second between refreshes). */
function RootRow({ root }: { root: RootInfo }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const [stamp, setStamp] = useState(() => Date.now())
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => setStamp(Date.now()), [root.locksInS])
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [])
	const left = root.locksInS === undefined ? undefined : Math.max(0, root.locksInS - (now - stamp) / 1000)
	const name = root.path.split(/[\\/]/).pop() ?? root.path
	return (
		<div className={styles.row} role="button" tabIndex={0} onClick={() => open.workspace("access")} onKeyDown={(k) => { if (k.key === "Enter") open.workspace("access") }}>
			<Text className={mergeClasses(styles.grow, styles.clip)}>{name}</Text>
			<span style={{ minWidth: 0, overflow: "hidden" }}><IdText id={root.rootId} keep={6} /></span>
			<Badge size="small" appearance="tint" color="subtle">{root.profile}</Badge>
			{left !== undefined ? <Badge size="small" appearance="tint" color={left < 120 ? "warning" : "success"}>{t("overview.locksIn", { t: clock(left) })}</Badge> : null}
		</div>
	)
}

function RootsCard({ roots }: { roots: RootInfo[] }) {
	const styles = useStyles()
	const t = useText()
	return (
		<section className={styles.card} aria-label={t("overview.roots")} data-overview-roots="">
			<Subtitle2>{t("overview.roots")}</Subtitle2>
			{roots.length === 0 ? <Caption1 className={styles.hint}>{t("overview.rootsNone")}</Caption1> : null}
			{roots.map((r) => <RootRow key={r.path} root={r} />)}
		</section>
	)
}

/** A connected node or a started one as one line: state, name, kind, engine, how busy it is (worst part). */
function NodeRow({ node, started, load }: { node?: NodeEntry, started?: RunNode, load?: NodeLoad }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const forbidden = node?.problem !== undefined && String((node?.problem as { params?: { code?: unknown } } | undefined)?.params?.code) === "403"
	const state = node ? (node.problem === undefined ? "ok" : forbidden ? "forbidden" : "noAnswer") : started?.state === "failed" ? "noAnswer" : "off"
	const dot = { ok: tokens.colorPaletteGreenForeground1, forbidden: tokens.colorPaletteYellowForeground2, noAnswer: tokens.colorPaletteRedForeground1, off: tokens.colorNeutralForeground4 }[state]
	const usage = load ? usageOf(load.load, load.hw) : undefined
	const used = usage?.worst !== undefined ? usage.used[usage.worst]! : undefined
	const go = () => node ? open.node(node.id) : started ? open.run(started.id) : undefined
	return (
		<div className={styles.nodeRow} role="button" tabIndex={0} data-node-row={node?.id ?? started?.path} onClick={go} onKeyDown={(e) => { if (e.key === "Enter") go() }}>
			<span role="img" aria-label={t(state === "off" ? "run.state." + (started?.state ?? "stopped") : "overview.state." + state)}
				style={{ width: 10, height: 10, borderRadius: "50%", background: dot }} />
			<span style={{ minWidth: 0, display: "flex", alignItems: "center", gap: 6 }}>
				{node ? <><PeerSymbol id={node.peer} size={14} /><NodeName peer={node.peer} /><NodeZones status={node.status} /></> : <Text truncate wrap={false}>{started?.path.split(/[\\/]/).slice(-2, -1)[0] ?? started?.path}</Text>}
			</span>
			<Badge size="small" appearance="tint" color={node ? (node.kind === "local" ? "informative" : "brand") : "subtle"}>
				{node ? t("nodes.kind." + node.kind) : t("run.state." + (started?.state ?? "stopped"))}
			</Badge>
			<Caption1 className={styles.hint}>{started ? ENGINE[started.engine] : ""}</Caption1>
			<div className={styles.track} role="meter" aria-label={t("load.title")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used === undefined ? undefined : Math.round(used * 100)}>
				{used !== undefined ? <div style={{ width: `${Math.max(3, used * 100)}%`, height: "100%", backgroundColor: LEVEL_COLOR[levelOf(used)] }} /> : null}
			</div>
			<Caption1 className={styles.hint} title={usage?.worst ? t("load.part." + usage.worst) : undefined}>{used === undefined ? "–" : `${Math.round(used * 100)} %`}</Caption1>
		</div>
	)
}

/** Zones of the node's own tokens (admin.status.groups, 4e.6): a hint, callers check with their roots. */
function NodeZones({ status }: { status: unknown }) {
	const t = useText()
	const groups = (status as { groups?: unknown } | undefined)?.groups
	if (!Array.isArray(groups) || groups.length === 0) return null
	return <span title={t("overview.zonesHint")} data-node-zones=""><GroupBadges groups={groups as string[]} /></span>
}

/** A node's nickname, else its shortened (or hidden) ID, as plain text for lists. */
function NodeName({ peer }: { peer: string }) {
	const styles = useStyles()
	const name = useNickname(peer)
	const hidden = useHideIds()
	return <Text truncate wrap={false} className={name ? undefined : styles.mono} title={hidden ? undefined : peer}>{name ?? (hidden ? MASK : shortId(peer, 6))}</Text>
}

/** The connected nodes and the started ones not connected, one line each. */
function NodesList({ nodes, started, loads }: { nodes: NodeEntry[], started: RunNode[], loads: Record<number, NodeLoad> }) {
	const styles = useStyles()
	const t = useText()
	const of = (n: NodeEntry) => started.find((r) => (r.peer && r.peer === n.peer) || (n.kind === "local" && r.path === n.to))
	const loose = started.filter((r) => !nodes.some((n) => of(n) === r))
	return (
		<section className={styles.card} aria-label={t("overview.nodes")} data-overview-nodes="">
			<div className={styles.head}><Subtitle2 className={styles.grow}>{t("overview.nodes")}</Subtitle2><Caption1 className={styles.hint}>{t("overview.nodesHint")}</Caption1></div>
			{nodes.length + loose.length === 0 ? <Caption1 className={styles.hint}>{t("overview.nodesNone")}</Caption1> : null}
			{nodes.map((n) => <NodeRow key={n.id} node={n} started={of(n)} load={loads[n.id]} />)}
			{loose.map((r) => <NodeRow key={"run" + r.id} started={r} />)}
		</section>
	)
}

/** What to do next: the warnings first, then the usual tasks as one-click ways. */
function NextCard({ list }: { list: Warning[] }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const tasks = [
		{ key: "try", icon: <PlayRegular />, text: t("overview.action.try"), go: () => open.workspace("network") },
		{ key: "invite", icon: <PersonAddRegular />, text: t("overview.action.invite"), go: () => inviteOpen.set({}) },
		{ key: "accept", icon: <TicketDiagonalRegular />, text: t("accept.title"), go: () => acceptOpen.set({}) },
		{ key: "add", icon: <ServerRegular />, text: t("overview.action.add"), go: () => open.pane("new") },
	]
	return (
		<section className={styles.card} aria-label={t("overview.next")} data-overview-next="">
			<Subtitle2>{t("overview.next")}</Subtitle2>
			{list.map((w, i) => <WarningRow key={i} warning={w} />)}
			{tasks.map((a) => (
				<Button key={a.key} appearance="subtle" icon={a.icon} onClick={a.go} data-action={a.key} style={{ justifyContent: "flex-start" }}>{a.text}</Button>
			))}
		</section>
	)
}

/** Parts of the load in the order of the table; a column only when some node reports it. */
const LOAD_COLUMNS: Part[] = ["cpu", "gpu", "vram", "ram", "net", "open"]

/** One cell: a small bar in the color of its level and the used share. */
function LoadCell({ used, title }: { used: number | undefined, title: string }) {
	const styles = useStyles()
	if (used === undefined) return <Caption1 className={styles.hint} style={{ textAlign: "center" }}>–</Caption1>
	return (
		<div className={styles.loadCell} title={title} role="meter" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used * 100)}>
			<div className={styles.track}><div style={{ width: `${Math.max(3, used * 100)}%`, height: "100%", backgroundColor: LEVEL_COLOR[levelOf(used)] }} /></div>
			<Caption1 className={styles.hint}>{Math.round(used * 100)} %</Caption1>
		</div>
	)
}

/**
 * Who serves a method best right now (the same ranking a distributed call uses, SPEC 12.5): for the own
 * methods that several connected nodes offer, refreshed every few seconds.
 */
function BestFor({ nodes }: { nodes: NodeEntry[] }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const offered = new Map<string, { kind: number, n: number }>()
	for (const n of nodes) for (const m of n.methods ?? []) {
		if (m.name.startsWith("$") || m.name.startsWith("admin.") || m.name.startsWith("node.")) continue
		const o = offered.get(m.name)
		offered.set(m.name, { kind: m.kind, n: (o?.n ?? 0) + 1 })
	}
	const shared = [...offered].filter(([, o]) => o.n > 1).slice(0, 6)
	const key = shared.map(([m]) => m).join(" ")
	const [best, setBest] = useState<Record<string, Candidate | null>>({})
	useEffect(() => {
		if (!key) return
		let gone = false
		const load = () => void Promise.all(shared.map(([m, o]) => network.candidates(m, o.kind).then((c) => [m, c.ranked[0] ?? null] as const, () => [m, null] as const)))
			.then((list) => { if (!gone) setBest(Object.fromEntries(list)) })
		load()
		const timer = setInterval(load, 5000)
		return () => { gone = true; clearInterval(timer) }
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, network])
	return (
		<div className={styles.chartPlain} data-overview-best="">
			<Text weight="semibold">{t("overview.bestFor")}</Text>
			{shared.length === 0 ? <Caption1 className={styles.hint}>{t("overview.bestForNone")}</Caption1> : null}
			{shared.map(([m, o]) => {
				const c = best[m]
				const used = c?.load ? usageOf(c.load, c.hw) : undefined
				return (
					<div key={m} className={styles.line} data-best={m}>
						<Text className={styles.mono} style={{ flexShrink: 0 }}>{m}</Text>
						<ArrowRightRegular style={{ flexShrink: 0, color: tokens.colorNeutralForeground3 }} />
						{c ? <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}><PeerSymbol id={c.peer} size={14} /><NodeName peer={c.peer} /></span> : <Caption1 className={styles.hint}>…</Caption1>}
						<span className={styles.grow} />
						{used?.level ? <Badge size="small" appearance="tint" color={used.level === "free" ? "success" : used.level === "medium" ? "warning" : "danger"}>{t("load.level." + used.level)}</Badge> : null}
						<Caption1 className={styles.hint} style={{ flexShrink: 0 }}>{t("overview.bestOf", { n: o.n })}</Caption1>
					</div>
				)
			})}
		</div>
	)
}

/**
 * Nodes on this computer that do not report their load (`"load": false` in `node.json`, the default, SPEC
 * 13.2): one click sets `"load": true` and restarts the node if this app started it (`load` is not
 * changeable while running); a node started elsewhere takes it at its next start.
 */
function LoadSwitch({ nodes }: { nodes: NodeEntry[] }) {
	const styles = useStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const started = useStore(run.nodes)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const [busy, setBusy] = useState<number>()
	const off = nodes.filter((n) => n.kind === "local" && n.problem === undefined && n.methods !== undefined && !n.methods.some((m) => m.name === "node.load.get"))
	if (off.length === 0) return null
	const switchOn = async (n: NodeEntry) => {
		setBusy(n.id)
		try {
			const config = JSON.parse(await run.readConfig(n.to)) as Record<string, unknown>
			await run.writeConfig(n.to, JSON.stringify({ ...config, load: true }, null, "\t") + "\n")
			const r = started.find((x) => x.state === "running" && samePath(x.path, n.to))
			if (r) {
				await run.stop(r.id)
				await run.start({ path: r.path, engine: r.engine, ...(r.program ? { program: r.program } : {}) })
				notifications?.notify({ intent: "success", title: t("overview.loadOnRestarted") })
			} else notifications?.notify({ intent: "info", title: t("overview.loadOnLater") })
		} catch { /* reported by the services */ } finally { setBusy(undefined) }
	}
	return (
		<div className={styles.chartPlain} data-load-switch="">
			<Caption1 className={styles.hint}>{t("overview.loadOff")}</Caption1>
			{off.map((n) => (
				<div key={n.id} className={styles.line}>
					<PeerSymbol id={n.peer} size={14} /><NodeName peer={n.peer} />
					<span className={styles.grow} />
					<Button size="small" disabled={busy !== undefined} onClick={() => void switchOn(n)}>{busy === n.id ? t("overview.loadOnBusy") : t("overview.loadOn")}</Button>
				</div>
			))}
		</div>
	)
}

/** Load balancing at a glance: what is busy on each node (colored), and who serves a method best now. */
function LoadCard({ nodes, loads }: { nodes: NodeEntry[], loads: Record<number, NodeLoad> }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const rows = nodes.map((n) => ({ n, used: loads[n.id] ? usedParts(loads[n.id]!.load, loads[n.id]!.hw) : undefined }))
	const columns = LOAD_COLUMNS.filter((p) => rows.some((r) => r.used?.[p] !== undefined))
	return (
		<section className={mergeClasses(styles.card, styles.wide)} aria-label={t("overview.load")} data-overview-load="">
			<div className={styles.head}><Subtitle2 className={styles.grow}>{t("overview.load")}</Subtitle2><Caption1 className={styles.hint}>{t("overview.loadHint")}</Caption1><HelpButton guide="load" /></div>
			<div className={styles.grid}>
				<div className={styles.chartPlain}>
					{columns.length === 0 && !nodes.some((n) => n.kind === "local") ? <Caption1 className={styles.hint}>{t("overview.loadNone")}</Caption1> : null}
					{columns.length === 0 ? null : (
						<div className={styles.loadTable} style={{ gridTemplateColumns: `minmax(0, 1.3fr) repeat(${columns.length}, minmax(0, 1fr))` }}>
							<span />
							{columns.map((p) => <Caption1 key={p} className={styles.hint} style={{ textAlign: "center" }}>{t("load.part." + p)}</Caption1>)}
							{rows.map(({ n, used }) => (
								<div key={n.id} style={{ display: "contents" }} data-load-row={n.id}>
									<span className={styles.loadName} role="button" tabIndex={0} onClick={() => open.node(n.id)} onKeyDown={(e) => { if (e.key === "Enter") open.node(n.id) }}>
										<PeerSymbol id={n.peer} size={14} /><NodeName peer={n.peer} />
									</span>
									{columns.map((p) => <LoadCell key={p} used={used?.[p]} title={t("load.part." + p)} />)}
								</div>
							))}
						</div>
					)}
				</div>
				<BestFor nodes={nodes} />
			</div>
			<LoadSwitch nodes={nodes} />
		</section>
	)
}

/** The overview: state, numbers, graph and chart, nodes, what to do next, events, permissions, keys. */
export function OverviewView() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const run = useOptionalService(RunServiceIdentity)
	const signing = useOptionalService(SigningServiceIdentity)
	const metrics = useOptionalService(MetricsServiceIdentity)
	const open = useOpen()
	const wizard = useFirstNetwork()
	const nodes = useStore(network.nodes)
	const runs = useStore(run?.nodes ?? EMPTY)
	const started = useMemo(() => newestRuns(runs), [runs])
	const roots = useStore(signing?.roots ?? EMPTY)
	const issued = useStore(signing?.issued ?? EMPTY)
	const samples = useStore(metrics?.samples ?? NO_SAMPLES)
	const loads = useStore(metrics?.loads ?? NO_LOADS)
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		// fresh numbers right away, then the metrics service's rhythm
		void metrics?.sample()
		const timer = setInterval(() => setNow(Date.now()), 5000)
		return () => clearInterval(timer)
	}, [metrics])
	const state = { nodes, run: started, roots, issued, now }
	const c = counts(state)
	const list = warnings(state)
	if (c.connected === 0 && c.started === 0 && c.roots === 0 && issued.length === 0) {
		return <div className={styles.root} data-overview="empty"><Empty /></div>
	}
	const errors = list.filter((w) => w.level === "error").length
	const answering = nodes.filter((n) => n.problem === undefined).length
	const ids = nodes.map((n) => n.id)
	const total = totalSeries(samples, ids)
	const longest = ids.map((id) => samples[id] ?? []).reduce((a, l) => l.length > a.length ? l : a, [] as MetricSample[])
	const spanS = longest.length > 1 ? (longest.at(-1)!.t - longest[0]!.t) / 1000 : 0
	return (
		<div className={styles.root} data-overview="full">
			<div className={styles.head}>
				<Subtitle1>{t("workspace.overview")}</Subtitle1>
				<Badge className={styles.chip} appearance="tint" color={answering === nodes.length ? "success" : "warning"}>{t("overview.reachable", { n: answering, all: nodes.length })}</Badge>
				{list.length > 0
					? <Badge className={styles.chip} appearance="tint" color={errors ? "danger" : "warning"}>{t("overview.chipWarnings", { n: list.length })}</Badge>
					: <Badge className={styles.chip} appearance="tint" color="success">{t("overview.tile.allGood")}</Badge>}
				<span className={styles.grow} />
				{wizard ? <Button size="small" appearance="subtle" icon={<SparkleRegular />} onClick={wizard}>{t("wizard.open")}</Button> : null}
				<Button size="small" icon={<QrCodeRegular />} onClick={() => ticketDialog.set(true)}>{t("center.qrTicket")}</Button>
				<Button size="small" icon={<PersonAddRegular />} onClick={() => inviteOpen.set({})}>{t("overview.action.invite")}</Button>
			</div>
			<div className={styles.tiles}>
				<Tile label={t("overview.tile.connected")} value={c.connected} hint={t("overview.tile.connectedHint", { local: c.local, network: c.network })} />
				<Tile label={t("overview.tile.running")} value={`${c.running}/${c.started}`} hint={t("overview.tile.runningHint")} />
				<Tile label={t("overview.tile.links")} value={total.at(-1) ?? "–"} hint={t("overview.tile.linksHint")} />
				<Tile label={t("overview.tile.tokens")} value={c.tokensActive} hint={t("overview.tile.tokensHint", { n: c.tokensRevoked })} />
				<Tile label={t("overview.tile.roots")} value={c.roots} hint={t("overview.tile.rootsHint")} />
			</div>
			<div className={styles.grid}>
				<section className={styles.card} aria-label={t("overview.graph")}>
					<Subtitle2>{t("overview.graph")}</Subtitle2>
					<NetGraph nodes={nodes} />
				</section>
				<section className={styles.card} aria-label={t("overview.chart")}>
					<LiveChart title={<Subtitle2>{t("overview.chart")}</Subtitle2>} series={[{ label: t("overview.tile.links"), values: total }]} spanS={spanS} height={150} plain />
				</section>
				<NodesList nodes={nodes} started={started} loads={loads} />
				<NextCard list={list} />
			</div>
			{nodes.length > 0 ? <LoadCard nodes={nodes} loads={loads} /> : null}
			<div className={styles.grid3}>
				{nodes.length > 0 ? <EventsCard nodes={nodes} /> : null}
				<TokensCard issued={issued} now={now} />
				<RootsCard roots={roots} />
			</div>
		</div>
	)
}

/** Extension "Overview": the workspace, first in the bar; the app starts in it. */
export const overviewExtension = defineService({
	friendlyName: "overview",
	consumes: [ShellServiceIdentity],
	factory: (shell: IShellService): IDisposable => {
		const workspace = shell.addWorkspace({
			key: OVERVIEW, title: "workspace.overview", icon: BoardRegular, order: -10, kind: "tool", description: "workspace.overview.desc",
			activate: () => shell.addOverlay({ key: OVERVIEW, component: OverviewView, order: 100 }),
		})
		shell.selectWorkspace(OVERVIEW)
		return workspace
	},
})
