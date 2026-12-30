/**
 * Section "Devices" of the area "Access" (PLANUNG OF3): every device stands there once, below it each of its rights with
 * what it allows, where it comes from, until when it holds, and how to change or revoke it. A right that does not
 * come from a group stands there as well, and so does whoever else can let in devices that this app does not see:
 * the simple view hides nothing that opens a door.
 */
import { useEffect, useState } from "react"
import { Avatar, Badge, Button, Caption1, makeStyles, mergeClasses, Switch, Text, tokens, Tooltip } from "@fluentui/react-components"
import {
	ArrowCounterclockwiseRegular, InfoRegular, PeopleTeamRegular, PhoneDismissRegular, PhoneLaptopRegular, ProhibitedRegular, ServerRegular,
} from "@fluentui/react-icons"
import { createStore } from "../core/store.ts"
import {
	I18nServiceIdentity, NetworkServiceIdentity, NicknameServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, SelectionServiceIdentity, SettingsServiceIdentity,
	ShellServiceIdentity, SigningServiceIdentity, type IssuedEntry, type NodeEntry, type RunNode,
} from "../core/identities.ts"
import { rootInfos, type RootInfo } from "../services/admin-forms.ts"
import { deviceList, holding, keeps, oldCount, oncePerNode, otherRoots, singles, type Answer, type Device, type InviteGrant } from "../services/device-list.ts"
import { peerArg, type InviteInfo } from "../services/invitations.ts"
import { accessRows, type AccessRow } from "../services/invite.ts"
import { invites } from "../services/invite-watch.ts"
import type { DeviceInfo, KeyStatus } from "../services/network-key.ts"
import { errorText } from "../services/network-service.ts"
import { nodeName as folderName } from "../services/run-forms.ts"
import { alsoRevoked } from "../services/renew.ts"
import { LAST_ROOT_KEY } from "../services/signing-forms.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { openDetail } from "./details.tsx"
import { HelpButton } from "./help-view.tsx"
import { GroupsDialog } from "./invite-groups.tsx"
import { useInviteAct } from "./invites-list.tsx"
import { changed, useAnswers, useChanges, useNodes, valueOf } from "./node-answers.ts"
import { excludeAt, LostDialog, RevokeDialog, useExclude } from "./network-key.tsx"
import { ConfirmButton, IdText, idLabel, MessageText, timeText, useHideIds, useNodeName } from "./node-view.tsx"
import { useSigner } from "./signer.tsx"
import { useOwnPeers } from "./signing-panels.tsx"

