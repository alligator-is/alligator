import { useEffect, useState } from "react"
import {
	Button, Caption1, Field, Input, makeStyles, Radio, RadioGroup, Switch, Text, tokens, Tooltip,
} from "@fluentui/react-components"
import { AddRegular, BroomRegular, ChevronDownRegular, ChevronRightRegular, DismissRegular, PlayRegular, PlugConnectedRegular, ServerRegular, StopRegular, TicketDiagonalRegular } from "@fluentui/react-icons"
import { createStore, subscribeAll } from "../core/store.ts"
import { nodeRows, samePath, toConnect, toDisconnect, type NodeRow } from "../services/node-rows.ts"
import { lanOf, withLan } from "../services/lan.ts"
import { parseInvitation } from "../services/invite.ts"
import { forget, missing, remember, REMEMBERED_KEY, type Remembered } from "../services/remembered.ts"
import { NewNode, StartForm } from "./run-panels.tsx"
import { useAction } from "./access-panels.tsx"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	NetworkServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, SelectionServiceIdentity, SettingsServiceIdentity, ShellServiceIdentity,
	type INetworkService, type IRunService, type ISelectionService, type ISettingsService, type RunNode, type TargetInput,
} from "../core/identities.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { IdInput, IdText, SecretArea, SecretInput, idLabel, useHideIds } from "./node-view.tsx"
import { NicknameServiceIdentity } from "../core/identities.ts"
import { NODE_JSON, PathInput } from "./path-input.tsx"
import { HelpButton } from "./help-view.tsx"
import { acceptOpen, joinOpen } from "./invites-view.tsx"
import { looksLikeInvite } from "../services/invitations.ts"

const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "10px", padding: "10px" },
	line: { display: "flex", alignItems: "center", gap: "6px", minWidth: 0 },
	grow: { flexGrow: 1, minWidth: 0, display: "flex", flexDirection: "column" },
	dot: { width: "8px", height: "8px", borderRadius: "50%", flexShrink: 0, marginTop: "6px", alignSelf: "flex-start" },
	actions: { display: "flex", flexWrap: "wrap", gap: "6px" },
	ways: { display: "flex", gap: "4px", flexWrap: "wrap", paddingTop: "4px" },
	switches: { display: "flex", flexDirection: "column", alignItems: "flex-start", paddingTop: "4px", marginLeft: "-8px" },
	error: { color: tokens.colorPaletteRedForeground1 },
	inviteBox: {
		display: "flex", flexDirection: "column", gap: "8px", padding: "10px", borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground2,
	},
	inviteActions: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" },
	list: { display: "flex", flexDirection: "column", gap: "2px" },
	item: {
		display: "flex", alignItems: "flex-start", gap: "8px", padding: "6px 8px", borderRadius: tokens.borderRadiusMedium,
		cursor: "pointer", ":hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
	},
	selected: { backgroundColor: tokens.colorNeutralBackground1Selected },
	peer: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: tokens.colorNeutralForeground3 },
	form: { display: "flex", flexDirection: "column", gap: "8px" },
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

