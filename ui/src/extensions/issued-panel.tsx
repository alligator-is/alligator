/**
 * Panel "Issued" in the workspace "Signing" (PLANUNG 61, step 5.7): the tokens this app issued, as a
 * timeline (issued → expires, revoked ones in red, today as a line) and as a matrix of who may do what.
 * Only what the app noted when issuing: no token text, no key.
 */
import { useEffect, useState } from "react"
import { Badge, Caption1, makeStyles, Switch, Tab, TabList, tokens, Tooltip } from "@fluentui/react-components"
import { CheckmarkRegular, HistoryRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import { ShellServiceIdentity, SigningServiceIdentity } from "../core/identities.ts"
import { columnKey, issuedState, rightsMatrix, timeline } from "../services/issued.ts"
import { useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { ConfirmButton, IdText, timeText, useViewStyles } from "./node-view.tsx"

const useStyles = makeStyles({
	lane: { display: "grid", gridTemplateColumns: "minmax(160px, 260px) 1fr", alignItems: "center", gap: "8px", minHeight: "26px" },
	track: { position: "relative", height: "14px", backgroundColor: tokens.colorNeutralBackground3, borderRadius: tokens.borderRadiusSmall },
	bar: { position: "absolute", top: 0, bottom: 0, borderRadius: tokens.borderRadiusSmall },
	now: { position: "absolute", top: "-4px", bottom: "-4px", width: "2px", backgroundColor: tokens.colorBrandForeground1 },
	axis: { display: "flex", justifyContent: "space-between", color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase100 },
	matrix: { borderCollapse: "collapse", fontSize: tokens.fontSizeBase200 },
	th: { padding: "4px 6px", fontWeight: tokens.fontWeightRegular, color: tokens.colorNeutralForeground3, whiteSpace: "nowrap", textAlign: "center", fontFamily: tokens.fontFamilyMonospace },
	cell: { textAlign: "center", padding: "2px 6px", borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
	holder: { padding: "2px 8px 2px 0", borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
})

const COLOR = { valid: tokens.colorBrandBackground, expired: tokens.colorNeutralStroke1, revoked: tokens.colorPaletteRedBackground3 }

/** The issued tokens over time. */
function Timeline({ all }: { all: boolean }) {
	const styles = useStyles()
	const view = useViewStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const issued = useStore(signing.issued)
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000)
		return () => clearInterval(timer)
	}, [])
	const shown = issued.filter((e) => all || issuedState(e, now) === "valid")
	const line = timeline(shown, now)
	if (shown.length === 0) return <Caption1 className={view.hint}>{t(issued.length ? "issued.noneValid" : "issued.none")}</Caption1>
	return (
		<div data-issued="timeline">
			<div className={styles.lane}>
				<span />
				<div className={styles.axis}><span>{new Date(line.start).toLocaleDateString()}</span><span>{new Date(line.end).toLocaleDateString()}</span></div>
			</div>
			{line.bars.map((b, i) => {
				const e = b.entry
				const what = [...e.rights, ...e.prefixes.map((p) => p + "*"), ...e.groups.map((g) => "@" + g)].join(", ")
				return (
					<div key={`${e.issuedMs} ${i}`} className={styles.lane}>
						<span style={{ minWidth: 0, overflow: "hidden" }}><IdText id={e.holder} keep={6} size={100} peer /></span>
						<Tooltip relationship="description" content={t("issued.barHint", {
							what: what || "—", from: timeText(e.issuedMs), to: timeText(e.expiresMs), state: t("issued.state." + b.state),
						})}>
							<div className={styles.track} data-state={b.state}>
								<div className={styles.bar} style={{ left: `${b.from}%`, width: `${Math.max(0.5, b.to - b.from)}%`, backgroundColor: COLOR[b.state] }} />
								<div className={styles.now} style={{ left: `${line.now}%` }} />
							</div>
						</Tooltip>
					</div>
				)
			})}
			<Caption1 className={view.hint}>{t("issued.legend")}</Caption1>
		</div>
	)
}

/** Who may do what, from the issued tokens. */
function Matrix({ all }: { all: boolean }) {
	const styles = useStyles()
	const view = useViewStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const issued = useStore(signing.issued)
	const m = rightsMatrix(issued, Date.now(), all)
	if (m.rows.length === 0) return <Caption1 className={view.hint}>{t(issued.length ? "issued.noneValid" : "issued.none")}</Caption1>
	const label = (c: { kind: string, name: string }) => c.kind === "prefix" ? c.name + "*" : c.kind === "group" ? "@" + c.name : c.name
	return (
		<div style={{ overflow: "auto" }}>
			<table className={styles.matrix} data-issued="matrix">
				<thead><tr>
					<th className={styles.th} style={{ textAlign: "left" }}>{t("issued.holder")}</th>
					{m.columns.map((c) => (
						<th key={columnKey(c)} className={styles.th}>
							<Tooltip content={t("issued.column." + c.kind)} relationship="description"><span>{label(c)}</span></Tooltip>
						</th>
					))}
				</tr></thead>
				<tbody>
					{m.rows.map((r) => (
						<tr key={r.holder}>
							<td className={styles.holder}><IdText id={r.holder} keep={6} size={100} peer /> {r.tokens > 1 ? <Badge size="small" appearance="tint">{r.tokens}</Badge> : null}</td>
							{m.columns.map((c) => (
								<td key={columnKey(c)} className={styles.cell}>
									{r.cells.has(columnKey(c)) ? <CheckmarkRegular aria-label={t("issued.has")} style={{ color: tokens.colorBrandForeground1 }} /> : null}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
			<Caption1 className={view.hint}>{t("issued.matrixHint")}</Caption1>
		</div>
	)
}

/** Panel "Issued": timeline and rights matrix of the tokens issued with this app. */
export function IssuedPanel() {
	const view = useViewStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const issued = useStore(signing.issued)
	const [tab, setTab] = useState<"timeline" | "matrix">("timeline")
	const [all, setAll] = useState(false)
	const old = issued.filter((e) => issuedState(e, Date.now()) !== "valid").length
	return (
		<div className={view.root}>
			<div className={view.row}>
				<TabList size="small" selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as "timeline" | "matrix")}>
					<Tab value="timeline">{t("issued.timeline")}</Tab>
					<Tab value="matrix">{t("issued.matrix")}</Tab>
				</TabList>
				<Switch checked={all} label={t("issued.all")} onChange={(_, d) => setAll(d.checked)} />
				<span className={view.grow} />
				{old > 0 ? (
					<ConfirmButton size="small" appearance="subtle" onConfirm={() => signing.forgetIssued((e) => issuedState(e, Date.now()) !== "valid")}>
						{t("issued.forget", { n: old })}
					</ConfirmButton>
				) : null}
			</div>
			<Caption1 className={view.hint}>{t("issued.hint")}</Caption1>
			{tab === "timeline" ? <Timeline all={all} /> : <Matrix all={all} />}
		</div>
	)
}

/** Extension "Issued": the panel in the bottom dock of the workspace "Signing". */
export const issuedExtension = defineService({
	friendlyName: "issued",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addPanel({
		key: "issued", title: "issued.title", icon: HistoryRegular, content: IssuedPanel, defaultDock: "right", order: 0, workspaces: ["access"], expert: true,
	}),
})
