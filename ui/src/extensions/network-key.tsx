/**
 * The network key and the own devices in the area "Access" (SPEC 2.6, 2; PLANUNG GS.7): since when the key
 * applies and who renews it, renew it, exclude somebody and admit again; report an own device lost; and
 * the question when revoking whether the device goes out of the network, too. The node does it (`admin.key.*`,
 * `admin.invites.devices` and `.lost`); in a network with a master key the Rust part of the app signs with that
 * one and a node on this computer passes it on. No key ever comes to the UI.
 */
import { useEffect, useState, type ReactNode } from "react"
import {
	Badge, Body1, Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, makeStyles,
	mergeClasses, Text, tokens,
} from "@fluentui/react-components"
import { ArrowSyncRegular, KeyMultipleRegular, PhoneDismissRegular, PhoneLaptopRegular, ProhibitedRegular } from "@fluentui/react-icons"
import {
	I18nServiceIdentity, NetworkServiceIdentity, NicknameServiceIdentity, NotificationServiceIdentity, SigningServiceIdentity,
	type INetworkService, type ISigningService, type NodeEntry,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { rootInfos } from "../services/admin-forms.ts"
import { peerArg } from "../services/invitations.ts"
import { invites } from "../services/invite-watch.ts"
import { deviceRows, excluded, isPeerId, keyLines, renewArg, renewed, type DeviceInfo, type KeyStatus } from "../services/network-key.ts"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { ConfirmButton, IdText, idLabel, timeText, useHideIds } from "./node-view.tsx"
import { HelpButton } from "./help-view.tsx"
import { useSigner } from "./signer.tsx"

const useStyles = makeStyles({
	form: { display: "flex", flexDirection: "column", gap: "14px" },
	section: { display: "flex", flexDirection: "column", gap: "6px" },
	row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: 0 },
	hint: { color: tokens.colorNeutralForeground3 },
	dim: { opacity: 0.6 },
	card: {
		display: "flex", flexDirection: "column", borderRadius: tokens.borderRadiusXLarge, border: `1px solid ${tokens.colorNeutralStroke2}`,
		backgroundColor: tokens.colorNeutralBackground1, padding: "4px 16px",
	},
	item: { display: "flex", flexDirection: "column", gap: "4px", padding: "10px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, ":last-child": { borderBottom: "none" } },
})

const NO_NAMES = createStore<Record<string, string>>({})
/** Counts the changes: what shows the key or the devices loads them again. */
const changes = createStore(0)
const changed = () => changes.set(changes.get() + 1)

/** Other devices of somebody just excluded that are still in the network: whether they go too is a question of its own. */
const more = createStore<{ node: NodeEntry, peers: string[], later: boolean } | undefined>(undefined)

/** Takes the answer of `admin.key.renew`: from when the new key applies, and what else there is to ask. */
function heard(node: NodeEntry, r: unknown): number | null {
	const { from, also } = renewed(r)
	// the question of before closes first
	if (also.length > 0) setTimeout(() => more.set({ node, peers: also, later: from === null }), 0)
	return from
}

/** The answer of a method without arguments, again every 10 s and after a change; `undefined` while there is none. */
function useAnswer<T>(node: NodeEntry, method: string, wanted = true): T | undefined {
	const network = useService(NetworkServiceIdentity)
	const n = useStore(changes)
	const [value, setValue] = useState<T>()
	const can = wanted && invites(node, method)
	useEffect(() => {
		if (!can) return
		let live = true
		const load = () => void network.call(node.id, method, []).then((v) => { if (live) setValue(v as T) }, () => { if (live) setValue(undefined) })
		load()
		const timer = setInterval(load, 10_000)
		return () => { live = false; clearInterval(timer) }
	}, [network, node.id, method, can, n])
	return can ? value : undefined
}

/** `admin.key.status` of a node; `undefined` for one that does not know it (before SPEC 0.156). */
export const useKeyStatus = (node: NodeEntry): KeyStatus | undefined => useAnswer<KeyStatus>(node, "admin.key.status")

/** Calls a method that changes something and says how it went. */
function useAct(node: NodeEntry) {
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const t = useText()
	return async (method: string, args: unknown[], failed: string, done: (r: unknown) => string): Promise<boolean> => {
		try {
			const r = await network.call(node.id, method, args)
			notifications?.notify({ intent: "success", title: done(r) })
			return true
		} catch (e) {
			notifications?.notify({ intent: "error", title: t(failed), body: errorText(e, i18n) })
			return false
		} finally {
			changed()
		}
	}
}

/** How this app can renew the key at a node: the node does it itself, or a master key the app knows signs for a node on this computer. */
type Renewer = { can: boolean, renew: (o: { fast?: boolean, out?: string[], back?: string[] }, done: (from: number | null) => string) => Promise<unknown>, dialog?: ReactNode }

function useRenewer(node: NodeEntry, status: KeyStatus | undefined): Renewer {
	const signing = useService(SigningServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const known = useStore(signing.knownRoots)
	const signer = useSigner()
	const act = useAct(node)
	const bySigning = status?.role === "right" && node.kind === "local"
	const roots = useAnswer<unknown>(node, "admin.roots.info", bySigning)
	if (status?.role === "leads") {
		// exclusions are collected: at most one new key in 7 days
		return {
			can: true,
			renew: (o, done) => act("admin.key.renew", [renewArg({ ...o, later: !!(o.out ?? o.back) })], "netkey.failed", (r) => done(heard(node, r))),
		}
	}
	const rootId = bySigning ? rootInfos(roots).find((r) => !r.scope && known.includes(r.id))?.id : undefined
	return {
		can: rootId !== undefined,
		// the node on this computer takes the renewal from its folder and passes it on
		renew: async (o, done) => signer.withRoot((root) => void signing.renewKey(root.path, node.to, o).then(({ from }) => {
			notifications?.notify({ intent: "success", title: done(from) })
			// the node looks every 10 s
			setTimeout(changed, 11_000)
		}, () => {}), rootId),
		dialog: signer.dialog,
	}
}

/** Excludes a peer with the next key: at once, or together with others if the last one is younger than 7 days. */
export function useExclude(node: NodeEntry): (peer: string) => Promise<boolean> {
	const act = useAct(node)
	const done = useExcluded()
	return (peer) => act("admin.key.renew", [renewArg({ later: true, out: [peer] })], "netkey.failed", (r) => done(heard(node, r)))
}

/** What to say after excluding: from when the new key applies, or that it waits for the next one. */
function useExcluded(): (from: number | null) => string {
	const t = useText()
	return (from) => from === null ? t("netkey.excludedLater") : t("netkey.excludedDone", { time: timeText(from) })
}

/**
 * After revoking a right with the master key at `root`: excludes the holder at the first of these nodes that
 * renews the key itself, or with this master key through a node on this computer. The others hear of it from
 * there. False if neither is possible.
 */
export async function excludeAt(network: INetworkService, signing: ISigningService, root: string, nodes: NodeEntry[], peer: string): Promise<boolean> {
	const roles = await Promise.all(nodes.map((n) => network.call(n.id, "admin.key.status", []).then((s) => (s as KeyStatus).role, () => undefined)))
	const [leads, local] = [nodes.find((_, i) => roles[i] === "leads"), nodes.find((n, i) => roles[i] === "right" && n.kind === "local")]
	try {
		if (leads) heard(leads, await network.call(leads.id, "admin.key.renew", [renewArg({ later: true, out: [peer] })]))
		else if (local) await signing.renewKey(root, local.to, { out: [peer] })
		else return false
	} catch {
		return false
	}
	changed()
	return true
}

function Ask({ title, action, disabled, onDo, onClose, children }: {
	title: string, action: string, disabled?: boolean, onDo: () => Promise<unknown> | unknown, onClose: () => void, children: ReactNode,
}) {
	const styles = useStyles()
	const t = useText()
	const [busy, setBusy] = useState(false)
	// what was typed stays if it failed
	const go = async () => { setBusy(true); if (await onDo() === false) setBusy(false); else onClose() }
	return (
		<Dialog open onOpenChange={(_, d) => { if (!d.open && !busy) onClose() }}>
			<DialogSurface style={{ maxWidth: 520 }}>
				<DialogBody>
					<DialogTitle>{title}</DialogTitle>
					<DialogContent className={styles.form}>{children}</DialogContent>
					<DialogActions>
						<Button disabled={busy} onClick={onClose}>{t("signing.cancel")}</Button>
						<Button appearance="primary" disabled={busy || disabled} onClick={() => void go()} data-netkey-do="">{action}</Button>
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

/** Revoking the rights of a device: out of the network, too? Only where the node renews the key itself. */
export function RevokeDialog({ name, preset = true, onRevoke, onClose }: {
	name: string, preset?: boolean, onRevoke: (exclude: boolean) => Promise<unknown> | unknown, onClose: () => void,
}) {
	const styles = useStyles()
	const t = useText()
	const [exclude, setExclude] = useState(preset)
	return (
		<Ask title={t("netkey.revokeTitle", { name })} action={t("inv.revoke")} onDo={() => onRevoke(exclude)} onClose={onClose}>
			<Body1>{t("netkey.revokeHint")}</Body1>
			<div>
				<Checkbox checked={exclude} label={t("netkey.exclude")} onChange={(_, d) => setExclude(d.checked === true)} data-netkey-exclude="" />
				<Caption1 className={styles.hint} block style={{ paddingLeft: 32 }}>{t("netkey.excludeHint")}</Caption1>
			</div>
		</Ask>
	)
}

function RenewDialog({ by, onClose }: { by: Renewer, onClose: () => void }) {
	const styles = useStyles()
	const t = useText()
	const [fast, setFast] = useState(false)
	const renew = () => by.renew({ fast }, (from) => t("netkey.renewed", { time: timeText(from ?? 0) }))
	return (
		<Ask title={t("netkey.renewTitle")} action={t("netkey.renew")} onDo={renew} onClose={onClose}>
			<Body1>{t("netkey.renewHint")}</Body1>
			<div>
				<Checkbox checked={fast} label={t("netkey.fast")} onChange={(_, d) => setFast(d.checked === true)} />
				<Caption1 className={styles.hint} block style={{ paddingLeft: 32 }}>{t("netkey.fastHint")}</Caption1>
			</div>
		</Ask>
	)
}

function ExcludeDialog({ by, onClose }: { by: Renewer, onClose: () => void }) {
	const t = useText()
	const done = useExcluded()
	const [peer, setPeer] = useState("")
	const id = peer.trim()
	const known = isPeerId(id)
	return (
		<Ask title={t("netkey.excludeTitle")} action={t("netkey.excludeDo")} disabled={!known} onDo={() => by.renew({ out: [id] }, done)} onClose={onClose}>
			<Body1>{t("netkey.excludeText")}</Body1>
			<Field label={t("netkey.peer")} {...(id && !known ? { validationMessage: t("netkey.peerWrong") } : {})}>
				<Input value={peer} onChange={(_, d) => setPeer(d.value)} data-netkey-peer="" />
			</Field>
		</Ask>
	)
}

/** An exclusion names one device: whether the others of the same person go too. */
function MoreDialog({ node, peers, later }: { node: NodeEntry, peers: string[], later: boolean }) {
	const styles = useStyles()
	const t = useText()
	const act = useAct(node)
	const done = useExcluded()
	// not later than the first one: they get every key until then
	const exclude = () => act("admin.key.renew", [renewArg({ later, out: peers })], "netkey.failed", (r) => done(heard(node, r)))
	return (
		<Ask title={t("netkey.moreTitle")} action={t("netkey.moreDo")} onDo={exclude} onClose={() => more.set(undefined)}>
			<Body1>{t("netkey.moreHint")}</Body1>
			<div className={styles.section} data-netkey-more="">{peers.map((p) => <IdText key={p} id={p} peer size={300} />)}</div>
		</Ask>
	)
}

function PeerLine({ peer, text, action, onDo }: { peer: string, text: string, action?: string, onDo: () => void }) {
	const styles = useStyles()
	return (
		<div className={styles.row} data-netkey-out={peer}>
			<IdText id={peer} peer size={200} />
			<Caption1 className={mergeClasses(styles.hint, styles.grow)}>{text}</Caption1>
			{action ? <ConfirmButton size="small" onConfirm={onDo}>{action}</ConfirmButton> : null}
		</div>
	)
}

function NodeKey({ node, title }: { node: NodeEntry, title?: string }) {
	const styles = useStyles()
	const t = useText()
	const status = useKeyStatus(node)
	const by = useRenewer(node, status)
	const [open, setOpen] = useState<"renew" | "exclude">()
	if (!status) return null
	const { known, others } = excluded(status)
	const back = (peer: string, waits: boolean) => void by.renew({ back: [peer] }, () => t(waits ? "netkey.kept" : "netkey.backDone"))
	return (
		<div className={styles.section} data-netkey={status.role}>
			{title ? <Caption1 className={styles.hint}>{title}</Caption1> : null}
			<div className={styles.card}>
				<div className={styles.item}>
					<div className={styles.row}>
						<KeyMultipleRegular />
						<Text className={styles.grow}>{t(by.can && status.role === "right" ? "netkey.role.root" : `netkey.role.${status.role}`)}</Text>
						{by.can ? <Button size="small" icon={<ProhibitedRegular />} onClick={() => setOpen("exclude")}>{t("netkey.excludeOpen")}</Button> : null}
						{by.can ? <Button size="small" icon={<ArrowSyncRegular />} onClick={() => setOpen("renew")} data-netkey-renew="">{t("netkey.renew")}</Button> : null}
					</div>
					{keyLines(status).map((l) => <Caption1 key={l.text} className={styles.hint} style={{ paddingLeft: 28 }}>{t(l.text, { time: timeText(l.time ?? 0) })}</Caption1>)}
				</div>
				{known.length + others + status.waiting.length > 0 ? (
					<div className={styles.item}>
						<Text weight="semibold">{t("netkey.out")}</Text>
						{status.waiting.map((x) => <PeerLine key={x.peer} peer={x.peer} text={t("netkey.waiting", { time: timeText(status.renews ?? 0) })} action={t("netkey.keep")} onDo={() => back(x.peer, true)} />)}
						{known.map((x) => <PeerLine key={x.peer} peer={x.peer} text={t("netkey.outSince", { time: timeText(x.time) })} {...(by.can ? { action: t("netkey.back") } : {})} onDo={() => back(x.peer, false)} />)}
						{others > 0 ? <Caption1 className={styles.hint}>{t("netkey.others", { n: others })}</Caption1> : null}
					</div>
				) : null}
			</div>
			{open === "renew" ? <RenewDialog by={by} onClose={() => setOpen(undefined)} /> : null}
			{open === "exclude" ? <ExcludeDialog by={by} onClose={() => setOpen(undefined)} /> : null}
			{by.dialog}
		</div>
	)
}

/** Section "Network key" of the area "Access": every connected node that knows it. */
export function NetworkKeySection({ name }: { name: (n: NodeEntry) => string }) {
	const styles = useStyles()
	const t = useText()
	const nodes = useStore(useService(NetworkServiceIdentity).nodes).filter((n) => invites(n, "admin.key.status"))
	const asked = useStore(more)
	if (nodes.length === 0) return null
	return (
		<div className={styles.section} data-access-section="netkey">
			<div className={styles.row}>
				<Text weight="semibold" className={styles.grow}>{t("netkey.title")}</Text>
				<HelpButton guide="revoke" />
			</div>
			<Caption1 className={styles.hint}>{t("netkey.hint")}</Caption1>
			{nodes.map((n) => <NodeKey key={n.id} node={n} title={nodes.length > 1 ? name(n) : undefined} />)}
			{asked ? <MoreDialog key={asked.peers.join()} {...asked} /> : null}
		</div>
	)
}

function LostDialog({ node, device, onClose }: { node: NodeEntry, device: DeviceInfo, onClose: () => void }) {
	const t = useText()
	const act = useAct(node)
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	const role = useKeyStatus(node)?.role
	const lost = () => act("admin.invites.lost", [peerArg(device.peer)], "devices.failed", (r) => t("devices.lostDone", { n: (r as { waiting: number }).waiting }))
	return (
		<Ask title={t("devices.lostTitle", { name: idLabel(device.peer, hidden, names) })} action={t("devices.lost")} onDo={lost} onClose={onClose}>
			<Body1>{t("devices.lostHint")}</Body1>
			{role === "leads" ? <Body1>{t("devices.lostKey")}</Body1> : role ? <Body1>{t("devices.lostTell")}</Body1> : null}
		</Ask>
	)
}

function NodeDevices({ node, title }: { node: NodeEntry, title?: string }) {
	const styles = useStyles()
	const t = useText()
	const list = useAnswer<DeviceInfo[]>(node, "admin.invites.devices")
	const [lost, setLost] = useState<DeviceInfo>()
	if (!list?.length) return null
	return (
		<div className={styles.section} data-node-devices={node.peer}>
			{title ? <Caption1 className={styles.hint}>{title}</Caption1> : null}
			<div className={styles.card}>
				{deviceRows(list).map((d) => (
					<div key={d.peer} className={mergeClasses(styles.item, d.lost ? styles.dim : undefined)} data-device={d.lost ? "lost" : "own"}>
						<div className={styles.row}>
							<PhoneLaptopRegular />
							<span className={styles.grow}><IdText id={d.peer} peer size={200} /></span>
							{d.lost ? <Badge size="small" appearance="tint" color="danger">{t("devices.isLost")}</Badge>
								: <Button size="small" icon={<PhoneDismissRegular />} onClick={() => setLost(d)} data-device-lost="">{t("devices.lost")}</Button>}
						</div>
					</div>
				))}
			</div>
			{lost ? <LostDialog node={node} device={lost} onClose={() => setLost(undefined)} /> : null}
		</div>
	)
}

/** Section "Own devices" of the area "Access": those that were added with an invitation; nothing without one. */
export function DevicesSection({ name }: { name: (n: NodeEntry) => string }) {
	const styles = useStyles()
	const t = useText()
	const nodes = useStore(useService(NetworkServiceIdentity).nodes).filter((n) => invites(n, "admin.invites.devices"))
	if (nodes.length === 0) return null
	return (
		<div className={styles.section} data-access-section="devices">
			<Text weight="semibold">{t("devices.title")}</Text>
			<Caption1 className={styles.hint}>{t("devices.hint")}</Caption1>
			{nodes.map((n) => <NodeDevices key={n.id} node={n} title={nodes.length > 1 ? name(n) : undefined} />)}
		</div>
	)
}