/** One row: a node on this computer (state, start/stop) or a connected one elsewhere. */
function NodeItem({ row, selected, onSelect }: { row: NodeRow, selected: boolean, onSelect: () => void }) {
	const selection = useService(SelectionServiceIdentity)
	const chosen = useStore(selection.node)
	// one node reached two ways (here and over the network, with other rights): which one the app uses
	const ways = row.also?.length ? [...(row.conn ? [row.conn] : []), ...row.also] : []
	const styles = useStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const action = useAction()
	const settings = useOptionalService(SettingsServiceIdentity)
	const autostart = useStore(run.autostartNodes).some((a) => row.run && samePath(a.path, row.run.path))
	const r = row.run
	const active = r?.state === "running" || r?.state === "starting"
	const peer = r?.peer ?? row.conn?.peer
	const problem = row.conn?.problem !== undefined
	return (
		<div role="option" aria-selected={selected} data-node={row.key}
			className={`${styles.item} ${selected ? styles.selected : ""}`} onClick={onSelect}>
			<span className={styles.dot} style={{ backgroundColor: r ? (r.state === "running" ? (problem ? tokens.colorPaletteYellowBorderActive : tokens.colorPaletteGreenBorderActive) : r.state === "failed" ? tokens.colorPaletteRedBorderActive : r.state === "starting" ? tokens.colorPaletteYellowBorderActive : tokens.colorNeutralStroke1) : (problem ? tokens.colorPaletteYellowBorderActive : tokens.colorPaletteGreenBorderActive) }} />
			<div className={styles.grow}>
				<div className={styles.line}>
					<Text weight="semibold" truncate wrap={false}>{row.name || (peer ? <IdText id={peer} keep={6} peer /> : "?")}</Text>
					<Caption1 className={styles.hint}>{r ? t(`run.state.${r.state}`) : t("nodes.remote")}</Caption1>
				</div>
				{row.name && peer ? <Caption1 className={styles.peer}><IdText id={peer} keep={6} peer /></Caption1> : null}
				{r?.error ? <Caption1 className={styles.error}>{t(`error.${r.error.code}`, r.error.params)}</Caption1> : null}
				{ways.length > 0 ? (
					<div className={styles.ways} title={t("nodes.waysHint")}>
						{ways.map((c) => (
							<span key={c.id} style={{ display: "inline-flex", alignItems: "center" }}>
								<Button size="small" shape="circular" appearance={selected && chosen === c.id ? "primary" : "outline"} data-way-kind={c.kind}
									onClick={(e) => { e.stopPropagation(); onSelect(); selection.node.set(c.id) }}>
									{t(c.kind === "local" ? "nodes.way.local" : "nodes.way.network")}
								</Button>
								{c.kind !== "local" ? (
									// this way only: forgotten and closed (the node itself keeps running)
									<Tooltip content={t("nodes.disconnect")} relationship="label">
										<Button size="small" appearance="subtle" icon={<DismissRegular />} onClick={(e) => {
											e.stopPropagation()
											settings?.set(REMEMBERED_KEY, forget(settings.get<Remembered[]>(REMEMBERED_KEY, []), c))
											void network.disconnect(c.id).catch(() => { })
										}} />
									</Tooltip>
								) : null}
							</span>
						))}
					</div>
				) : null}
				{selected && r ? (
					<div className={styles.switches} onClick={(e) => e.stopPropagation()}>
						<Switch checked={autostart} label={t("run.autostart")}
							onChange={(_, d) => void run.setNodeAutostart({ path: r.path, engine: r.engine, program: r.program ?? undefined, modules: r.modules }, d.checked).catch(() => {})} />
						<LanSwitch node={r} />
					</div>
				) : null}
			</div>
			{r ? (active ? (
				<Tooltip content={t("run.stop")} relationship="label">
					<Button size="small" appearance="subtle" icon={<StopRegular />} disabled={action.busy}
						onClick={(e) => { e.stopPropagation(); void action.run("run.stopped", () => run.stop(r.id)) }} />
				</Tooltip>
			) : (
				<Tooltip content={t("run.restart")} relationship="label">
					<Button size="small" appearance="subtle" icon={<PlayRegular />} disabled={action.busy}
						onClick={(e) => { e.stopPropagation(); void action.run("run.started", () => run.start({ path: r.path, engine: r.engine, program: r.program ?? undefined, modules: r.modules })) }} />
				</Tooltip>
			)) : (
				<Tooltip content={t("nodes.disconnect")} relationship="label">
					<Button size="small" appearance="subtle" icon={<DismissRegular />} onClick={(e) => {
						e.stopPropagation()
						// the row and the same node reached another way (one row, see nodeRows)
						for (const c of [row.conn!, ...(row.also ?? [])]) {
							settings?.set(REMEMBERED_KEY, forget(settings.get<Remembered[]>(REMEMBERED_KEY, []), c))
							void network.disconnect(c.id).catch(() => { })
						}
					}} />
				</Tooltip>
			)}
		</div>
	)
}

/**
 * Switch "reachable for other devices in the local network": rewrites listen and `mdns` in the node's
 * `node.json` and starts a running node again so it takes effect (the app reconnects it by itself).
 */
