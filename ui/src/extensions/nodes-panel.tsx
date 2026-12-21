import { useState } from "react"
import {
	Button, Caption1, Field, Input, makeStyles, Radio, RadioGroup, Tab, TabList, Textarea, tokens, Tooltip,
} from "@fluentui/react-components"
import { ArrowSyncRegular, DismissRegular, PlugConnectedRegular, ServerRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import {
	NetworkServiceIdentity, NotificationServiceIdentity, SelectionServiceIdentity, SettingsServiceIdentity, ShellServiceIdentity,
	type INetworkService, type ISelectionService, type TargetInput,
} from "../core/identities.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { IdInput, IdText, SecretArea, SecretInput, idLabel, useHideIds } from "./node-view.tsx"
import { NicknameServiceIdentity } from "../core/identities.ts"
import { NODE_JSON, PathInput } from "./path-input.tsx"

const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "12px", padding: "10px" },
	list: { display: "flex", flexDirection: "column", gap: "2px" },
	item: {
		display: "flex", alignItems: "center", gap: "6px", padding: "6px 8px", borderRadius: tokens.borderRadiusMedium,
		cursor: "pointer", ":hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
	},
	selected: { backgroundColor: tokens.colorNeutralBackground1Selected },
	peer: { flexGrow: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: tokens.fontFamilyMonospace },
	form: { display: "flex", flexDirection: "column", gap: "8px", paddingTop: "8px", borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
	hint: { color: tokens.colorNeutralForeground3 },
})

/** Short form of a peer ID for lists. */
export function shortPeer(peer: string): string {
	return peer.length > 20 ? `${peer.slice(0, 10)}…${peer.slice(-6)}` : peer
}

/** The connect form's values as a target; `undefined` while something required is missing. */
export function targetOf(form: ConnectForm): TargetInput | undefined {
	if (form.kind === "local") return form.node.trim() ? { kind: "local", node: form.node.trim() } : undefined
	const tokens = form.tokens.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
	const base = { kind: "network" as const, appKey: form.appKey.trim(), profile: form.profile, tokens }
	if (!base.appKey) return undefined
	if (form.ticket.trim()) return { ...base, ticket: form.ticket.trim() }
	if (form.peer.trim() && form.addr.trim()) return { ...base, peer: form.peer.trim(), addr: form.addr.trim() }
	return undefined
}

/** What the connect form holds (remembered in the settings, without anything secret). */
export type ConnectForm = {
	kind: "local" | "network"
	node: string
	ticket: string
	peer: string
	addr: string
	appKey: string
	profile: "classic" | "pq"
	tokens: string
}
const EMPTY_FORM: ConnectForm = { kind: "local", node: "", ticket: "", peer: "", addr: "", appKey: "", profile: "pq", tokens: "" }
const FORM_KEY = "nodes.form"

function NodeList({ network, selection }: { network: INetworkService, selection: ISelectionService }) {
	const styles = useStyles()
	const t = useText()
	const nodes = useStore(network.nodes)
	const selected = useStore(selection.node)
	if (nodes.length === 0) return <Caption1 className={styles.hint}>{t("nodes.empty")}</Caption1>
	return (
		<div className={styles.list} role="listbox" aria-label={t("nodes.title")}>
			{nodes.map((node) => (
				<div key={node.id} role="option" aria-selected={node.id === selected}
					className={`${styles.item} ${node.id === selected ? styles.selected : ""}`}
					onClick={() => selection.node.set(node.id)}>
					<ServerRegular />
					<span className={styles.peer}><IdText id={node.peer} keep={6} peer /></span>
					<Caption1>{t("nodes.kind." + node.kind)}</Caption1>
					<Tooltip content={t("nodes.refresh")} relationship="label">
						<Button size="small" appearance="subtle" icon={<ArrowSyncRegular />} onClick={(e) => { e.stopPropagation(); void network.refresh(node.id).catch(() => { }) }} />
					</Tooltip>
					<Tooltip content={t("nodes.disconnect")} relationship="label">
						<Button size="small" appearance="subtle" icon={<DismissRegular />} onClick={(e) => { e.stopPropagation(); void network.disconnect(node.id).catch(() => { }) }} />
					</Tooltip>
				</div>
			))}
		</div>
	)
}

