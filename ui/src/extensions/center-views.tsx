/**
 * What each area shows in the middle (step 5.7, wish of the user: not the status everywhere):
 * Nodes the selected node with tiles and a live chart, below it the selected method with its form
 * (Access has its own middle, access-view.tsx).
 */
import { useEffect, useRef, useState } from "react"
import { Badge, Body1, Button, Caption1, makeStyles, Subtitle1, tokens } from "@fluentui/react-components"
import { ChevronDownRegular, ChevronRightRegular, DismissRegular, InfoRegular, QrCodeRegular, WarningRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import {
	MetricsServiceIdentity, NetworkServiceIdentity, RunServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity,
	type MetricSample, type NodeLoad, type RunNode,
} from "../core/identities.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { createStore } from "../core/store.ts"
import { dhtWeakKey } from "../services/app-key.ts"
import { dhtTile } from "../services/dht.ts"
import { mainlineNotes, mainlineTile } from "../services/mainline.ts"
import { clock } from "../services/overview.ts"
import { samePath } from "../services/node-rows.ts"
import { nodeName, stateIntent } from "../services/run-forms.ts"
import { IdText, useIdMask } from "./node-view.tsx"
import { MethodDetail, useMethodTexts } from "./methods-panel.tsx"
import { StatusTable } from "./status-view.tsx"
import { EditorButtons } from "./editor-button.tsx"
import { LiveChart, nodeSeries, Tile, Tiles, useOpenCalls } from "./overview.tsx"
import { NodeLoadView } from "./candidates.tsx"
import { Details } from "./details.tsx"
import { RevocationsPanel, RootsPanel, TokensPanel } from "./access-panels.tsx"
import { ConfigPanel } from "./config-panel.tsx"
import { PrivacyPanel } from "./settings-panels.tsx"
import { SelectedTicket, TicketDialog, ticketDialog } from "./signing-panels.tsx"

/** What else there is about the selected node, each folded until needed. */
const NODE_SECTIONS = [
	{ key: "ticket", title: "details.ticket", content: SelectedTicket },
	{ key: "roots", title: "details.roots", content: RootsPanel },
	{ key: "tokens", title: "details.tokens", content: TokensPanel },
	{ key: "revocations", title: "details.revocations", content: RevocationsPanel },
	{ key: "config", title: "details.config", content: ConfigPanel },
	{ key: "privacy", title: "details.privacy", content: PrivacyPanel },
]

const useStyles = makeStyles({
	// the area around scrolls; boxes count their padding into their width (no horizontal scrolling)
	page: { padding: "12px 16px", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "10px", minWidth: 0 },
	wide: { maxWidth: "1200px", width: "100%", boxSizing: "border-box", minWidth: 0 },
	head: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	hint: { color: tokens.colorNeutralForeground3 },
	note: { display: "flex", alignItems: "flex-start", gap: "6px", marginTop: "6px" },
	card: {
		padding: "10px 12px", borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground1,
		border: `1px solid ${tokens.colorNeutralStroke2}`, display: "flex", flexDirection: "column", gap: "6px",
	},
	// live chart and load side by side, one below the other when narrow
	pair: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "10px", alignItems: "stretch" },
	fill: { height: "100%", display: "flex", flexDirection: "column", minHeight: 0 },
	title: { padding: "14px 20px 0" },
})

const NO_SAMPLES = createStore<Record<number, MetricSample[]>>({})
const NONE: MetricSample[] = []
const NO_LOADS = createStore<Record<number, NodeLoad>>({})
const NO_RUN = createStore<RunNode[]>([])