function LanSwitch({ node }: { node: RunNode }) {
	const t = useText()
	const run = useService(RunServiceIdentity)
	const action = useAction()
	const [on, setOn] = useState<boolean>()
	useEffect(() => {
		void run.readConfig(node.path, true).then((text) => setOn(lanOf(JSON.parse(text) as Record<string, unknown>)), () => setOn(undefined))
	}, [run, node.path])
	const change = (next: boolean) => void action.run(next ? "lan.on" : "lan.off", async () => {
		const config = JSON.parse(await run.readConfig(node.path)) as Record<string, unknown>
		await run.writeConfig(node.path, JSON.stringify(withLan(config, next), null, "\t") + "\n")
		setOn(next)
		if (node.state === "running" || node.state === "starting") {
			await run.stop(node.id)
			await run.start({ path: node.path, engine: node.engine, program: node.program ?? undefined, modules: node.modules })
		}
	})
	if (on === undefined) return null
	return (
		<Tooltip content={t("lan.hint")} relationship="description">
			<Switch checked={on} disabled={action.busy} label={t("lan.label")} onChange={(_, d) => change(d.checked)} />
		</Tooltip>
	)
}

/** Form "Connect a device": a ticket (or peer and address), app key and tokens; or a `node.json` here. */
function ConnectDevice({ onDone }: { onDone: () => void }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const [form, setFormState] = useState<ConnectForm>(() => ({ ...EMPTY_FORM, kind: "network", ...settings?.get<Partial<ConnectForm>>(FORM_KEY, {}) }))
	const [busy, setBusy] = useState(false)
	const [more, setMore] = useState(false)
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
			settings?.set(REMEMBERED_KEY, remember(settings.get<Remembered[]>(REMEMBERED_KEY, []), target, node.peer))
			selection.node.set(node.id)
			notifications?.notify({ intent: "success", title: t("nodes.connected", { peer: hidden || nicknames?.names.get()[node.peer] ? idLabel(node.peer, hidden, nicknames?.names.get()) : shortPeer(node.peer) }) })
			onDone()
		} catch {
			// reported by the network service
		} finally {
			setBusy(false)
		}
	}
	const [invite, setInvite] = useState("")
	const parsed = parseInvitation(invite)
	const pasteInvite = (text: string) => {
		setInvite(text)
		const inv = parseInvitation(text)
		if (inv.ticket) setForm({ kind: "network", ticket: inv.ticket, tokens: inv.tokens.join("\n"), ...(inv.appKey !== undefined ? { appKey: inv.appKey } : {}) })
	}
	const found = [
		form.kind === "network" && form.ticket.trim() ? t("nodes.part.ticket") : "",
		form.kind === "network" && form.tokens.trim() ? t("nodes.part.tokens") : "",
		form.kind === "network" && form.appKey.trim() ? t("nodes.part.appKey") : "",
	].filter(Boolean)
	const missingKey = form.kind === "network" && !!form.ticket.trim() && !form.appKey.trim()
	// a new invitation ali1… is accepted by an own node, not by the app (PLANUNG 68.6)
	const newInvite = looksLikeInvite(invite)
	return (
		<div className={styles.form} data-connect-device="">
			<div className={styles.inviteBox}>
				<Caption1>{t("nodes.inviteNew")}</Caption1>
				<div className={styles.inviteActions}>
					<Button appearance="primary" icon={<TicketDiagonalRegular />} onClick={() => acceptOpen.set({})}>{t("accept.title")}</Button>
					<Button onClick={() => joinOpen.set({})}>{t("join.title")}</Button>
					<HelpButton guide="connect" />
				</div>
			</div>
			<Button appearance="transparent" size="small" style={{ alignSelf: "flex-start", padding: 0 }} icon={more || missingKey ? <ChevronDownRegular /> : <ChevronRightRegular />} onClick={() => setMore(!more)}>{t("wizard.advanced")}</Button>
			{more || missingKey ? <>
				<Field label={t("nodes.invitation")} hint={<>{t("nodes.invitationHint")} <HelpButton guide="manual" /></>}
					validationState={invite.trim() && !parsed.ticket && !newInvite ? "error" : undefined}
					validationMessage={invite.trim() && !parsed.ticket && !newInvite ? t("nodes.notInvitation") : undefined}>
					<SecretArea value={invite} rows={3} label={t("nodes.invitation")} placeholder={t("nodes.invitationPlaceholder")} onChange={pasteInvite} />
				</Field>
				{newInvite ? (
					<div className={styles.inviteActions}>
						<Caption1 className={styles.hint}>{t("nodes.isNewInvite")}</Caption1>
						<Button size="small" icon={<TicketDiagonalRegular />} onClick={() => acceptOpen.set({ text: invite.trim() })}>{t("accept.title")}</Button>
					</div>
				) : null}
				{found.length > 0 ? (
					<Caption1 className={styles.hint}>
						{t("nodes.found", { parts: found.join(" · ") })}{missingKey ? ` ${t("nodes.missingKey")}` : ""}
					</Caption1>
				) : null}
				<Field label={t("nodes.ticket")}>
					<SecretInput value={form.ticket} onChange={(_, d) => setForm({ kind: "network", ticket: d.value })} />
				</Field>
				<Field label={t("nodes.appKey")} hint={t("nodes.appKeyHint")}>
					<SecretInput value={form.appKey} onChange={(_, d) => setForm({ kind: "network", appKey: d.value })} />
				</Field>
				<Field label={t("nodes.tokens")} hint={t("nodes.tokensHint")}>
					<SecretArea value={form.tokens} label={t("nodes.tokens")} onChange={(v) => setForm({ kind: "network", tokens: v })} />
				</Field>
				<Caption1 className={styles.hint}>{t("nodes.orPeer")}</Caption1>
				<Field label={t("nodes.peer")}>
					<IdInput value={form.peer} onChange={(_, d) => setForm({ kind: "network", peer: d.value })} />
				</Field>
				<Field label={t("nodes.addr")}>
					<Input value={form.addr} placeholder="127.0.0.1:4100" onChange={(_, d) => setForm({ kind: "network", addr: d.value })} />
				</Field>
				<Field label={t("nodes.profile")}>
					<RadioGroup layout="horizontal" value={form.profile} onChange={(_, d) => setForm({ profile: d.value as ConnectForm["profile"] })}>
						<Radio value="pq" label={t("wizard.profilePq")} />
						<Radio value="classic" label={t("wizard.profileClassic")} />
					</RadioGroup>
				</Field>
				<Field label={t("nodes.local")} hint={t("nodes.localHint")}>
					<PathInput kind="open" filter={NODE_JSON} value={form.node} placeholder={"C:\\…\\node.json"} onChange={(_, d) => setForm({ kind: d.value.trim() ? "local" : "network", node: d.value })} onPick={(p) => setForm({ kind: "local", node: p })} />
				</Field>
				<div>
					<Button appearance="primary" icon={<PlugConnectedRegular />} disabled={!target || busy} onClick={() => void connect()}>
						{t("nodes.connect")}
					</Button>
				</div>
			</> : null}
		</div>
	)
}