/** Panel "Nodes": connected nodes and the form to connect one more. */
export function NodesPanel() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const [form, setFormState] = useState<ConnectForm>(() => ({ ...EMPTY_FORM, ...settings?.get<Partial<ConnectForm>>(FORM_KEY, {}) }))
	const [busy, setBusy] = useState(false)
	const setForm = (patch: Partial<ConnectForm>) => setFormState((f) => {
		const next = { ...f, ...patch }
		settings?.set(FORM_KEY, next)
		return next
	})
	const target = targetOf(form)
	const hidden = useHideIds()
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const connect = async () => {
		if (!target) return
		setBusy(true)
		try {
			const node = await network.connect(target)
			selection.node.set(node.id)
			notifications?.notify({ intent: "success", title: t("nodes.connected", { peer: hidden || nicknames?.names.get()[node.peer] ? idLabel(node.peer, hidden, nicknames?.names.get()) : shortPeer(node.peer) }) })
		} catch {
			// reported by the network service
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className={styles.root}>
			<NodeList network={network} selection={selection} />
			<div className={styles.form}>
				<TabList size="small" selectedValue={form.kind} onTabSelect={(_, d) => setForm({ kind: d.value as ConnectForm["kind"] })}>
					<Tab value="local">{t("nodes.local")}</Tab>
					<Tab value="network">{t("nodes.network")}</Tab>
				</TabList>
				{form.kind === "local" ? (
					<Field label={t("nodes.nodeJson")}>
						<PathInput kind="open" filter={NODE_JSON} value={form.node} placeholder={"C:\\…\\node.json"} onChange={(_, d) => setForm({ node: d.value })} onPick={(p) => setForm({ node: p })} />
					</Field>
				) : <>
					<Field label={t("nodes.ticket")}>
						<SecretInput value={form.ticket} onChange={(_, d) => setForm({ ticket: d.value })} />
					</Field>
					<Caption1 className={styles.hint}>{t("nodes.orPeer")}</Caption1>
					<Field label={t("nodes.peer")}>
						<IdInput value={form.peer} onChange={(_, d) => setForm({ peer: d.value })} />
					</Field>
					<Field label={t("nodes.addr")}>
						<Input value={form.addr} placeholder="127.0.0.1:4100" onChange={(_, d) => setForm({ addr: d.value })} />
					</Field>
					<Field label={t("nodes.profile")}>
						<RadioGroup layout="horizontal" value={form.profile} onChange={(_, d) => setForm({ profile: d.value as ConnectForm["profile"] })}>
							<Radio value="pq" label="pq" />
							<Radio value="classic" label="classic" />
						</RadioGroup>
					</Field>
					<Field label={t("nodes.appKey")} required>
						<SecretInput value={form.appKey} onChange={(_, d) => setForm({ appKey: d.value })} />
					</Field>
					<Field label={t("nodes.tokens")}>
						<SecretArea value={form.tokens} label={t("nodes.tokens")} onChange={(v) => setForm({ tokens: v })} />
					</Field>
				</>}
				<Button appearance="primary" icon={<PlugConnectedRegular />} disabled={!target || busy} onClick={() => void connect()}>
					{t("nodes.connect")}
				</Button>
			</div>
		</div>
	)
}

/** Extension "Nodes": the panel in the left dock. */
export const nodesExtension = defineService({
	friendlyName: "nodes",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addPanel({
		key: "nodes", title: "nodes.title", icon: ServerRegular, content: NodesPanel, defaultDock: "left", order: 0, keepMounted: true,
	}),
})