const useStyles = makeStyles({
	section: { display: "flex", flexDirection: "column", gap: "6px" },
	row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: 0 },
	hint: { color: tokens.colorNeutralForeground3 },
	error: { color: tokens.colorPaletteRedForeground1, wordBreak: "break-word" },
	card: {
		display: "flex", flexDirection: "column", borderRadius: tokens.borderRadiusXLarge, border: `1px solid ${tokens.colorNeutralStroke2}`,
		backgroundColor: tokens.colorNeutralBackground1, padding: "4px 16px",
	},
	device: { display: "flex", gap: "12px", padding: "10px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, ":last-child": { borderBottom: "none" } },
	body: { flexGrow: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: "6px" },
	grant: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	what: { flexGrow: 1, flexBasis: "260px", minWidth: 0, display: "flex", flexDirection: "column", gap: "2px" },
	badges: { display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" },
	/** the buttons of a line wrap together */
	pair: { display: "flex", gap: "8px" },
	action: { whiteSpace: "nowrap", flexShrink: 0 },
	dim: { opacity: 0.6 },
	note: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", color: tokens.colorNeutralForeground3 },
})

const NO_NAMES = createStore<Record<string, string>>({})
const NO_RUN = createStore<RunNode[]>([])

/** The groups of a right as badges, and beside them what it allows without a group. */
function What({ groups, single, own }: { groups: string[], single: string[], own?: boolean }) {
	const styles = useStyles()
	const t = useText()
	return (
		<div className={styles.badges}>
			{groups.map((g) => (
				<Badge key={g} size="medium" appearance={own ? "outline" : "tint"} icon={<PeopleTeamRegular />} title={t(own ? "inv.ownGroups" : "access.group", { name: g })}
					{...(own ? { "data-own-group": g } : {})}>{g}</Badge>
			))}
			{single.length > 0 ? <Caption1 data-single="">{t(groups.length > 0 ? "access.singleToo" : "access.single", { what: single.join(", ") })}</Caption1> : null}
			{groups.length + single.length === 0 ? <Caption1>–</Caption1> : null}
		</div>
	)
}

type Ask =
	| { kind: "invite" | "groups", node: NodeEntry, grant: InviteGrant, device: Device }
	| { kind: "signed", entry: IssuedEntry, device: Device }
	| { kind: "lost", device: Device }

/**
 * A right from an invitation: other groups, or revoke. An own device keeps everything when only its invitation is
 * revoked, since the node trusts its root: there only "Report lost" helps, so nothing else is offered (`stays`).
 */
function InviteLine({ grant, node, where, stays, asks, onAsk, onRevoke }: {
	grant: InviteGrant, node: NodeEntry, where?: string, stays: boolean, asks: boolean, onAsk: (kind: "invite" | "groups") => void, onRevoke: () => void,
}) {
	const styles = useStyles()
	const t = useText()
	const { info, r } = grant
	const label = info.label ?? info.id.slice(0, 6)
	return (
		<div className={styles.grant} data-redemption={label}>
			<div className={styles.what}>
				<What groups={grant.groups} single={[]} own={grant.own} />
				<Caption1 className={styles.hint}>
					{[where === undefined ? t("access.fromInvite", { label }) : t("access.fromInviteAt", { label, node: where }),
						...(info.anywhere && !grant.device ? [t("inv.flag.anywhere")] : []), t("access.until", { time: timeText(r.until * 1000) })].join(" · ")}
				</Caption1>
			</div>
			<div className={styles.pair}>
				{!grant.device && invites(node, "admin.invites.regroup")
					? <Button className={styles.action} size="small" icon={<PeopleTeamRegular />} onClick={() => onAsk("groups")} data-groups="">{t("inv.regroup")}</Button> : null}
				{stays ? null : asks ? <Button className={styles.action} size="small" icon={<ProhibitedRegular />} onClick={() => onAsk("invite")} data-revoke="">{t("access.revoke")}</Button>
					: <ConfirmButton size="small" icon={<ProhibitedRegular />} onConfirm={onRevoke}>{t("access.revoke")}</ConfirmButton>}
			</div>
		</div>
	)
}

/** A permission this app signed: renew when it ends soon, or revoke. */
function SignedLine({ entry, state, daysLeft, replaced, renew, onExtend, onRevoke }: AccessRow & { onExtend: () => void, onRevoke: () => void }) {
	const styles = useStyles()
	const t = useText()
	const when = state === "valid" ? t("access.daysLeft", { n: daysLeft }) : t(state === "expired" ? "access.expired" : "access.revoked")
	return (
		<div className={mergeClasses(styles.grant, state === "valid" ? undefined : styles.dim)} data-access={state}>
			<div className={styles.what}>
				<What groups={entry.groups} single={singles(entry, t("overview.tokenAll"))} />
				<Caption1 className={styles.hint}>
					{[t("access.fromApp"), when, ...(replaced ? [t("access.replaced")] : []), ...(renew === "partner" ? [t("access.renewPartner", { section: t("details.partners") })] : [])].join(" · ")}
				</Caption1>
			</div>
			<div className={styles.pair}>
				{renew === "button" ? <Button className={styles.action} size="small" icon={<ArrowCounterclockwiseRegular />} onClick={onExtend} data-access-renew="">{t("access.extend")}</Button> : null}
				{state === "valid" ? (
					<Tooltip content={entry.revocationId ? t("access.revokeHint") : t("access.cannotRevoke")} relationship="description">
						<Button className={styles.action} size="small" icon={<ProhibitedRegular />} disabled={!entry.revocationId} onClick={onRevoke}>{t("access.revoke")}</Button>
					</Tooltip>
				) : null}
			</div>
		</div>
	)
}

/**
 * Whoever else can give access to the nodes: partners with a mandate, and master keys the app does not know. Their
 * devices are not in the list. A node elsewhere does not say which master keys it trusts: that is said, too.
 */
function OthersNote({ nodes }: { nodes: NodeEntry[] }) {
	const styles = useStyles()
	const t = useText()
	const name = useNodeName()
	const network = useService(NetworkServiceIdentity)
	const signing = useService(SigningServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const shell = useService(ShellServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const known = useStore(signing.knownRoots)
	const roots = useStore(signing.roots)
	// the master key used last and those open now: each has its own list of partners
	const paths = [...new Set([settings?.get<string>(LAST_ROOT_KEY, "") ?? "", ...roots.map((r) => r.path)])].filter((p) => p !== "").join("\n")
	const change = useChanges()
	const [partners, setPartners] = useState(0)
	const trusted = useAnswers<RootInfo[]>(nodes, "admin.roots.info", async (n) => rootInfos(await network.admin(n, "roots.info", [], true)))
	useEffect(() => {
		if (!paths) return
		let live = true
		const load = () => void Promise.all(paths.split("\n").map((p) => signing.partners(p).catch(() => []))).then((lists) => {
			if (live) setPartners(new Set(lists.flat().filter((m) => m.state === "holds" || m.state === "renew" || m.state === "later").map((m) => m.partner)).size)
		})
		load()
		const timer = setInterval(load, 10_000)
		return () => { live = false; clearInterval(timer) }
	}, [signing, paths, change])
	const { others, unseen } = otherRoots(nodes, trusted, known)
	const line = (key: string, text: string, onOpen?: () => void) => (
		<div key={key} className={styles.note} data-access-others={key}>
			<InfoRegular /><Caption1>{text}</Caption1>
			{onOpen ? <Button size="small" appearance="transparent" onClick={onOpen}>{t("access.look")}</Button> : null}
		</div>
	)
	return (
		<>
			{partners > 0 ? line("partners", t(partners === 1 ? "access.onePartner" : "access.partners", { n: partners }), () => openDetail("partners")) : null}
			{others.map(({ node, n }) => line(`roots-${node.peer}`, t(n === 1 ? "access.oneRoot" : "access.roots", { n, node: name(node) }), () => {
				selection.node.set(node.id)
				shell.selectWorkspace("network")
				openDetail("roots")
			}))}
			{unseen.length > 0 ? line("unseen", t("access.rootsUnseen", { nodes: unseen.map(name).join(", ") })) : null}
		</>
	)
}

/** The section. `answers`: the invitations of the nodes; `onExtend` signs the next permission. */
export function DevicesSection({ answers, onExtend }: { answers: Map<number, Answer<InviteInfo[]>>, onExtend: (e: IssuedEntry) => void }) {
	const styles = useStyles()
	const t = useText()
	const nodeName = useNodeName()
	const signing = useService(SigningServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	const run = useOptionalService(RunServiceIdentity)
	const issued = useStore(signing.issued)
	const nodes = useNodes()
	const started = useStore(run?.nodes ?? NO_RUN)
	const signer = useSigner()
	const act = useInviteAct()
	const [all, setAll] = useState(false)
	const [ask, setAsk] = useState<Ask>()
	const own = useAnswers<DeviceInfo[]>(nodes, "admin.invites.devices")
	const keys = useAnswers<KeyStatus>(nodes, "admin.key.status")
	const myNodes = [...nodes.map((n) => n.peer), ...started.flatMap((n) => n.peer ? [n.peer] : [])]
	const now = Date.now()
	const everything = deviceList(nodes.map((n) => ({ node: n.id, invites: valueOf(answers, n.id), devices: valueOf(own, n.id) })), accessRows(issued, now), myNodes, now)
	const list = all ? everything : holding(everything)
	const old = oldCount(everything)
	const inviting = nodes.filter((n) => answers.has(n.id))
	const leads = (node: number) => valueOf(keys, node)?.role === "leads"
	const failed = nodes.flatMap((n) => [answers.get(n.id), own.get(n.id)].flatMap((a) => a && "error" in a ? [{ n, error: a.error }] : []).slice(0, 1))
	const apps = useOwnPeers()
	const thisApp = (d: Device) => d.peer === apps?.pq || d.peer === apps?.classic
	/** How one of my nodes is called when it has no nickname: its folder. */
	const folder = (d: Device) => {
		const to = nodes.find((n) => n.peer === d.peer && n.kind === "local")?.to ?? started.find((n) => n.peer === d.peer)?.path
		return to === undefined ? undefined : folderName(to)
	}
	/** Its title above the ID, which shows the nickname itself. */
	const title = (d: Device) => names[d.peer] ? undefined : folder(d) ?? (thisApp(d) ? t("access.thisApp") : d.note)
	const label = (d: Device) => names[d.peer] ?? title(d) ?? idLabel(d.peer, hidden, names)
	const revokeInvite = (node: number, g: InviteGrant) => act(node, "admin.invites.revoke", [g.info.id, peerArg(g.r.peer)], "access.revokedDone")
	const revokeSigned = (e: IssuedEntry, exclude: boolean) => signer.withRoot((root) => void (async () => {
		try {
			const to = oncePerNode(network.nodes.get())
			let done = to.map(() => 1)
			// the ones it has replaced too: they would still let the holder in
			for (const x of [e, ...alsoRevoked(e, signing.issued.get(), Date.now())]) {
				const r = await signing.revoke(root.path, x.revocationId!, 0)
				// handed to every connected node; a node that refuses keeps the file for later
				const took = await Promise.all(to.map((n) => network.admin(n.id, "revocations.put", [r.out], true).then(() => 1, () => 0)))
				done = done.map((d, i) => d & took[i]!)
			}
			notifications?.notify({ intent: "success", title: t("access.revokedDone"), body: t("access.revokedNodes", { n: done.reduce<number>((a, b) => a + b, 0), m: to.length }) })
			// only nodes that took the revocation belong to this network
			if (exclude && !await excludeAt(network, signing, root.path, to.filter((_, i) => done[i] === 1), e.holder)) notifications?.notify({ intent: "warning", title: t("netkey.notHere") })
		} catch {
			// reported by the signing service
		}
	})(), e.rootId)
	// the question about the network key only where a node knows it
	const keyNodes = nodes.some((n) => invites(n, "admin.key.renew"))
	return (
		<div className={styles.section} data-access-section="devices">
			<div className={styles.row}>
				<Text weight="semibold" className={styles.grow}>{t("access.devices")}</Text>
				{old > 0 ? <Switch checked={all} label={t("access.showOld", { n: old })} onChange={(_, d) => setAll(d.checked)} /> : null}
				<HelpButton guide="revoke" />
			</div>
			{failed.map(({ n, error }) => (
				<Caption1 key={n.id} role="alert" className={styles.error}>{t("access.notAsked", { node: nodeName(n) })} <MessageText text={errorText(error, i18n)} /></Caption1>
			))}
			<div className={styles.card}>
				{list.length === 0 ? <Caption1 className={styles.hint} style={{ padding: "18px 0" }}>{t("access.none.device")}</Caption1> : null}
				{list.map((d) => (
					<div key={d.peer} className={mergeClasses(styles.device, d.lost && d.ownAt.length + d.invites.length + d.signed.length === 0 ? styles.dim : undefined)}
						data-device={d.peer} data-device-kind={d.kind} {...(d.lost ? { "data-device-lost": "" } : {})}>
						<Avatar icon={d.kind === "node" ? <ServerRegular /> : <PhoneLaptopRegular />} size={32} color="brand" />
						<div className={styles.body}>
							<div className={styles.row}>
								{title(d) ? <Text weight="semibold" truncate wrap={false}>{title(d)}</Text> : null}
								<span className={styles.grow} title={t("inv.peerTip")}><IdText id={d.peer} peer size={200} /></span>
								{d.kind === "node" ? <Badge size="small" appearance="outline">{t("access.myNode")}</Badge> : null}
								{d.ownAt.length > 0 ? <Badge size="small" appearance="tint">{t("inv.flag.device")}</Badge> : null}
								{d.lost ? <Badge size="small" appearance="tint" color="danger">{t("devices.isLost")}</Badge> : null}
								{d.ownAt.length > 0 ? <Button className={styles.action} size="small" icon={<PhoneDismissRegular />} onClick={() => setAsk({ kind: "lost", device: d })} data-report-lost="">{t("devices.lost")}</Button> : null}
							</div>
							{d.ownAt.length > 0 ? <Caption1 className={styles.hint} data-own-device="">{t("devices.hint")}</Caption1> : null}
							{d.invites.map((g) => {
								const node = nodes.find((n) => n.id === g.node)
								return node ? (
									<InviteLine key={`${g.node}:${g.info.id}`} grant={g} node={node} stays={g.device && d.ownAt.includes(node.id)} asks={leads(node.id)} onRevoke={() => void revokeInvite(node.id, g)}
										{...(inviting.length > 1 ? { where: nodeName(node) } : {})} onAsk={(kind) => setAsk({ kind, node, grant: g, device: d })} />
								) : null
							})}
							{d.signed.map((s, i) => (
								<SignedLine key={`${s.entry.issuedMs}:${i}`} {...s} onExtend={() => onExtend(s.entry)}
									onRevoke={() => { if (keyNodes) setAsk({ kind: "signed", entry: s.entry, device: d }); else revokeSigned(s.entry, false) }} />
							))}
						</div>
					</div>
				))}
			</div>
			<Caption1 className={styles.hint}>{t("access.listHint")}</Caption1>
			<OthersNote nodes={nodes} />
			{ask?.kind === "groups" ? <GroupsDialog node={ask.node} info={ask.grant.info} r={ask.grant.r} onDone={changed} onClose={() => setAsk(undefined)} /> : null}
			{ask?.kind === "invite" ? <InviteRevoke {...ask} name={label(ask.device)} onRevoke={() => revokeInvite(ask.node.id, ask.grant)} onClose={() => setAsk(undefined)} /> : null}
			{ask?.kind === "signed" ? (
				<RevokeDialog name={label(ask.device)} preset={ask.device.kind === "device"} own={ask.device.ownAt.length > 0} rest={keeps(ask.device, [ask.entry, ...alsoRevoked(ask.entry, issued, now)])}
					onRevoke={(out) => revokeSigned(ask.entry, out)} onClose={() => setAsk(undefined)} />
			) : null}
			{ask?.kind === "lost" ? <LostDialog nodes={nodes.filter((n) => ask.device.ownAt.includes(n.id))} peer={ask.device.peer} onClose={() => setAsk(undefined)} /> : null}
			{signer.dialog}
		</div>
	)
}

function InviteRevoke({ node, grant, device, name, onRevoke, onClose }: {
	node: NodeEntry, grant: InviteGrant, device: Device, name: string, onRevoke: () => Promise<unknown>, onClose: () => void,
}) {
	const exclude = useExclude(node)
	return <RevokeDialog name={name} own={device.ownAt.length > 0} rest={keeps(device, grant)} onClose={onClose} onRevoke={async (out) => { await onRevoke(); if (out) await exclude(device.peer) }} />
}