/** A node started here that is selected but not connected: stopped, or on its way. */
function WaitingNode({ path }: { path: string }) {
	const styles = useStyles()
	const t = useText()
	const mask = useIdMask()
	const run = useOptionalService(RunServiceIdentity)
	const r = useStore(run?.nodes ?? NO_RUN).find((x) => samePath(x.path, path))
	return (
		<div className={styles.page} data-center="waiting">
			<div className={`${styles.head} ${styles.wide}`}>
				<Subtitle1>{nodeName(path)}</Subtitle1>
				{r ? <Badge appearance="tint" color={stateIntent(r.state)}>{t(`run.state.${r.state}`)}</Badge> : null}
				<span style={{ flexGrow: 1 }} />
				<EditorButtons path={path} />
				<Caption1 className={styles.hint} style={{ wordBreak: "break-all", flexBasis: "100%" }}>{mask(path)}</Caption1>
			</div>
		</div>
	)
}

/** Network: the selected node (tiles, live chart, status on request) and the selected method. */
function NetworkCenter() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const metrics = useOptionalService(MetricsServiceIdentity)
	const nodes = useStore(network.nodes)
	const id = useStore(selection.node)
	const waiting = useStore(selection.waiting)
	const selected = useStore(selection.method)
	const samples = useStore(metrics?.samples ?? NO_SAMPLES)
	const loads = useStore(metrics?.loads ?? NO_LOADS)
	const mask = useIdMask()
	const [table, setTable] = useState(false)
	const node = nodes.find((n) => n.id === id)
	useMethodTexts(selected ? node : undefined)
	const list = (node && samples[node.id]) || NONE
	const calls = useOpenCalls(node?.id ?? -1, list, node !== undefined && node.problem === undefined)
	// a method chosen on the right comes into view at once, right under the node's head
	const methodRef = useRef<HTMLDivElement>(null)
	useEffect(() => { if (selected) methodRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }) }, [selected, id])
	if (!node && waiting) return <WaitingNode path={waiting} />
	if (!node) return <div className={styles.page}><Body1 className={styles.hint}>{t("status.none")}</Body1></div>
	const method = node.methods?.find((m) => m.name === selected)
	const status = node.status as Record<string, unknown>
	const dht = dhtTile(status.dht)
	const mainline = mainlineTile(status.mainline)
	const { series, spanS } = nodeSeries(t, list, calls.values)
	return (
		<div className={styles.page} data-center="network">
			<div className={`${styles.head} ${styles.wide}`}>
				<Subtitle1>{t("center.node")}</Subtitle1>
				<IdText id={node.peer} keep={12} peer />
				<Badge appearance="tint" color={node.problem === undefined ? "success" : "danger"}>{t(node.problem === undefined ? "overview.state.ok" : "overview.state.noAnswer")}</Badge>
				<span style={{ flexGrow: 1 }} />
				<EditorButtons path={node.kind === "local" ? node.to : undefined} />
				<Button size="small" icon={<QrCodeRegular />} onClick={() => ticketDialog.set(true)}>{t("center.qrTicket")}</Button>
				<Caption1 className={styles.hint} style={{ wordBreak: "break-all", flexBasis: "100%" }}>{mask(node.to)}</Caption1>
			</div>
			{method ? (
				<div ref={methodRef} className={`${styles.card} ${styles.wide}`} data-center-method={method.name} style={{ scrollMarginTop: 12 }}>
					<div className={styles.head}>
						<span style={{ flexGrow: 1 }} />
						<Button size="small" appearance="subtle" icon={<DismissRegular />} aria-label={t("center.closeMethod")} title={t("center.closeMethod")}
							onClick={() => selection.method.set(undefined)} />
					</div>
					<MethodDetail key={`${node.id}:${method.name}`} id={node.id} method={method} />
				</div>
			) : null}
			<div className={styles.wide}>
				<Tiles min={130}>
					<Tile label={t("center.tile.connections")} value={String(status.connections ?? "–")} />
					<Tile label={t("center.tile.uptime")} value={typeof status["uptime-s"] === "number" ? clock(status["uptime-s"]) : "–"} />
					<Tile label={t("center.tile.calls")} value={String(calls.now ?? "–")} />
					<Tile label={t("center.tile.methods")} value={node.methods?.length ?? 0} />
					<Tile label={t("center.tile.profile")} value={String(status.profile ?? "–")} hint={t("nodes.kind." + node.kind)} />
					{typeof status.reach === "string" ? (
						<Tile label={t("center.tile.reach")} value={t("reach." + status.reach)}
							hint={Array.isArray(status.addresses) ? t("center.tile.addresses", { n: status.addresses.length }) : undefined} />
					) : null}
					{Array.isArray(status.relays) && status.relays.length > 0 ? (
						<Tile label={t("center.tile.relays")}
							value={t("center.tile.relaysValue", { n: status.relays.filter((r) => (r as { reserved?: unknown }).reserved === true).length, m: status.relays.length })}
							hint={t("center.tile.relaysHint")} />
					) : null}
					{Array.isArray(status.keep) && status.keep.length > 0 ? (
						<Tile label={t("center.tile.keep")}
							value={t("center.tile.keepValue", { n: status.keep.filter((k) => ["direct", "relayed", "punching"].includes(String((k as { state?: unknown }).state))).length, m: status.keep.length })}
							hint={t("center.tile.keepHint")} />
					) : null}
					{dht ? <Tile label={t("center.tile.dht")} value={t(dht.value)} hint={t(dht.hint, dht.params)} level={dht.level} /> : null}
					{mainline ? <Tile label={t("center.tile.mainline")} value={t(mainline.value)} hint={t(mainline.hint, mainline.params)} level={mainline.level} /> : null}
				</Tiles>
				{[...(dhtWeakKey(status.dht) ? [{ key: "center.dht.weakKey", level: "warning" as const }] : []), ...mainlineNotes(status.mainline)].map((n) => (
					<div key={n.key} className={styles.note} data-note={n.key}>
						{n.level === "warning"
							? <WarningRegular style={{ color: tokens.colorPaletteYellowForeground2, flexShrink: 0, marginTop: 2 }} />
							: <InfoRegular style={{ flexShrink: 0, marginTop: 2 }} />}
						<Caption1>{t(n.key)}</Caption1>
					</div>
				))}
			</div>
			<div className={`${styles.pair} ${styles.wide}`}>
				<LiveChart title={t("center.live")} series={series} spanS={spanS} height={110} />
				{loads[node.id]
					? <div className={styles.card}><NodeLoadView value={loads[node.id]} /></div>
					: <div className={styles.card}><Caption1 className={styles.hint}>{t("center.noLoad")}</Caption1></div>}
			</div>
			<div className={styles.wide}>
				<Button appearance="subtle" size="small" icon={table ? <ChevronDownRegular /> : <ChevronRightRegular />} aria-expanded={table} onClick={() => setTable(!table)}>
					{t("center.allStatus")}
				</Button>
				{table ? <StatusTable status={status} /> : null}
			</div>
			<div className={`${styles.card} ${styles.wide}`} data-center-method="" hidden={!!method}>
				<Body1 className={styles.hint}>{t(node.methods === undefined ? "center.methodsLoading" : node.methods.length === 0 ? "center.noMethods" : "center.chooseMethod")}</Body1>
			</div>
			<div className={styles.wide}>
				<Subtitle1 as="h3" style={{ display: "block", marginBottom: 4 }}>{t("details.nodeTitle")}</Subtitle1>
				<Details sections={NODE_SECTIONS} />
			</div>
		</div>
	)
}

/** Extension "Center views": the middle of Nodes. */
export const centerViewsExtension = defineService({
	friendlyName: "center views",
	consumes: [ShellServiceIdentity],
	factory: (shell) => {
		const list = [
			shell.addCentralContent({ key: "network-center", component: NetworkCenter, workspaces: ["network"] }),
			shell.addFullscreen({ key: "ticket", component: TicketDialog }),
		]
		return { dispose: () => list.forEach((d) => d.dispose()) }
	},
})
