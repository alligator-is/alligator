import { Badge, Caption1, Tooltip } from "@fluentui/react-components"
import { PeopleRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import { ShellServiceIdentity } from "../core/identities.ts"
import { peersReducer, type PeerItem } from "../services/live.ts"
import { useText } from "../shell/Shell.tsx"
import { NoNode, shortId, timeText, useLive, useSelectedNode, useViewStyles } from "./node-view.tsx"

/** Status of a live list as a badge. */
export function LiveBadge({ status }: { status: string | undefined }) {
	const t = useText()
	const color = status === "live" ? "success" : status === "error" ? "danger" : "subtle"
	return <Badge size="small" appearance="tint" color={color}>{t("live." + (status ?? "opening"))}</Badge>
}

/** Panel "Peers": the node's connections, live (`admin.peers` with `live`). */
export function PeersPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id } = useSelectedNode()
	const live = useLive<PeerItem>(id, "admin.peers", [true], peersReducer)
	if (id === undefined) return <NoNode />
	const peers = live?.items ?? []
	return (
		<div className={styles.root}>
			<div className={styles.row}>
				<LiveBadge status={live?.status} />
				<Caption1 className={styles.hint}>{t("peers.count", { n: peers.length })}</Caption1>
			</div>
			<table className={styles.table}>
				<thead><tr>
					<th className={styles.th}>{t("peers.peer")}</th>
					<th className={styles.th}>{t("peers.direction")}</th>
					<th className={styles.th}>{t("peers.address")}</th>
					<th className={styles.th}>{t("peers.since")}</th>
					<th className={styles.th}>{t("peers.open")}</th>
				</tr></thead>
				<tbody>
					{peers.map((p) => (
						<tr key={`${p["peer-id"]} ${p.since} ${p.address}`}>
							<td className={styles.td}><Tooltip content={p["peer-id"]} relationship="description"><span>{shortId(p["peer-id"])}</span></Tooltip></td>
							<td className={styles.td}>{t("peers.dir." + p.direction)}</td>
							<td className={styles.tdWrap}>{p.address}</td>
							<td className={styles.td}>{timeText(p.since)}</td>
							<td className={styles.td}>{p["open-calls"]}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	)
}

/** Extension "Peers": the panel in the bottom dock of the workspace "Network". */
export const peersExtension = defineService({
	friendlyName: "peers",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addPanel({
		key: "peers", title: "peers.title", icon: PeopleRegular, content: PeersPanel, defaultDock: "bottom", order: 0, workspaces: ["network"],
	}),
})
