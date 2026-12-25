/**
 * Panel "Settings" of the selected node (PLANUNG 61 step 5.2, RF24): sliders and switches for what
 * `admin.config.set` can change, everything as text on request. A change works after a restart
 * (SPEC 11.1); a node this app started is restarted from here.
 */
import { useEffect, useMemo, useState } from "react"
import { Badge, Button, Caption1, Field, Input, makeStyles, mergeClasses, Radio, RadioGroup, Slider, Subtitle2, Switch, Text, Textarea, tokens, Tooltip } from "@fluentui/react-components"
import { ArrowClockwiseRegular, ArrowResetRegular, ChevronDownRegular, ChevronRightRegular, SaveRegular } from "@fluentui/react-icons"
import { I18nServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, type ConfigIssue } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { configArgs, flatten } from "../services/admin-forms.ts"
import {
	changeCount, configChanges, forwardTargets, limitGroups, limitRanges, limitStops, limitText, limitValue, LOG_PERIODS, logHints, stopOf, type LimitRange, type LimitUnit, type LogPeriods,
} from "../services/config-form.ts"
import { reachChanges, reachCount, reachForm, type ReachForm } from "../services/reach-form.ts"
import { useOptionalService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { LoadError, NoNode, useNodeData, useSelectedNode, useViewStyles } from "./node-view.tsx"
import { ReachCard } from "./reach-card.tsx"
import { useBarStyles, useRestart, WaitsBar } from "./restart.tsx"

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
})

