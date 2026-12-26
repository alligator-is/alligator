import { useEffect, useState } from "react"
import { Badge, Button, Caption1, Switch, Text, Tooltip } from "@fluentui/react-components"
import { PeopleRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import { RunServiceIdentity, ShellServiceIdentity, type KeptPeers, type NodeEntry } from "../core/identities.ts"
import { peersReducer, type PeerItem } from "../services/live.ts"
import { dialedAddress, keptRows, keptStates, keptWaits, peerWay, transportName } from "../services/reach-form.ts"
import { useText } from "../shell/Shell.tsx"
import { useOptionalService } from "../shell/use-store.ts"
import { useAction } from "./access-panels.tsx"
import { NoNode, timeText, useLive, useSelectedNode, useViewStyles, IdText } from "./node-view.tsx"
import { useRestart, WaitsBar } from "./restart.tsx"
import { useOwnPeers } from "./signing-panels.tsx"

/** Status of a live list as a badge. */
export function LiveBadge({ status }: { status: string | undefined }) {
	const t = useText()
	const color = status === "live" ? "success" : status === "error" ? "danger" : "subtle"
	return <Badge size="small" appearance="tint" color={color}>{t("live." + (status ?? "opening"))}</Badge>
}

/** Since when: only the time for today. */
function sinceText(ms: number): string {
	const d = new Date(ms)
	return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString() : timeText(ms)
}

/** The kept peers in the `node.json` of a node on this computer (SPEC 11.4: not over the network). */
function useKept(node: NodeEntry | undefined) {
	const run = useOptionalService(RunServiceIdentity)
	const path = node?.kind === "local" ? node.to : undefined
	const [file, setFile] = useState<KeptPeers>()
	useEffect(() => {
		let gone = false
		setFile(undefined)
		if (run && path) void run.keptPeers(path).then((k) => { if (!gone) setFile(k) }, () => {})
		return () => { gone = true }
	}, [run, path, node?.id])
	return { file, set: async (peer: string, on: boolean, address?: string) => { if (run && path) setFile(await run.keepPeer(path, peer, on, address)) } }
}

/** Panel "Peers": the node's connections, live (`admin.peers` with `live`), and the peers it keeps connected (PLANUNG OF6). */
export function PeersPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id, node } = useSelectedNode()
	const live = useLive<PeerItem>(id, "admin.peers", [true], peersReducer)
	const own = useOwnPeers()
	const { file, set } = useKept(node)
	const { mine, restart } = useRestart(node)
	const action = useAction()
	if (id === undefined) return <NoNode />
	const peers = live?.items ?? []
	const rows = keptRows(file?.peers, keptStates(node?.status))
	const keep = (peer: string, on: boolean, address?: string) => void action.run(on ? "peers.keepOn" : "peers.keepOff", () => set(peer, on, address))
	/** The switch of a connection; none for this app and programs here, which nobody dials. */
	const keepCell = (p: PeerItem) => {
		const peer = p["peer-id"]
		if (p.address === "local" || peer === own?.pq || peer === own?.classic) return null
		if (!file) return p.keep ? t("peers.kept") : null
		const hint = file.off ? "peers.keepNever" : p.direction === "in" ? "peers.keepIn" : "peers.keepHint"
		return (
			<Tooltip content={t(hint)} relationship="description">
				<Switch checked={file.peers.includes(peer)} disabled={file.off || action.busy} aria-label={t("peers.keep")} data-keep={peer} style={{ marginBlock: -6 }}
					onChange={(_, d) => keep(peer, d.checked, dialedAddress(p))} />
			</Tooltip>
		)
	}
	return (
		<div className={styles.root} data-peers="">
			<div className={styles.row}>
				<LiveBadge status={live?.status} />
				<Caption1 className={styles.hint}>{t("peers.count", { n: peers.length })}</Caption1>
			</div>
			<table className={styles.table}>
				<thead><tr>
					<th className={styles.th}>{t("peers.peer")}</th>
					<th className={styles.th}>{t("peers.way")}</th>
					<th className={styles.th}>{t("peers.keep")}</th>
					<th className={styles.th}>{t("peers.direction")}</th>
					<th className={styles.th}>{t("peers.since")}</th>
					<th className={styles.th}>{t("peers.open")}</th>
				</tr></thead>
				<tbody>
					{peers.map((p) => {
						const way = peerWay(p)
						const over = transportName(p)
						return (
							<tr key={`${p["peer-id"]} ${p.since} ${p.address}`}>
								<td className={styles.td}><IdText id={p["peer-id"]} size={100} peer /></td>
								<td className={styles.td} data-way={way} data-transport={p.transport}>
									{way ? <div>{t("peers.way." + way)}</div> : null}
									{p.address === way || p.address === "local" ? null : <div className={way ? styles.hint : undefined}>{p.address}{over ? ` · ${over}` : null}</div>}
								</td>
								<td className={styles.td}>{keepCell(p)}</td>
								<td className={styles.td}>{t("peers.dir." + p.direction)}</td>
								<td className={styles.td} title={timeText(p.since)}>{sinceText(p.since)}</td>
								<td className={styles.td}>{p["open-calls"]}</td>
							</tr>
						)
					})}
				</tbody>
			</table>
			{rows.length ? (
				<div className={styles.section} data-kept="">
					<Text weight="semibold">{t("center.tile.keep")}</Text>
					<Caption1 className={styles.hint}>{t("peers.keepHint")}</Caption1>
					{rows.map((r) => (
						<div key={r.peer} className={styles.row} data-kept-peer={r.peer} data-state={r.state}>
							<IdText id={r.peer} size={100} peer />
							<Caption1>{t(r.retryInS === undefined ? `peers.state.${r.state}` : "peers.state.retry", { s: r.retryInS ?? 0 })}</Caption1>
							{file?.peers.includes(r.peer) ? <Button size="small" disabled={action.busy} onClick={() => keep(r.peer, false)}>{t("peers.letGo")}</Button> : null}
						</div>
					))}
				</div>
			) : null}
			{file && keptWaits(rows) ? <WaitsBar mine={mine} busy={action.busy} onRestart={() => void action.run("config.restarted", restart)} /> : null}
		</div>
	)
}

/** Extension "Peers": the panel in the bottom dock of the workspace "Network". */
export const peersExtension = defineService({
	friendlyName: "peers",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addPanel({
		key: "peers", title: "peers.title", icon: PeopleRegular, content: PeersPanel, defaultDock: "bottom", order: 10, workspaces: ["network"],
	}),
})
