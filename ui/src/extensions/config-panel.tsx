/**
 * Panel "Settings" of the selected node (PLANUNG 61 step 5.2, RF24): sliders and switches for what
 * `admin.config.set` can change, everything as text on request. A change works after a restart
 * (SPEC 11.1); a node this app started is restarted from here.
 */
import { useEffect, useMemo, useState } from "react"
import { Badge, Button, Caption1, Field, Input, makeStyles, mergeClasses, Radio, RadioGroup, Slider, Subtitle2, Switch, Text, Textarea, tokens, Tooltip } from "@fluentui/react-components"
import { ArrowClockwiseRegular, ArrowResetRegular, ChevronDownRegular, ChevronRightRegular, SaveRegular } from "@fluentui/react-icons"
import { I18nServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, type RunNode } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { configArgs, flatten } from "../services/admin-forms.ts"
import { changeCount, configChanges, limitGroups, limitRanges, limitStops, limitText, limitValue, stopOf, type LimitRange, type LimitUnit } from "../services/config-form.ts"
import { samePath } from "../services/node-rows.ts"
import { useOptionalService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { LoadError, NoNode, useNodeData, useSelectedNode, useViewStyles } from "./node-view.tsx"

const NO_RUN = createStore<RunNode[]>([])
const LANG = createStore("en")

const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "10px" },
	groups: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "10px", alignItems: "start" },
	card: {
		display: "flex", flexDirection: "column", gap: "10px", padding: "12px 14px", minWidth: 0,
		borderRadius: tokens.borderRadiusLarge, border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
	},
	limit: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", columnGap: "10px", alignItems: "center" },
	name: { display: "flex", alignItems: "center", gap: "6px", minHeight: "24px" },
	changed: { color: tokens.colorBrandForeground1, fontWeight: tokens.fontWeightSemibold },
	slider: { gridColumn: "1 / -1", minWidth: 0 },
	scale: { gridColumn: "1 / -1", display: "flex", justifyContent: "space-between", color: tokens.colorNeutralForeground3 },
	number: { width: "112px" },
	line: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1, flexBasis: 0, minWidth: 0 },
	// text and buttons of the bar: side by side, below each other when it is narrow
	barText: { flex: "1 1 180px", minWidth: 0 },
	barButtons: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	// stays in view while the settings scroll
	bar: {
		position: "sticky", bottom: "8px", zIndex: 1, display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", padding: "8px 12px",
		borderRadius: tokens.borderRadiusLarge, border: `1px solid ${tokens.colorBrandStroke1}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow8,
	},
})

/** One limit: slider over round values, the exact number beside it, back to the default. */
function Limit({ name, unit, range, now, text, onChange }: {
	name: string, unit: LimitUnit, range: LimitRange, now: number, text: string | undefined, onChange: (text: string | undefined) => void
}) {
	const styles = useStyles()
	const view = useViewStyles()
	const t = useText()
	const lang = useStore(useOptionalService(I18nServiceIdentity)?.lang ?? LANG)
	const label = t(`config.limit.${name}`) === `config.limit.${name}` ? name : t(`config.limit.${name}`)
	const shown = text ?? String(now)
	const value = limitValue(shown, range)
	const stops = useMemo(() => limitStops(range, unit.unit, now), [range, unit.unit, now])
	const read = (v: number) => limitText(v, unit, t, lang)
	const set = (v: number) => onChange(v === now ? undefined : String(v))
	return (
		<div className={styles.limit} data-limit={name}>
			<div className={styles.name}>
				<Text size={200} className={mergeClasses(styles.grow, text !== undefined && styles.changed)} title={`limits.${name}`}>{label}</Text>
				{value !== range.default ? (
					<Tooltip content={t("config.default", { value: read(range.default) })} relationship="label">
						<Button size="small" appearance="subtle" icon={<ArrowResetRegular />} onClick={() => set(range.default)} />
					</Tooltip>
				) : null}
			</div>
			<Input size="small" className={styles.number} value={shown} inputMode="numeric" aria-label={label} aria-invalid={value === undefined}
				contentAfter={unit.unit === "count" ? undefined : <Caption1 className={view.hint}>{unit.unit === "bytes" ? "B" : unit.unit}</Caption1>}
				onChange={(_, d) => onChange(d.value === String(now) ? undefined : d.value)} />
			<Slider size="small" className={styles.slider} min={0} max={stops.length - 1} value={stopOf(stops, value ?? now)}
				aria-label={label} aria-valuetext={read(value ?? now)} onChange={(_, d) => set(stops[d.value]!)} />
			<div className={styles.scale}>
				<Caption1>{read(range.min)}</Caption1>
				{value === undefined
					? <Caption1 className={view.error}>{t("config.range", { min: range.min, max: range.max })}</Caption1>
					: read(value) !== String(value) ? <Caption1 className={styles.changed}>{read(value)}</Caption1> : null}
				<Caption1>{read(range.max)}</Caption1>
			</div>
		</div>
	)
}

/** Who may connect, managing over the network, protection of metadata (level 2 of SPEC 5.3 is not there yet: a node with it does not start). */
function AccessCard({ now, form, onChange }: { now: Record<string, unknown>, form: Record<string, unknown>, onChange: (key: string, value: unknown) => void }) {
	const styles = useStyles()
	const t = useText()
	const value = (key: string) => form[key] ?? now[key]
	return (
		<div className={styles.card} data-config-group="access">
			<Subtitle2>{t("config.group.access")}</Subtitle2>
			<Field label={t("config.mode")} hint={t("config.modeHint")}>
				<RadioGroup value={String(value("mode"))} onChange={(_, d) => onChange("mode", d.value)}>
					<Radio value="closed" label={t("config.mode.closed")} />
					<Radio value="open" label={t("config.mode.open")} />
				</RadioGroup>
			</Field>
			{typeof now.adminRemote === "boolean" ? (
				<Field hint={t("config.adminRemoteHint")}>
					<Switch checked={value("adminRemote") === true} label={t("config.adminRemote")} onChange={(_, d) => onChange("adminRemote", d.checked)} />
				</Field>
			) : null}
			{now.metadata === 0 || now.metadata === 1 ? (
				<Field hint={t("config.metadataHint")}>
					<Switch checked={value("metadata") === 1} label={t("config.metadata")} onChange={(_, d) => onChange("metadata", d.checked ? 1 : 0)} />
				</Field>
			) : null}
		</div>
	)
}

function ConfigForm({ id }: { id: number }) {
	const styles = useStyles()
	const view = useViewStyles()
	const t = useText()
	const { node, network } = useSelectedNode()
	const run = useOptionalService(RunServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const config = useNodeData(id, (n) => network.call(n, "admin.config.get", []))
	const [schema, setSchema] = useState<unknown>()
	/** Changed values: limits as typed, the others as they are sent. */
	const [limits, setLimits] = useState<Record<string, string>>({})
	const [form, setForm] = useState<Record<string, unknown>>({})
	const [lines, setLines] = useState("")
	const [more, setMore] = useState(false)
	const [busy, setBusy] = useState(false)
	/** Saved, but the running node does not use it yet. */
	const [waits, setWaits] = useState(false)
	useEffect(() => { void run?.configSchema().then(setSchema, () => {}) }, [run])
	const ranges = useMemo(() => limitRanges(schema), [schema])
	// started by this app: it can restart it
	const mine = useStore(run?.nodes ?? NO_RUN).find((r) => r.state === "running" && node && (node.kind === "local" ? samePath(r.path, node.to) : r.peer === node.peer))
	const now = config.data as Record<string, unknown> | undefined
	const nowLimits = (now?.limits ?? {}) as Record<string, number>
	const groups = now ? limitGroups(nowLimits, ranges).filter((g) => g.key !== "dht" || (now.dht as { on?: unknown } | undefined)?.on === true) : []
	const typed = Object.entries(limits).map(([n, s]) => [n, limitValue(s, ranges[n]!)] as const)
	const parsed = configArgs(lines)
	const valid = parsed !== undefined && typed.every(([, v]) => v !== undefined)
	const changes = now && parsed ? configChanges(now, { ...form, ...(typed.length ? { limits: Object.fromEntries(typed) } : {}) }, parsed) : {}
	const n = changeCount(changes)
	const discard = () => { setLimits({}); setForm({}); setLines("") }
	const restart = async () => {
		if (!run || !mine) return
		await run.stop(mine.id)
		await run.start({ path: mine.path, engine: mine.engine, ...(mine.program ? { program: mine.program } : {}) })
	}
	const act = async (what: "save" | "saveRestart" | "restart") => {
		setBusy(true)
		try {
			if (what !== "restart") {
				await network.call(id, "admin.config.set", [changes])
				discard()
				setWaits(true)
			}
			if (what !== "save") {
				await restart()
				setWaits(false)
			} else await config.reload()
			notifications?.notify({ intent: "success", title: t(what === "save" ? "config.saved" : "config.restarted") })
		} catch {
			// reported by the services; what was typed stays
		} finally {
			setBusy(false)
		}
	}
	const cards = (all: boolean) => groups.filter((g) => g.more === all).map((g) => (
		<div key={g.key} className={styles.card} data-config-group={g.key}>
			<Subtitle2>{t(`config.group.${g.key}`)}</Subtitle2>
			{Object.entries(g.limits).map(([name, unit]) => (
				<Limit key={name} name={name} unit={unit} range={ranges[name]!} now={nowLimits[name]!} text={limits[name]}
					onChange={(text) => setLimits(({ [name]: _, ...rest }) => text === undefined ? rest : { ...rest, [name]: text })} />
			))}
		</div>
	))
	return (
		<div className={styles.root} data-config="">
			<div className={styles.line}>
				<Caption1 className={mergeClasses(view.hint, styles.grow)}>{t("config.hint")}</Caption1>
				<Tooltip content={t("view.reload")} relationship="label">
					<Button size="small" appearance="subtle" icon={<ArrowClockwiseRegular />} disabled={config.busy} onClick={() => void config.reload()} />
				</Tooltip>
			</div>
			<LoadError error={config.error} />
			{now ? <>
				<div className={styles.groups}>
					<AccessCard now={now} form={form} onChange={(key, value) => setForm(({ [key]: _, ...rest }) => value === now[key] ? rest : { ...rest, [key]: value })} />
					{cards(false)}
				</div>
				<Button appearance="subtle" style={{ alignSelf: "flex-start" }} icon={more ? <ChevronDownRegular /> : <ChevronRightRegular />} aria-expanded={more}
					data-config-more="" onClick={() => setMore(!more)}>{t("config.more")}</Button>
				{more ? <>
					<div className={styles.groups}>{cards(true)}</div>
					<div className={styles.card} data-config-group="text">
						<Subtitle2>{t("config.asText")}</Subtitle2>
						<Caption1 className={view.hint}>{t("config.asTextHint")}</Caption1>
						<table className={view.table}>
							<tbody>
								{flatten(now).map(([k, v]) => (
									<tr key={k} style={{ cursor: "pointer" }} onClick={() => setLines((c) => (c.trim() ? c.trimEnd() + "\n" : "") + `${k}=${v}`)}>
										<td className={view.td} style={{ color: tokens.colorNeutralForeground3 }}>{k}</td>
										<td className={view.tdWrap}>{v}</td>
									</tr>
								))}
							</tbody>
						</table>
						<Field label={t("config.changes")} hint={t("config.changesHint")} validationMessage={parsed ? undefined : t("config.invalid")}>
							<Textarea value={lines} resize="vertical" placeholder={"mode=open\nlimits.admissionS=5"} onChange={(_, d) => setLines(d.value)}
								textarea={{ style: { fontFamily: tokens.fontFamilyMonospace } }} />
						</Field>
					</div>
				</> : null}
			</> : null}
			{n > 0 || !valid ? (
				<div className={styles.bar} data-config-bar="changes">
					<Badge appearance="filled">{n}</Badge>
					<Text size={200} className={styles.barText}>{t(mine ? "config.changed" : "config.changedLater")}</Text>
					<div className={styles.barButtons}>
						<Button size="small" appearance="subtle" disabled={busy} onClick={discard}>{t("config.discard")}</Button>
						<Button size="small" appearance={mine ? "secondary" : "primary"} icon={<SaveRegular />} disabled={!valid || busy} onClick={() => void act("save")}>{t("config.save")}</Button>
						{mine ? <Button size="small" appearance="primary" icon={<ArrowClockwiseRegular />} disabled={!valid || busy} onClick={() => void act("saveRestart")}>{t("config.saveRestart")}</Button> : null}
					</div>
				</div>
			) : waits ? (
				<div className={styles.bar} data-config-bar="waits">
					<Text size={200} className={styles.barText}>{t("config.waits")}</Text>
					{mine ? <Button size="small" appearance="primary" icon={<ArrowClockwiseRegular />} disabled={busy} onClick={() => void act("restart")}>{t("config.restart")}</Button> : null}
				</div>
			) : null}
		</div>
	)
}

export function ConfigPanel() {
	const { id } = useSelectedNode()
	// a node of its own each: nothing typed for one is saved to another
	return id === undefined ? <NoNode /> : <ConfigForm key={id} id={id} />
}