type Pane = "start" | "new" | "connect" | undefined
/** Opens one of the forms below the list (from the overview's big buttons too). */
export const nodesPane = createStore<Pane>(undefined)

/**
 * Panel "Nodes": the one list of nodes - started on this computer and connected ones - with start and
 * stop, and below it the forms to start one, create one or connect a device.
 */
export function NodesPanel() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const run = useOptionalService(RunServiceIdentity)
	const conns = useStore(network.nodes)
	const started = useStore(run?.nodes ?? EMPTY_RUN)
	const selectedConn = useStore(selection.node)
	const selectedRun = useStore(run?.selected ?? NO_RUN)
	const pane = useStore(nodesPane)
	useEffect(() => void run?.refresh().catch(() => {}), [run])
	const rows = nodeRows(started, conns)
	const isSelected = (row: NodeRow) => row.run ? row.run.id === selectedRun : row.conn?.id === selectedConn || !!row.also?.some((c) => c.id === selectedConn)
	const select = (row: NodeRow) => {
		if (row.run) {
			run?.selected.set(row.run.id)
			run?.configPath.set(row.run.path)
		}
		selection.node.set(row.conn?.id)
	}
	const toggle = (p: Pane) => nodesPane.set(pane === p ? undefined : p)
	const ended = started.some((n) => n.state !== "running" && n.state !== "starting")
	return (
		<div className={styles.root}>
			<div className={styles.line}>
				<Text weight="semibold" className={styles.grow}>{t("nodes.listTitle")}</Text>
				{ended && run ? (
					<Tooltip content={t("run.forget")} relationship="label">
						<Button size="small" appearance="subtle" icon={<BroomRegular />} onClick={() => void run.forget()} />
					</Tooltip>
				) : null}
			</div>
			{rows.length === 0
				? <Caption1 className={styles.hint}>{t("nodes.empty")}</Caption1>
				: (
					<div className={styles.list} role="listbox" aria-label={t("nodes.title")}>
						{rows.map((row) => <NodeItem key={row.key} row={row} selected={isSelected(row)} onSelect={() => select(row)} />)}
					</div>
				)}
			<div className={styles.actions}>
				{run ? <Button size="small" appearance={pane === "start" ? "primary" : "secondary"} icon={<PlayRegular />} onClick={() => toggle("start")}>{t("nodes.startOne")}</Button> : null}
				{run ? <Button size="small" appearance={pane === "new" ? "primary" : "secondary"} icon={<AddRegular />} onClick={() => toggle("new")}>{t("nodes.newOne")}</Button> : null}
				<Button size="small" appearance={pane === "connect" ? "primary" : "secondary"} icon={<PlugConnectedRegular />} onClick={() => toggle("connect")}>{t("nodes.connectDevice")}</Button>
			</div>
			{pane === "start" ? <StartForm onStarted={() => nodesPane.set(undefined)} /> : null}
			{pane === "new" ? <NewNode onCreated={(p, node) => { run?.configPath.set(p); if (node) run?.selected.set(node.id); nodesPane.set(undefined) }} /> : null}
			{pane === "connect" ? <ConnectDevice onDone={() => nodesPane.set(undefined)} /> : null}
		</div>
	)
}

