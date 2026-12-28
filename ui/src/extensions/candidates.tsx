/**
 * Load in the app (PLANUNG 64, step 4e.5): bars for how busy a node is (K5) and, at a method,
 * the candidates of a distributed call over all connected nodes (K1–K4). Values are only shown,
 * never kept (SPEC 13.2); IDs follow "hide IDs".
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import {
	Badge, Button, Caption1, Field, Input, makeStyles, Select, Text, ToggleButton, tokens,
} from "@fluentui/react-components"
import { ArrowSyncRegular, ChevronDownRegular, ChevronRightRegular, FlowRegular } from "@fluentui/react-icons"
import {
	I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, SigningServiceIdentity,
	type BalancedResult, type CandidateList, type MethodInfo, type NodeLoad,
} from "../core/identities.ts"
import { errorText } from "../services/network-service.ts"
import { freeText, levelOf, needsText, PARTS, usageOf, zonesOf, type HwInfo, type Level, type LoadInfo, type Part } from "../services/load.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { IdText, MessageText } from "./node-view.tsx"
import { ResultView } from "./method-io.tsx"

const useStyles = makeStyles({
	bars: { display: "grid", gridTemplateColumns: "auto 1fr auto", alignItems: "center", columnGap: "6px", rowGap: "2px", minWidth: 0 },
	track: { height: "6px", borderRadius: "3px", backgroundColor: tokens.colorNeutralBackground4, overflow: "hidden", minWidth: "40px" },
	label: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase100 },
	free: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground2, textAlign: "right" },
	section: { display: "flex", flexDirection: "column", gap: "8px", borderTop: `1px solid ${tokens.colorNeutralStroke2}`, paddingTop: "8px" },
	row: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" },
	hint: { color: tokens.colorNeutralForeground3 },
	table: { borderCollapse: "collapse", width: "100%" },
	cell: { padding: "4px 6px", verticalAlign: "top", borderBottom: `1px solid ${tokens.colorNeutralStroke3}` },
	num: { fontFamily: tokens.fontFamilyMonospace, whiteSpace: "nowrap" },
})

/** Colors of the levels: green free, yellow medium, red busy. */
export const LEVEL_COLOR: Record<Level, string> = {
	free: tokens.colorPaletteGreenBackground3,
	medium: tokens.colorPaletteYellowBackground3,
	busy: tokens.colorPaletteRedBackground3,
}
const BADGE: Record<Level, "success" | "warning" | "danger"> = { free: "success", medium: "warning", busy: "danger" }

/** A badge "free / medium / busy (bottleneck)" for a node's load. */
export function LoadBadge({ load, hw, important }: { load: LoadInfo, hw?: HwInfo | null, important?: string[] }) {
	const t = useText()
	const u = usageOf(load, hw, important)
	if (!u.level) return null
	return (
		<Badge size="small" appearance="tint" color={BADGE[u.level]} data-load-level={u.level}>
			{t("load.level." + u.level)} · {t("load.part." + u.worst)}
		</Badge>
	)
}

/** Small bars for used CPU, GPU, RAM, bandwidth and open calls; each colored by its own level. */
export function LoadBars({ load, hw }: { load: LoadInfo, hw?: HwInfo | null }) {
	const styles = useStyles()
	const t = useText()
	const used = usageOf(load, hw).used
	const parts = PARTS.filter((p) => used[p] !== undefined)
	return (
		<div className={styles.bars} data-load-bars="">
			{parts.map((p: Part) => (
				<div key={p} style={{ display: "contents" }} data-load-part={p}>
					<span className={styles.label}>{t("load.part." + p)}</span>
					<div className={styles.track} role="meter" aria-label={t("load.part." + p)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used[p]! * 100)}>
						<div style={{ width: `${Math.max(2, used[p]! * 100)}%`, height: "100%", backgroundColor: LEVEL_COLOR[levelOf(used[p]!)] }} />
					</div>
					<span className={styles.free}>{p === "open" || used[p] === undefined ? freeText(p, load) : `${freeText(p, load)} ${t("load.free")}`}</span>
				</div>
			))}
		</div>
	)
}

/** A node's load for cards and the middle of Network: badge and bars; nothing without `node.load.*`. */
export function NodeLoadView({ value }: { value: NodeLoad | undefined }) {
	const t = useText()
	if (!value) return null
	return (
		<div style={{ display: "flex", flexDirection: "column", gap: "4px" }} data-node-load="">
			<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
				<Caption1 style={{ color: tokens.colorNeutralForeground3 }}>{t("load.title")}</Caption1>
				<LoadBadge load={value.load} hw={value.hw} />
			</div>
			<LoadBars load={value.load} hw={value.hw} />
		</div>
	)
}

const IMPORTANT = ["cpu", "gpu", "ram", "net"] as const
/** How often the open ranking is checked again (the nodes report at most every 5 s). */
const REFRESH_MS = 2000