/** One limit: slider over round values, the exact number beside it, back to the default. `of`: the object in `node.json` it is in. */
function Limit({ name, of = "limits", label: given, unit, range, now, text, disabled, onChange }: {
	name: string, of?: string, label?: string, unit: LimitUnit, range: LimitRange, now: number, text: string | undefined, disabled?: boolean, onChange: (text: string | undefined) => void
}) {
	const styles = useStyles()
	const view = useViewStyles()
	const t = useText()
	const lang = useStore(useOptionalService(I18nServiceIdentity)?.lang ?? LANG)
	const label = given ?? (t(`config.limit.${name}`) === `config.limit.${name}` ? name : t(`config.limit.${name}`))
	const shown = text ?? String(now)
	const value = limitValue(shown, range)
	const stops = useMemo(() => limitStops(range, unit.unit, now), [range, unit.unit, now])
	const read = (v: number) => limitText(v, unit, t, lang)
	const set = (v: number) => onChange(v === now ? undefined : String(v))
	return (
		<div className={styles.limit} data-limit={name}>
			<div className={styles.name}>
				<Text size={200} className={mergeClasses(styles.grow, text !== undefined && styles.changed)} title={`${of}.${name}`}>{label}</Text>
				{value !== range.default && !disabled ? (
					<Tooltip content={t("config.default", { value: read(range.default) })} relationship="label">
						<Button size="small" appearance="subtle" icon={<ArrowResetRegular />} onClick={() => set(range.default)} />
					</Tooltip>
				) : null}
			</div>
			<Input size="small" className={styles.number} value={shown} disabled={disabled} inputMode="numeric" aria-label={label} aria-invalid={value === undefined}
				contentAfter={unit.unit === "count" || unit.unit === "days" ? undefined : <Caption1 className={view.hint}>{unit.unit === "bytes" ? "B" : unit.unit}</Caption1>}
				onChange={(_, d) => onChange(d.value === String(now) ? undefined : d.value)} />
			<Slider size="small" className={styles.slider} disabled={disabled} min={0} max={stops.length - 1} value={stopOf(stops, value ?? now)}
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

const isPeriods = (v: unknown): v is LogPeriods =>
	typeof v === "object" && v !== null && typeof (v as LogPeriods).keepDays === "number" && typeof (v as LogPeriods).ipDays === "number"

type Days = "keepDays" | "ipDays"

/**
 * How long the node keeps its audit log and the whole IP addresses in it (SPEC 13.3, PLANUNG LF7), and whether
 * it also writes down every access (LF10).
 * `here`: connected at the node itself; over the network it refuses these changes.
 */
function LogCard({ now, ranges, typed, access, here, onChange, onAccess }: {
	now: LogPeriods, ranges: Record<string, LimitRange>, typed: Record<string, string>, access: boolean | undefined, here: boolean
	onChange: (typed: Record<string, string>) => void, onAccess: (on: boolean) => void
}) {
	const styles = useStyles()
	const view = useViewStyles()
	const t = useText()
	const value = (key: Days) => limitValue(typed[key] ?? String(now[key]), ranges[key]!) ?? now[key]
	const keepDays = value("keepDays")
	// the addresses never stay longer than the entries
	const ipRange = { ...ranges.ipDays!, max: keepDays, default: Math.min(ranges.ipDays!.default, keepDays) }
	const set = (key: Days, text: string | undefined) => {
		const { [key]: _, ...rest } = typed
		const next: Record<string, string> = text === undefined ? rest : { ...rest, [key]: text }
		const keep = limitValue(next.keepDays ?? String(now.keepDays), ranges.keepDays!)
		if (key === "keepDays" && keep !== undefined && Number(next.ipDays ?? now.ipDays) > keep) next.ipDays = String(keep)
		onChange(next)
	}
	return (
		<div className={styles.card} data-config-group="log">
			<Subtitle2>{t("config.group.log")}</Subtitle2>
			<Caption1 className={view.hint}>{t("config.log.hint")}</Caption1>
			{(["keepDays", "ipDays"] as const).map((key) => (
				<Limit key={key} name={key} of="log" label={t(`config.log.${key}`)} unit={LOG_PERIODS[key]} range={key === "ipDays" ? ipRange : ranges[key]!}
					now={now[key]} text={typed[key]} disabled={!here} onChange={(text) => set(key, text)} />
			))}
			{here ? logHints(now, { keepDays, ipDays: value("ipDays") }).map((key) => <Caption1 key={key} data-log-hint={key}>{t(key, { days: limitText(keepDays, LOG_PERIODS.keepDays, t, "") })}</Caption1>)
				: <Caption1 className={view.hint} data-log-hint="onlyHere">{t("config.log.onlyHere")}</Caption1>}
			{now.access === undefined ? null : (
				<Field hint={t("config.log.accessHint")}>
					<Switch checked={access ?? now.access} disabled={!here} label={t("config.log.access")} data-log-access="" onChange={(_, d) => onAccess(d.checked)} />
				</Field>
			)}
		</div>
	)
}

/** What the node leads others to (SPEC 12.6). Only to read: `admin.config.set` does not change it. */
function ForwardCard({ targets }: { targets: [name: string, target: string][] }) {
	const styles = useStyles()
	const view = useViewStyles()
	const t = useText()
	return (
		<div className={styles.card} data-config-group="forward">
			<Subtitle2>{t("config.group.forward")}</Subtitle2>
			<Caption1 className={view.hint}>{t("config.forward.hint")}</Caption1>
			<table className={view.table}>
				<tbody>
					{targets.map(([name, target]) => (
						<tr key={name}>
							<td className={view.td}>{name}</td>
							<td className={view.tdWrap}>{target}</td>
						</tr>
					))}
				</tbody>
			</table>
			<Caption1>{t("config.forward.login")}</Caption1>
		</div>
	)
}

function ConfigForm({ id }: { id: number }) {
	const styles = useStyles()
	const barStyles = useBarStyles()
	const view = useViewStyles()
	const t = useText()
	const { node, network } = useSelectedNode()
	const run = useOptionalService(RunServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const config = useNodeData(id, (n) => network.call(n, "admin.config.get", []))
	const [schema, setSchema] = useState<unknown>()
	/** Changed values: limits as typed, the others as they are sent. */
	const [limits, setLimits] = useState<Record<string, string>>({})
	const [log, setLog] = useState<Record<string, string>>({})
	const [access, setAccess] = useState<boolean>()
	const [form, setForm] = useState<Record<string, unknown>>({})
	/** What the app writes into `node.json` itself (OF7), and what the check found in it. */
	const [reach, setReach] = useState<Partial<ReachForm>>({})
	const [issues, setIssues] = useState<ConfigIssue[]>([])
	const [lines, setLines] = useState("")
	const [more, setMore] = useState(false)
	const [busy, setBusy] = useState(false)
	/** Saved, but the running node does not use it yet. */
	const [waits, setWaits] = useState(false)
	useEffect(() => { void run?.configSchema().then(setSchema, () => {}) }, [run])
	const ranges = useMemo(() => limitRanges(schema), [schema])
	const logRanges = useMemo(() => limitRanges(schema, "log"), [schema])
	const { mine, restart } = useRestart(node)
	const now = config.data as Record<string, unknown> | undefined
	const nowLimits = (now?.limits ?? {}) as Record<string, number>
	const groups = now ? limitGroups(nowLimits, ranges).filter((g) => g.key !== "dht" || (now.dht as { on?: unknown } | undefined)?.on === true) : []
	const typed = Object.entries(limits).map(([n, s]) => [n, limitValue(s, ranges[n]!)] as const)
	const targets = now ? forwardTargets(now) : []
	// an older node has none
	const nowLog = isPeriods(now?.log) && logRanges.keepDays && logRanges.ipDays ? now.log : undefined
	const typedLog = Object.entries(log).map(([n, s]) => [n, limitValue(s, logRanges[n]!)] as const)
	const logOk = Number(log.ipDays ?? nowLog?.ipDays ?? 0) <= Number(log.keepDays ?? nowLog?.keepDays ?? 0)
	const parsed = configArgs(lines)
	const valid = parsed !== undefined && [...typed, ...typedLog].every(([, v]) => v !== undefined) && logOk
	const changes = now && parsed ? configChanges(now, {
		...form, ...(typed.length ? { limits: Object.fromEntries(typed) } : {}), log: { ...Object.fromEntries(typedLog), ...(access === undefined ? {} : { access }) },
	}, parsed) : {}
	const nowReach = now ? reachForm(now) : undefined
	const nextReach = nowReach && { ...nowReach, ...reach }
	const n = changeCount(changes) + (nowReach && nextReach ? reachCount(nowReach, nextReach) : 0)
	const discard = () => { setLimits({}); setLog({}); setAccess(undefined); setForm({}); setReach({}); setIssues([]); setLines("") }
	/** Writes the changes; false with findings in what goes into `node.json` (then nothing is saved). */
	const save = async (): Promise<boolean> => {
		const file = nowReach && nextReach ? reachChanges(nowReach, nextReach) : {}
		if (run && node && Object.keys(file).length) {
			const found = await run.changeConfig(node.to, file)
			setIssues(found)
			if (found.length) return false
		}
		if (changeCount(changes)) await network.call(id, "admin.config.set", [changes])
		return true
	}
	const act = async (what: "save" | "saveRestart" | "restart") => {
		setBusy(true)
		try {
			if (what !== "restart") {
				if (!await save()) {
					notifications?.notify({ intent: "warning", title: t("config.reach.found") })
					document.querySelector("[data-config-group=reach]")?.scrollIntoView({ block: "nearest" })
					return
				}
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
					{nowLog ? <LogCard now={nowLog} ranges={logRanges} typed={log} access={access} here={node?.kind === "local"} onChange={setLog} onAccess={setAccess} /> : null}
					{nextReach ? <ReachCard className={styles.card} form={nextReach} issues={issues} here={node?.kind === "local"}
						onChange={(patch) => { setReach((r) => ({ ...r, ...patch })); setIssues([]) }} /> : null}
					{targets.length ? <ForwardCard targets={targets} /> : null}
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
				<div className={barStyles.bar} data-config-bar="changes">
					<Badge appearance="filled">{n}</Badge>
					<Text size={200} className={barStyles.text}>{t(mine ? "config.changed" : "config.changedLater")}</Text>
					<div className={barStyles.buttons}>
						<Button size="small" appearance="subtle" disabled={busy} onClick={discard}>{t("config.discard")}</Button>
						<Button size="small" appearance={mine ? "secondary" : "primary"} icon={<SaveRegular />} disabled={!valid || busy} onClick={() => void act("save")}>{t("config.save")}</Button>
						{mine ? <Button size="small" appearance="primary" icon={<ArrowClockwiseRegular />} disabled={!valid || busy} onClick={() => void act("saveRestart")}>{t("config.saveRestart")}</Button> : null}
					</div>
				</div>
			) : waits ? <WaitsBar mine={mine} busy={busy} onRestart={() => void act("restart")} /> : null}
		</div>
	)
}

export function ConfigPanel() {
	const { id } = useSelectedNode()
	// a node of its own each: nothing typed for one is saved to another
	return id === undefined ? <NoNode /> : <ConfigForm key={id} id={id} />
}
