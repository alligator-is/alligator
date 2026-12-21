/**
 * Workspace "Overview" (PLANUNG 61, step 5.7), the start page: the numbers, warnings, the connected and
 * started nodes with a live chart, and the network as a graph. A tool workspace: it takes the whole area;
 * a click on a node opens it in its workspace.
 */
import { useEffect, useMemo, useState } from "react"
import {
	Badge, Body1, Button, Caption1, makeStyles, mergeClasses, shorthands, Subtitle1, Subtitle2, Text, Title3, tokens, Tooltip,
} from "@fluentui/react-components"
import {
	ArrowRightRegular, ErrorCircleRegular, GridRegular, PlayRegular, PlugConnectedRegular, SparkleRegular, WarningRegular,
} from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	CommandServiceIdentity, MetricsServiceIdentity, NetworkServiceIdentity, RunServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity,
	SigningServiceIdentity, type IShellService, type NodeEntry,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { peersReducer, type PeerItem } from "../services/live.ts"
import { counts, layoutGraph, sparkline, warnings, type GraphPoint, type Warning } from "../services/overview.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { IdText, PeerSymbol, shortId, symbolCells, useLive, useNickname } from "./node-view.tsx"
import { useOwnPeers } from "./signing-panels.tsx"

/** Key of the workspace; the app starts in it. */
export const OVERVIEW = "overview"

const useStyles = makeStyles({
	root: {
		position: "absolute", inset: 0, pointerEvents: "auto", overflow: "auto", boxSizing: "border-box", padding: "20px 24px",
		backgroundColor: tokens.colorNeutralBackground1, display: "flex", flexDirection: "column", gap: "16px",
	},
	head: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1 },
	tiles: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: "12px" },
	tile: {
		display: "flex", flexDirection: "column", gap: "2px", padding: "12px 14px", borderRadius: tokens.borderRadiusLarge,
		backgroundColor: tokens.colorNeutralBackground2, border: `1px solid ${tokens.colorNeutralStroke2}`,
	},
	tileValue: { fontSize: tokens.fontSizeHero700, lineHeight: tokens.lineHeightHero700, fontWeight: tokens.fontWeightSemibold },
	tileWarn: { ...shorthands.borderColor(tokens.colorPaletteYellowBorder2) },
	tileError: { ...shorthands.borderColor(tokens.colorPaletteRedBorder2) },
	grid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(380px, 1fr))", gap: "16px", alignItems: "start" },
	card: {
		display: "flex", flexDirection: "column", gap: "8px", padding: "14px 16px", borderRadius: tokens.borderRadiusLarge, minWidth: 0,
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
	graph: { width: "100%", height: "auto", maxHeight: "460px", display: "block" },
	legend: { display: "flex", gap: "16px", flexWrap: "wrap", color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
})

const ENGINE = { rust: "Rust", node: "Node.js", go: "Go" } as const
const EMPTY = createStore<never[]>([])
const NO_SAMPLES = createStore<Record<number, { t: number, connections: number }[]>>({})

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
			shell.selectWorkspace("run")
		},
		workspace: (key: string) => shell.selectWorkspace(key),
	}
}

/** A small live chart of a node's connections. */
function Sparkline({ values, label }: { values: number[], label: string }) {
	const points = sparkline(values, 120, 28)
	return (
		<Tooltip content={label} relationship="description">
			<svg width="120" height="28" viewBox="0 0 120 28" role="img" aria-label={label} style={{ flexShrink: 0 }}>
				<line x1="0" y1="27" x2="120" y2="27" stroke={tokens.colorNeutralStroke2} strokeWidth="1" />
				{points ? <polyline points={points} fill="none" stroke={tokens.colorBrandForeground1} strokeWidth="1.5" strokeLinejoin="round" /> : null}
			</svg>
		</Tooltip>
	)
}