/**
 * "Load balancing" at a method: the ranking over all connected nodes (K1), what matters (K2),
 * free values and reasons (K3), a distributed call that names who answered (K4), colors (K5).
 * Direct stays the normal case: the section is closed until opened.
 */
export function CandidatesSection({ method, args, onTry }: { method: MethodInfo, args: unknown[] | undefined, onTry: () => void }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const nodes = useStore(network.nodes)
	const signing = useOptionalService(SigningServiceIdentity)
	const knownRoots = useStore(signing?.knownRoots ?? EMPTY_ROOTS)
	const [mustGroups, setMustGroups] = useState("")
	const [shouldGroups, setShouldGroups] = useState("")
	const [open, setOpen] = useState(false)
	const [important, setImportant] = useState<string[]>([])
	const [custom, setCustom] = useState("")
	const [mode, setMode] = useState<"cost" | "roundRobin">("cost")
	const [list, setList] = useState<CandidateList | undefined>()
	const [problem, setProblem] = useState<string | undefined>()
	const [result, setResult] = useState<BalancedResult | undefined>()
	const [busy, setBusy] = useState(false)
	const needs = useMemo(() => needsText(custom, important, mustGroups, shouldGroups), [custom, important, mustGroups, shouldGroups])
	const load = useCallback(async () => {
		if (needs === null) return
		try {
			setList(await network.candidates(method.name, method.kind, needs))
			setProblem(undefined)
		} catch (e) {
			setProblem(errorText(e, i18n))
		}
	}, [network, method.name, method.kind, needs, i18n])
	useEffect(() => {
		if (!open) return
		void load()
		const timer = setInterval(() => void load(), REFRESH_MS)
		return () => clearInterval(timer)
	}, [open, load, nodes.length])
	const call = async () => {
		onTry()
		if (!args || needs === null) return
		setBusy(true)
		try {
			setResult(await network.balancedCall(method.name, args, { needs, mode }))
			void load()
		} catch (e) {
			setResult(undefined)
			notifications?.notify({ intent: "error", title: t("methods.callFailed"), body: errorText(e, i18n) })
		} finally {
			setBusy(false)
		}
	}
	// distributing needs at least two nodes
	if (nodes.length < 2) return null
	const toggle = (k: string) => setImportant((l) => l.includes(k) ? l.filter((x) => x !== k) : [...l, k])
	const tierText = (tier: number) => t("candidates.tier." + Math.min(tier, 2))
	return (
		<div className={styles.section} data-candidates={method.name}>
			<div>
				<Button size="small" appearance="subtle" icon={open ? <ChevronDownRegular /> : <ChevronRightRegular />} aria-expanded={open} onClick={() => setOpen(!open)}>
					{t("candidates.title")}
				</Button>
			</div>
			{open ? (
				<>
					<Caption1 className={styles.hint}>{t("candidates.hint")}</Caption1>
					<div className={styles.row} role="group" aria-label={t("candidates.important")}>
						<Caption1 className={styles.hint}>{t("candidates.important")}</Caption1>
						{IMPORTANT.map((k) => (
							<ToggleButton key={k} size="small" checked={important.includes(k)} onClick={() => toggle(k)} data-important={k}>{t("load.part." + k)}</ToggleButton>
						))}
						<Button size="small" appearance="subtle" icon={<ArrowSyncRegular />} title={t("candidates.refresh")} aria-label={t("candidates.refresh")} onClick={() => void load()} />
					</div>
					<Field label={t("candidates.needs")} validationMessage={needs === null ? t("candidates.needsInvalid") : undefined} hint={t("candidates.needsHint")}>
						<Input size="small" value={custom} placeholder='{"must": {"gpu": {"vram": 8192}}}' onChange={(_, d) => setCustom(d.value)} style={{ fontFamily: tokens.fontFamilyMonospace }} />
					</Field>
					<div className={styles.row}>
						<Field label={t("candidates.groupsMust")} hint={t("candidates.groupsHint")} style={{ flex: 1, minWidth: 160 }}>
							<Input size="small" value={mustGroups} placeholder="zone:ch, zone:li" onChange={(_, d) => setMustGroups(d.value)} data-groups-must="" />
						</Field>
						<Field label={t("candidates.groupsShould")} style={{ flex: 1, minWidth: 160 }}>
							<Input size="small" value={shouldGroups} placeholder="zone:ch" onChange={(_, d) => setShouldGroups(d.value)} data-groups-should="" />
						</Field>
					</div>
					{knownRoots.length === 0 && (mustGroups.trim() || shouldGroups.trim()) ? <Caption1 className={styles.hint} data-groups-unchecked="">{t("candidates.groupsNoRoot")}</Caption1> : null}
					{problem ? <Caption1 role="alert" style={{ color: tokens.colorPaletteRedForeground1 }}><MessageText text={problem} /></Caption1> : null}
					{list ? (
						<table className={styles.table} aria-label={t("candidates.title")}>
							<tbody>
								{list.ranked.map((c, i) => (
									<tr key={c.peer} data-candidate={c.peer} data-rank={i + 1}>
										<td className={`${styles.cell} ${styles.num}`}>{i + 1}.</td>
										<td className={styles.cell}>
											<div className={styles.row}>
												<IdText id={c.peer} keep={8} peer />
												<Badge size="small" appearance="outline" color={c.tier === 0 ? "success" : c.tier === 1 ? "warning" : "danger"}>{tierText(c.tier)}</Badge>
												{c.load ? <LoadBadge load={c.load} hw={c.hw} important={important} /> : <Badge size="small" appearance="tint" color="subtle">{t("candidates.noLoad")}</Badge>}
												{c.state !== "ok" ? <Badge size="small" appearance="tint" color="warning">{t("candidates.state." + c.state)}</Badge> : null}
												<GroupBadges groups={c.groups} />
											</div>
											{c.hw ? <Caption1 className={styles.hint} block>{hwText(t, c.hw)}</Caption1> : null}
										</td>
										<td className={styles.cell} style={{ minWidth: 160 }}>{c.load ? <LoadBars load={c.load} hw={c.hw} /> : null}</td>
										<td className={`${styles.cell} ${styles.num}`} title={t("candidates.costHint")}>
											{Math.round(c.cost)} ms
											<Caption1 className={styles.hint} block>RTT {Math.round(c.rtt)} ms</Caption1>
										</td>
									</tr>
								))}
								{list.excluded.map((e) => (
									<tr key={e.peer} data-excluded={e.peer} style={{ opacity: 0.7 }}>
										<td className={`${styles.cell} ${styles.num}`}>–</td>
										<td className={styles.cell} colSpan={3}>
											<div className={styles.row}>
												<IdText id={e.peer} keep={8} peer />
												<Badge size="small" appearance="tint" color="danger">{t("candidates.reason." + (e.reason === "groups" && knownRoots.length === 0 ? "groupsUnchecked" : e.reason))}</Badge>
											</div>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					) : <Caption1 className={styles.hint}>{t("candidates.loading")}</Caption1>}
					{list && list.ranked.length === 0 && list.excluded.length === 0 ? <Caption1 className={styles.hint}>{t("candidates.none")}</Caption1> : null}
					{method.kind === 0 ? (
						<div className={styles.row}>
							<Select size="small" value={mode} onChange={(_, d) => setMode(d.value as "cost" | "roundRobin")} aria-label={t("candidates.mode")}>
								<option value="cost">{t("candidates.mode.cost")}</option>
								<option value="roundRobin">{t("candidates.mode.roundRobin")}</option>
							</Select>
							<Button icon={<FlowRegular />} disabled={busy} onClick={() => void call()} data-balanced-call="">{t("candidates.call")}</Button>
						</div>
					) : null}
					{result ? (
						<div data-balanced-result="">
							<Text size={200}>{t("candidates.answeredBy")} </Text><IdText id={result.peer} keep={8} peer />
							<ResultView value={result.value} />
						</div>
					) : null}
				</>
			) : null}
		</div>
	)
}

const NO_ROOTS: string[] = []
const EMPTY_ROOTS = { get: () => NO_ROOTS, subscribe: () => () => {} }

/** Zones (`zone:…`) and other groups a node proves (4e.6); nothing when unknown or none. */
export function GroupBadges({ groups }: { groups: string[] | null | undefined }) {
	const t = useText()
	if (!groups || groups.length === 0) return null
	const zones = zonesOf(groups)
	const other = groups.filter((g) => !g.startsWith("zone:"))
	return (
		<>
			{zones.map((z) => <Badge key={"z" + z} size="small" appearance="outline" color="informative" title={t("candidates.zone")} data-zone={z}>{z}</Badge>)}
			{other.map((g) => <Badge key={"g" + g} size="small" appearance="outline" color="subtle" title={t("candidates.group")} data-group={g}>{g}</Badge>)}
		</>
	)
}

/** The equipment in one short line: cores, RAM, GPUs, connection. */
function hwText(t: (k: string, p?: Record<string, string | number>) => string, hw: HwInfo): string {
	const parts: string[] = []
	if (hw.cores !== null) parts.push(t("candidates.hw.cores", { n: hw.cores }))
	if (hw.ram !== null) parts.push(`${Math.round(hw.ram / 1024)} GB RAM`)
	if (hw.gpus > 0) parts.push(t("candidates.hw.gpus", { n: hw.gpus, vram: Math.round((hw.vram ?? 0) / 1024) }))
	if (hw.up !== null) parts.push(`↑ ${hw.up >= 1024 ? `${(hw.up / 1024).toFixed(1)} MB/s` : `${hw.up} KB/s`}`)
	return parts.join(" · ")
}

