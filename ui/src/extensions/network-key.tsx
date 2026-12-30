/**
 * The network key in the area "Access" (SPEC 2.6, 2; PLANUNG GS.7): since when it applies and who renews it, renew
 * it, exclude somebody and admit again; report an own device lost; and the question when revoking whether the
 * device goes out of the network, too. The node does it (`admin.key.*`, `admin.invites.lost`); in a network with
 * a master key the Rust part of the app signs with that one and a node on this computer passes it on. No key ever
 * comes to the UI.
 */
import { useState, type ReactNode } from "react"
import {
	Body1, Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, makeStyles,
	mergeClasses, Text, tokens,
} from "@fluentui/react-components"
import { ArrowSyncRegular, KeyMultipleRegular, ProhibitedRegular } from "@fluentui/react-icons"
import {
	I18nServiceIdentity, NetworkServiceIdentity, NicknameServiceIdentity, NotificationServiceIdentity, SigningServiceIdentity,
	type INetworkService, type ISigningService, type NodeEntry,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { rootInfos } from "../services/admin-forms.ts"
import { peerArg } from "../services/invitations.ts"
import { invites } from "../services/invite-watch.ts"
import { alreadyLost, excluded, isPeerId, keyLines, renewArg, renewed, type KeyStatus } from "../services/network-key.ts"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { changed, useAnswers, useNodes, valueOf } from "./node-answers.ts"
import { ConfirmButton, IdText, idLabel, timeText, useHideIds, useNodeName } from "./node-view.tsx"
import { HelpButton } from "./help-view.tsx"
import { useSigner } from "./signer.tsx"

const useStyles = makeStyles({
	form: { display: "flex", flexDirection: "column", gap: "14px" },
	section: { display: "flex", flexDirection: "column", gap: "6px" },
	row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: 0 },
	hint: { color: tokens.colorNeutralForeground3 },
	card: {
		display: "flex", flexDirection: "column", borderRadius: tokens.borderRadiusXLarge, border: `1px solid ${tokens.colorNeutralStroke2}`,
		backgroundColor: tokens.colorNeutralBackground1, padding: "4px 16px",
	},
	item: { display: "flex", flexDirection: "column", gap: "4px", padding: "10px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, ":last-child": { borderBottom: "none" } },
})

const NO_NAMES = createStore<Record<string, string>>({})

/** Other devices of somebody just excluded that are still in the network: whether they go too is a question of its own. */
const more = createStore<{ node: NodeEntry, peers: string[], later: boolean } | undefined>(undefined)

/** Takes the answer of `admin.key.renew`: from when the new key applies, and what else there is to ask. */
function heard(node: NodeEntry, r: unknown): number | null {
	const { from, also } = renewed(r)
	// the question of before closes first
	if (also.length > 0) setTimeout(() => more.set({ node, peers: also, later: from === null }), 0)
	return from
}

/** `admin.key.status` of a node; `undefined` for one that does not know it (before SPEC 0.156). */
export const useKeyStatus = (node: NodeEntry): KeyStatus | undefined => valueOf(useAnswers<KeyStatus>([node], "admin.key.status"), node.id)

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
	const network = useService(NetworkServiceIdentity)
	const signing = useService(SigningServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const known = useStore(signing.knownRoots)
	const signer = useSigner()
	const act = useAct(node)
	const bySigning = status?.role === "right" && node.kind === "local"
	// the IDs as text, like the ones the app knows
	const roots = valueOf(useAnswers<unknown>(bySigning ? [node] : [], "admin.roots.info", (n) => network.admin(n, "roots.info", [], true)), node.id)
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

/**
 * Revoking a right of a device: out of the network, too? Only where the node renews the key itself. `rest`: how many
 * other rights it keeps (`own`: it stays an own device); then it is not excluded unless the user says so.
 */
export function RevokeDialog({ name, preset = true, rest = 0, own = false, onRevoke, onClose }: {
	name: string, preset?: boolean, rest?: number, own?: boolean, onRevoke: (exclude: boolean) => Promise<unknown> | unknown, onClose: () => void,
}) {
	const styles = useStyles()
	const t = useText()
	const [exclude, setExclude] = useState(preset && rest === 0 && !own)
	return (
		<Ask title={t(rest > 0 || own ? "netkey.revokeOneTitle" : "netkey.revokeTitle", { name })} action={t("access.revoke")} onDo={() => onRevoke(exclude)} onClose={onClose}>
			{rest === 0 && !own ? <Body1>{t("netkey.revokeHint")}</Body1> : null}
			{rest > 0 ? <Body1 data-revoke-rest={rest}>{t("netkey.revokeRest", { n: rest })}</Body1> : null}
			{own ? <Body1>{t("netkey.revokeOwn")}</Body1> : null}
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

/** "Network key" under "Advanced" in the area "Access": every connected node that knows it. */
export function NetworkKeyPanel() {
	const styles = useStyles()
	const t = useText()
	const name = useNodeName()
	const nodes = useNodes().filter((n) => invites(n, "admin.key.status"))
	return (
		<div className={styles.section} data-network-key="">
			<div className={styles.row} style={{ flexWrap: "nowrap" }}><Caption1 className={mergeClasses(styles.hint, styles.grow)}>{t("netkey.hint")}</Caption1><HelpButton guide="revoke" /></div>
			{nodes.length === 0 ? <Caption1 className={styles.hint}>{t("netkey.noNode")}</Caption1> : null}
			{nodes.map((n) => <NodeKey key={n.id} node={n} title={nodes.length > 1 ? name(n) : undefined} />)}
		</div>
	)
}

/** The question after an exclusion, whatever else is open: whether the other devices of the same person go, too. */
export function MoreExcluded() {
	const asked = useStore(more)
	return asked ? <MoreDialog key={asked.peers.join()} {...asked} /> : null
}

/** Reports an own device lost at every node that takes it as one; a node that has heard of it already is fine. */
export function LostDialog({ nodes, peer, onClose }: { nodes: NodeEntry[], peer: string, onClose: () => void }) {
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	const roles = [...useAnswers<KeyStatus>(nodes, "admin.key.status").values()].flatMap((a) => "value" in a ? [a.value.role] : [])
	const lost = async () => {
		let waiting = 0
		let failed: unknown
		for (const n of nodes) {
			try {
				waiting += (await network.call(n.id, "admin.invites.lost", [peerArg(peer)]) as { waiting: number }).waiting
			} catch (e) {
				if (!alreadyLost(e)) failed ??= e
			}
		}
		changed()
		if (failed === undefined) notifications?.notify({ intent: "success", title: t("devices.lostDone", { n: waiting }) })
		else notifications?.notify({ intent: "error", title: t("devices.failed"), body: errorText(failed, i18n) })
		return failed === undefined
	}
	return (
		<Ask title={t("devices.lostTitle", { name: idLabel(peer, hidden, names) })} action={t("devices.lost")} onDo={lost} onClose={onClose}>
			<Body1>{t("devices.lostHint")}</Body1>
			{roles.includes("leads") ? <Body1>{t("devices.lostKey")}</Body1> : roles.length > 0 ? <Body1>{t("devices.lostTell")}</Body1> : null}
		</Ask>
	)
}