function NodeRow({ node, values }: { node: NodeEntry, values: number[] }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const up = Number(node.status["uptime-s"])
	return (
		<div className={styles.row} role="button" tabIndex={0} onClick={() => open.node(node.id)} onKeyDown={(e) => { if (e.key === "Enter") open.node(node.id) }}>
			<span className={styles.grow} style={{ minWidth: 0, overflow: "hidden" }}><IdText id={node.peer} keep={6} peer /></span>
			<Badge size="small" appearance="tint" color={node.kind === "local" ? "informative" : "brand"}>{t("nodes.kind." + node.kind)}</Badge>
			{node.problem !== undefined
				? String((node.problem as { params?: { code?: unknown } }).params?.code) === "403"
					? <Badge size="small" appearance="tint" color="warning">{t("overview.forbidden")}</Badge>
					: <Badge size="small" appearance="tint" color="danger">{t("overview.noAnswer")}</Badge>
				: <Caption1 className={styles.hint}>{t("overview.connections", { n: values.at(-1) ?? Number(node.status.connections ?? 0) })}</Caption1>}
			{Number.isFinite(up) ? <Caption1 className={styles.hint}>{t("overview.uptime", { t: uptimeText(up) })}</Caption1> : null}
			<Sparkline values={values} label={t("overview.chart")} />
			<ArrowRightRegular />
		</div>
	)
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
	const text = point.kind === "app" ? t("overview.thisApp") : name ?? shortId(point.id, 4)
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

function Tile({ label, value, hint, level }: { label: string, value: string | number, hint?: string, level?: "warning" | "error" }) {
	const styles = useStyles()
	return (
		<div className={mergeClasses(styles.tile, level === "warning" && styles.tileWarn, level === "error" && styles.tileError)} data-tile={label}>
			<Caption1 className={styles.hint}>{label}</Caption1>
			<span className={styles.tileValue}>{value}</span>
			{hint ? <Caption1 className={styles.hint}>{hint}</Caption1> : null}
		</div>
	)
}

function WarningRow({ warning }: { warning: Warning }) {
	const styles = useStyles()
	const t = useText()
	const open = useOpen()
	const about = warning.about
	const onClick = about?.node !== undefined ? () => open.node(about.node!) : about?.run !== undefined ? () => open.run(about.run!) : undefined
	return (
		<div className={styles.warn}>
			{warning.level === "error"
				? <ErrorCircleRegular style={{ color: tokens.colorPaletteRedForeground1, flexShrink: 0, marginTop: 2 }} />
				: <WarningRegular style={{ color: tokens.colorPaletteYellowForeground2, flexShrink: 0, marginTop: 2 }} />}
			<Body1 className={styles.grow} style={{ wordBreak: "break-word" }}>{t(warning.key, warning.params)}</Body1>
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
				{wizard ? <Button appearance="primary" icon={<SparkleRegular />} onClick={wizard}>{t("wizard.open")}</Button> : null}
				<Button icon={<PlayRegular />} onClick={() => open.workspace("run")}>{t("overview.empty.run")}</Button>
				<Button icon={<PlugConnectedRegular />} onClick={() => open.workspace("network")}>{t("overview.empty.connect")}</Button>
			</div>
		</div>
	)
}

/** The overview: numbers, warnings, nodes, graph. */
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
	const started = useStore(run?.nodes ?? EMPTY)
	const roots = useStore(signing?.roots ?? EMPTY)
	const issued = useStore(signing?.issued ?? EMPTY)
	const samples = useStore(metrics?.samples ?? NO_SAMPLES)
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
	return (
		<div className={styles.root} data-overview="full">
			<div className={styles.head}>
				<Subtitle1 className={styles.grow}>{t("workspace.overview")}</Subtitle1>
				{wizard ? <Button size="small" icon={<SparkleRegular />} onClick={wizard}>{t("wizard.open")}</Button> : null}
				<Button size="small" icon={<PlugConnectedRegular />} onClick={() => open.workspace("network")}>{t("overview.empty.connect")}</Button>
			</div>
			<div className={styles.tiles}>
				<Tile label={t("overview.tile.connected")} value={c.connected} hint={t("overview.tile.connectedHint", { local: c.local, network: c.network })} />
				<Tile label={t("overview.tile.running")} value={`${c.running}/${c.started}`} hint={t("overview.tile.runningHint")} />
				<Tile label={t("overview.tile.roots")} value={c.roots} hint={t("overview.tile.rootsHint")} />
				<Tile label={t("overview.tile.tokens")} value={c.tokensActive} hint={t("overview.tile.tokensHint", { n: c.tokensRevoked })} />
				<Tile label={t("overview.tile.warnings")} value={list.length} level={errors ? "error" : list.length ? "warning" : undefined}
					hint={list.length ? t("overview.tile.warningsHint", { n: errors }) : t("overview.tile.allGood")} />
			</div>
			<div className={styles.grid}>
				{list.length > 0 ? (
					<section className={mergeClasses(styles.card, styles.wide)} aria-label={t("overview.warnings")}>
						<Subtitle2>{t("overview.warnings")}</Subtitle2>
						{list.map((w, i) => <WarningRow key={i} warning={w} />)}
					</section>
				) : null}
				<section className={styles.card} aria-label={t("overview.nodes")}>
					<Subtitle2>{t("overview.nodes")}</Subtitle2>
					{nodes.length === 0 ? <Caption1 className={styles.hint}>{t("overview.nodesNone")}</Caption1> : null}
					{nodes.map((n) => <NodeRow key={n.id} node={n} values={(samples[n.id] ?? []).map((s) => s.connections)} />)}
				</section>
				<section className={styles.card} aria-label={t("overview.started")}>
					<Subtitle2>{t("overview.started")}</Subtitle2>
					{started.length === 0 ? <Caption1 className={styles.hint}>{t("overview.startedNone")}</Caption1> : null}
					{started.map((n) => (
						<div key={n.id} className={styles.row} role="button" tabIndex={0} onClick={() => open.run(n.id)} onKeyDown={(e) => { if (e.key === "Enter") open.run(n.id) }}>
							{n.peer ? <PeerSymbol id={n.peer} /> : <GridRegular />}
							<Text className={styles.grow} truncate wrap={false} style={{ minWidth: 0 }}>{n.path}</Text>
							<Badge size="small" appearance="tint" color={n.state === "running" ? "success" : n.state === "failed" ? "danger" : "subtle"}>{t("run.state." + n.state)}</Badge>
							<Caption1 className={styles.hint}>{ENGINE[n.engine]}</Caption1>
							<ArrowRightRegular />
						</div>
					))}
				</section>
				<section className={mergeClasses(styles.card, styles.wide)} aria-label={t("overview.graph")}>
					<Subtitle2>{t("overview.graph")}</Subtitle2>
					<Caption1 className={styles.hint}>{t("overview.graphHint")}</Caption1>
					<NetGraph nodes={nodes} />
				</section>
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
			key: OVERVIEW, title: "workspace.overview", order: -10, kind: "tool", description: "workspace.overview.desc",
			activate: () => shell.addOverlay({ key: OVERVIEW, component: OverviewView, order: 100 }),
		})
		shell.selectWorkspace(OVERVIEW)
		return workspace
	},
})
