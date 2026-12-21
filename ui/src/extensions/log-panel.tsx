import { useMemo, useState } from "react"
import { Button, Caption1, Input, Switch, Tooltip } from "@fluentui/react-components"
import { DocumentTextRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import { ShellServiceIdentity } from "../core/identities.ts"
import { filterLog, logReducer, type LogItem } from "../services/live.ts"
import { useText } from "../shell/Shell.tsx"
import { NoNode, shortId, timeText, useLive, useSelectedNode, useViewStyles } from "./node-view.tsx"
import { LiveBadge } from "./peers-panel.tsx"

/** At most this many entries stay in the view. */
const MAX = 2000
const reduce = logReducer(MAX)

/** Panel "Log": the node's audit log (SPEC 14), from the last hour on and live. */
export function LogPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id } = useSelectedNode()
	const [on, setOn] = useState(true)
	const [filter, setFilter] = useState("")
	const [since] = useState(() => Date.now() - 3600_000)
	const [cleared, setCleared] = useState(0)
	const live = useLive<LogItem>(id, "admin.log", [since, true], reduce, on)
	const items = useMemo(() => filterLog((live?.items ?? []).filter((e) => e.time >= cleared), filter).slice().reverse(), [live, filter, cleared])
	if (id === undefined) return <NoNode />
	return (
		<div className={styles.root}>
			<div className={styles.row}>
				<Switch checked={on} label={t("log.live")} onChange={(_, d) => setOn(d.checked)} />
				{on ? <LiveBadge status={live?.status} /> : null}
				<Input size="small" className={styles.grow} placeholder={t("log.filter")} value={filter} onChange={(_, d) => setFilter(d.value)} />
				<Button size="small" onClick={() => setCleared(Date.now())}>{t("log.clear")}</Button>
			</div>
			<Caption1 className={styles.hint}>{t("log.hint", { n: items.length })}</Caption1>
			<table className={styles.table}>
				<thead><tr>
					<th className={styles.th}>{t("log.time")}</th>
					<th className={styles.th}>{t("log.kind")}</th>
					<th className={styles.th}>{t("log.peer")}</th>
					<th className={styles.th}>{t("log.ip")}</th>
					<th className={styles.th}>{t("log.detail")}</th>
				</tr></thead>
				<tbody>
					{items.map((e, i) => (
						<tr key={`${e.time} ${i}`}>
							<td className={styles.td}>{timeText(e.time)}</td>
							<td className={styles.td}>{t("log.kind." + e.kind)}</td>
							<td className={styles.td}>{e.peer ? <Tooltip content={e.peer} relationship="description"><span>{shortId(e.peer, 6)}</span></Tooltip> : ""}</td>
							<td className={styles.td}>{e.ip ?? ""}</td>
							<td className={styles.tdWrap}>{e.detail}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	)
}

/** Extension "Log": the panel in the bottom dock of the workspace "Network". */
export const logExtension = defineService({
	friendlyName: "log",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addPanel({
		key: "log", title: "log.title", icon: DocumentTextRegular, content: LogPanel, defaultDock: "bottom", order: 10, workspaces: ["network"],
	}),
})