const EMPTY_RUN = createStore<RunNode[]>([])
const NO_RUN = createStore<number | undefined>(undefined)

/** Tries to connect a node started here (the last one with an error message). */
const RETRIES = 5

/**
 * Connects nodes the app started as soon as they run (local transport), and closes the connection when
 * such a node stops. Each started node is tried a few times (it may not take a connection right after
 * starting); only the last failure is reported, without a toast loop.
 */
export function autoConnect(run: IRunService, network: INetworkService, selection?: ISelectionService): IDisposable {
	const tried = new Set<number>()
	// a node that has just started may not take the first connection yet: a few more tries, quiet but the last
	const attempts = new Map<number, number>()
	const timers = new Set<ReturnType<typeof setTimeout>>()
	let busy = false
	const check = () => {
		if (busy) return
		const due = toConnect(run.nodes.get(), network.nodes.get(), tried)
		const gone = toDisconnect(run.nodes.get(), network.nodes.get())
		if (due.length === 0 && gone.length === 0) return
		busy = true
		void (async () => {
			for (const r of due) {
				tried.add(r.id)
				const n = (attempts.get(r.id) ?? 0) + 1
				attempts.set(r.id, n)
				try {
					const node = await network.connect({ kind: "local", node: r.path }, n < RETRIES)
					if (selection && selection.node.get() === undefined) selection.node.set(node.id)
				} catch {
					// the last try is reported by the network service
					if (n < RETRIES) {
						const timer = setTimeout(() => { timers.delete(timer); tried.delete(r.id); check() }, 700 * n)
						timers.add(timer)
					}
				}
			}
			for (const c of gone) await network.disconnect(c.id).catch(() => { })
		})().finally(() => {
			busy = false
			check()
		})
	}
	const off = subscribeAll([run.nodes, network.nodes], check)
	check()
	return { dispose: () => { off(); timers.forEach(clearTimeout) } }
}

/** Makes the kept connections again, one after the other, without error messages (a node may be off). */
export async function reconnect(network: INetworkService, settings: ISettingsService): Promise<void> {
	for (const r of missing(settings.get<Remembered[]>(REMEMBERED_KEY, []), network.nodes.get())) {
		await network.connect(r.target, true).catch(() => { })
	}
}

/** Extension "Nodes": the panel in the left dock, and started nodes connected by themselves. */
export const nodesExtension = defineService({
	friendlyName: "nodes",
	consumes: [ShellServiceIdentity, NetworkServiceIdentity],
	optional: [RunServiceIdentity, SelectionServiceIdentity, SettingsServiceIdentity],
	factory: (shell, network, run, selection, settings) => {
		if (settings) void reconnect(network, settings).then(() => {
			const first = network.nodes.get()[0]
			if (selection && selection.node.get() === undefined && first) selection.node.set(first.id)
		})
		const panel = shell.addPanel({
			key: "nodes", title: "nodes.title", icon: ServerRegular, content: NodesPanel, defaultDock: "left", order: 0, keepMounted: true, workspaces: ["network"],
		})
		const auto = run ? autoConnect(run, network, selection) : undefined
		return { dispose: () => { panel.dispose(); auto?.dispose() } }
	},
})
