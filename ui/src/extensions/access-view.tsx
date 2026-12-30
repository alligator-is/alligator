/**
 * The middle of the area "Access" in plain terms (wish of the user: "Zugang ist noch sehr unverständlich"; PLANUNG OF3):
 * the devices with what they may do (devices-view.tsx), the open invitations (invites-list.tsx), the groups; master
 * keys, the network key and partners are folded under "Advanced". Here also: signing a permission by hand in
 * three steps (for whom, what, how long). The passphrase is asked for in a small dialog only when signing; keys
 * stay in the Rust part.
 */
import { useEffect, useState } from "react"
import {
	Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Dropdown, Field, Input, makeStyles, Menu,
	MenuItem, MenuList, MenuPopover, MenuTrigger, mergeClasses, Option, Subtitle1, Text, tokens, ToggleButton,
} from "@fluentui/react-components"
import {
	KeyRegular, PeopleTeamRegular, MoreHorizontalRegular, PersonAddRegular, PhoneLaptopRegular, QrCodeRegular, ServerRegular, SignatureRegular,
	TicketDiagonalRegular,
} from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	NetworkServiceIdentity, NicknameServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, SelectionServiceIdentity, SettingsServiceIdentity,
	ShellServiceIdentity, SigningServiceIdentity, type IssuedEntry, type NodeEntry, type RunNode, type TicketInfo,
} from "../core/identities.ts"
import { groups as readGroups } from "../services/admin-forms.ts"
import { oncePerNode } from "../services/device-list.ts"
import { grantable, invitationText, ticketAddrs } from "../services/invite.ts"
import { invites } from "../services/invite-watch.ts"
import type { InviteInfo } from "../services/invitations.ts"
import { samePath } from "../services/node-rows.ts"
import { DURATIONS, handOver, sameDuration, withOwn } from "../services/renew.ts"
import { nodeName } from "../services/run-forms.ts"
import { LAST_ROOT_KEY, svgDataUrl } from "../services/signing-forms.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { GroupsEditor } from "./groups-editor.tsx"
import { CopyButton, IdInput, idLabel, useHideIds, useNodeName } from "./node-view.tsx"
import { useSigner } from "./signer.tsx"
import { RootBackupButton } from "./root-backup.tsx"
import { PartnersPanel } from "./partners-panel.tsx"
import { KeysPanel, useOwnPeers } from "./signing-panels.tsx"
import { TokenCheck } from "./token-check.tsx"
import { Details } from "./details.tsx"
import { HelpButton } from "./help-view.tsx"
import { DevicesSection } from "./devices-view.tsx"
import { InvitesSection } from "./invites-list.tsx"
import { acceptOpen, inviteOpen, pendingList } from "./invites-view.tsx"
import { changed, useAnswers, useNodes } from "./node-answers.ts"
import { MoreExcluded, NetworkKeyPanel } from "./network-key.tsx"

const useStyles = makeStyles({
	page: { padding: "20px 24px", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "12px", maxWidth: "860px" },
	head: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: 0 },
	hint: { color: tokens.colorNeutralForeground3 },
	rootLine: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", color: tokens.colorNeutralForeground3, padding: "4px 2px" },
	step: { display: "flex", flexDirection: "column", gap: "6px" },
	stepTitle: { fontWeight: tokens.fontWeightSemibold },
	checks: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: "0 8px" },
	chips: { display: "flex", gap: "6px", flexWrap: "wrap" },
	result: { display: "flex", flexDirection: "column", gap: "8px", paddingTop: "10px", borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
	invite: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, wordBreak: "break-all", maxHeight: "90px", overflow: "auto" },
	error: { color: tokens.colorPaletteRedForeground1 },
})

/** The node an invitation is for: the selected one if it runs here, else the first one here. */
function useInviteNode(): NodeEntry | undefined {
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const nodes = useStore(network.nodes)
	const id = useStore(selection.node)
	const local = nodes.filter((n) => n.kind === "local")
	return local.find((n) => n.id === id) ?? local[0]
}

/**
 * Dialog "Invite a device": for whom, what, how long; then the invitation to copy. With `renewing` it signs the next
 * permission for the same holder with the same master key, and shows everything the last one allows.
 */
function InviteDialog({ open, renewing, onClose }: { open: boolean, renewing?: IssuedEntry, onClose: () => void }) {
	const styles = useStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const run = useOptionalService(RunServiceIdentity)
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	const own = useOwnPeers()
	const preferred = useInviteNode()
	const all = useStore(network.nodes)
	const started = useStore(run?.nodes ?? NO_RUN)
	// the entry: the node on this computer whose address and app key go into the invitation
	const locals = all.filter((n) => n.kind === "local" && n.problem === undefined)
	const [entryId, setEntryId] = useState<number>()
	const node = locals.find((n) => n.id === entryId) ?? preferred
	const others = all.filter((n) => n.peer !== node?.peer)
	const entryAddrs = ticketAddrs(started.find((r) => node && samePath(r.path, node.to))?.addresses ?? [])
	const onlyHere = entryAddrs.length > 0 && entryAddrs.every((a) => /^\/ip4\/127\.|^\/ip6\/::1\//.test(a))
	const entryName = (n: NodeEntry) => names[n.peer] ?? nodeName(n.to)
	const signer = useSigner()
	const [holder, setHolder] = useState("")
	const [name, setName] = useState("")
	const [rights, setRights] = useState<string[]>([])
	const [groups, setGroups] = useState<string[]>([])
	const [known, setKnown] = useState<string[]>([])
	const [days, setDays] = useState<number>(renewing ? sameDuration(renewing) : 30)
	const [busy, setBusy] = useState(false)
	const [invite, setInvite] = useState<{ text: string, warning: string | null }>()
	const [qr, setQr] = useState<TicketInfo["qr"] | "off">("off")
	// what can be allowed: the methods of all connected nodes (a permission holds on every node that trusts the key)
	const methods = withOwn(grantable(all.filter((n) => n.problem === undefined).flatMap((n) => n.methods ?? [])), renewing?.rights ?? [])
	const groupNames = withOwn(known, renewing?.groups ?? [])
	// a connected node gets its next permission at once, without an invitation
	const target = renewing ? all.find((n) => n.peer === renewing.holder && invites(n, "admin.tokens.put")) : undefined
	useEffect(() => {
		if (!open) return
		setHolder(renewing?.holder ?? "")
		setName(renewing ? names[renewing.holder] ?? "" : "")
		setRights(renewing?.rights ?? [])
		setGroups(renewing?.groups ?? [])
		setInvite(undefined)
		setQr("off")
		const from = node ?? target
		if (from) void network.call(from.id, "admin.groups.ls", []).then((g) => setKnown(readGroups(g).map((x) => x.name)), () => setKnown([]))
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open])
	const toggle = (list: string[], set: (l: string[]) => void, v: string, on: boolean) => set(on ? [...list, v] : list.filter((x) => x !== v))
	const ready = (node ?? target) !== undefined && holder.trim() !== "" && (rights.length > 0 || groups.length > 0)
	const sign = () => signer.withRoot((root) => void (async () => {
		setBusy(true)
		try {
			const token = await signing.issue({
				root: root.path, holder: holder.trim(), rights, prefixes: [], groups, expiresMs: Date.now() + days * 86_400_000,
			})
			if (name.trim()) nicknames?.set(holder.trim(), name.trim())
			const label = name.trim() || idLabel(holder.trim(), hidden, names)
			// a node that does not take it gets an invitation like a device, if there is a node to invite to
			const handed = target !== undefined && await handOver(network, target.id, token.token, root.rootId, node !== undefined).then(() => true, () => false)
			if (handed || !node) {
				if (handed) notifications?.notify({ intent: "success", title: t("access.renewed", { name: label }) })
				onClose()
				return
			}
			const ticket = await signing.createTicket(node.to, entryAddrs, false)
			const appKey = await run!.appKey(node.to)
			setInvite({ text: invitationText({ ticket: ticket.ticket, token: token.token, appKey }), warning: ticket.warning })
			notifications?.notify({ intent: "success", title: t("access.invited", { name: label }) })
		} catch {
			// reported by the services
		} finally {
			setBusy(false)
		}
	})(), renewing?.rootId || undefined)
	const title = t(renewing ? "access.renewTitle" : "access.manualTitle")
	return (
		<Dialog open={open} onOpenChange={(_, d) => { if (!d.open) onClose() }}>
			<DialogSurface style={{ maxWidth: 560 }} aria-label={title} data-manual-invite={renewing ? "renew" : ""}>
				<DialogBody>
					<DialogTitle action={<HelpButton guide={renewing ? "revoke" : "manual"} before={onClose} />}>{title}</DialogTitle>
					<DialogContent style={{ display: "flex", flexDirection: "column", gap: 16 }}>
						{renewing ? <Caption1 className={styles.hint}>{t(target ? "access.renewNode" : "access.renewHint")}</Caption1> : null}
						{!node && !target ? <Caption1 className={styles.error}>{t("access.noNode")}</Caption1> : null}
						<div className={styles.step}>
							<Text className={styles.stepTitle}>{t("access.step1")}</Text>
							<div className={styles.head}>
								<Input className={styles.grow} value={name} placeholder={t("access.namePlaceholder")} onChange={(_, d) => setName(d.value)} />
								{renewing ? null : <Menu>
									<MenuTrigger disableButtonEnhancement><Button>{t("access.myDevices")}</Button></MenuTrigger>
									<MenuPopover>
										<MenuList>
											{own ? <MenuItem icon={<PhoneLaptopRegular />} onClick={() => { setHolder(node?.status.profile === "classic" ? own.classic : own.pq); setName(name || t("access.thisApp")) }}>{t("access.thisApp")}</MenuItem> : null}
											{others.map((n) => (
												<MenuItem key={n.id} icon={<ServerRegular />} onClick={() => { setHolder(n.peer); setName(name || names[n.peer] || "") }}>
													{idLabel(n.peer, hidden, names)}
												</MenuItem>
											))}
										</MenuList>
									</MenuPopover>
								</Menu>}
							</div>
							<Field hint={renewing ? undefined : t("access.idHint")}><IdInput value={holder} readOnly={renewing !== undefined} placeholder={t("access.idPlaceholder")} onChange={(_, d) => setHolder(d.value)} /></Field>
						</div>
						<div className={styles.step}>
							<Text className={styles.stepTitle}>{t("access.step2")}</Text>
							{methods.length === 0 && groupNames.length === 0 ? <Caption1 className={styles.hint}>{t("access.noMethods")}</Caption1> : null}
							<div className={styles.checks}>
								{methods.map((m) => <Checkbox key={m} label={m} checked={rights.includes(m)} onChange={(_, d) => toggle(rights, setRights, m, !!d.checked)} />)}
								{groupNames.map((g) => (
									<Checkbox key={"g:" + g} label={<><PeopleTeamRegular style={{ verticalAlign: "-2px" }} /> {g}</>} checked={groups.includes(g)}
										onChange={(_, d) => toggle(groups, setGroups, g, !!d.checked)} />
								))}
							</div>
						</div>
						<div className={styles.step}>
							<Text className={styles.stepTitle}>{t("access.step3")}</Text>
							<div className={styles.chips}>
								{DURATIONS.map((d) => <ToggleButton key={d} size="small" appearance={days === d ? "primary" : "secondary"} checked={days === d} onClick={() => setDays(d)}>{t(`access.days.${d}`)}</ToggleButton>)}
							</div>
						</div>
						{node && !target ? (
							<div className={styles.step} data-invite-entry="">
								<Text className={styles.stepTitle}>{t("access.step4")}</Text>
								<div className={styles.head}>
									{locals.length > 1 ? (
										<Dropdown size="small" aria-label={t("access.step4")} value={entryName(node)} selectedOptions={[String(node.id)]}
											onOptionSelect={(_, d) => { setEntryId(Number(d.optionValue)); setInvite(undefined) }}>
											{locals.map((n) => <Option key={n.id} value={String(n.id)} text={entryName(n)}>{entryName(n)}</Option>)}
										</Dropdown>
									) : <Text weight="semibold">{entryName(node)}</Text>}
									<Caption1 className={mergeClasses(styles.hint, styles.grow)} style={{ fontFamily: tokens.fontFamilyMonospace, wordBreak: "break-all" }}>
										{entryAddrs.length ? entryAddrs.join(" · ") : t("access.entryNoAddr")}
									</Caption1>
								</div>
								<Caption1 className={onlyHere ? styles.error : styles.hint}>{t(onlyHere ? "access.entryOnlyHere" : "access.entryHint")}</Caption1>
							</div>
						) : null}
						{invite ? (
							<div className={styles.result}>
								<div className={styles.head}>
									<Text weight="semibold" className={styles.grow}>{t("access.inviteFor", { name: name.trim() || idLabel(holder.trim(), hidden, names) })}</Text>
									<CopyButton text={invite.text} />
								</div>
								<div className={styles.invite}>{hidden ? "••••••••" : invite.text}</div>
								<Caption1 className={styles.hint}>{t("access.inviteHint")}</Caption1>
								{qr === "off" ? (
									<Button size="small" icon={<QrCodeRegular />} style={{ alignSelf: "flex-start" }}
										onClick={() => void signing.qr(invite.text.toUpperCase()).then(setQr).catch(() => setQr(null))}>{t("access.showQr")}</Button>
								) : qr ? <>
									<img src={svgDataUrl(qr.svg)} alt={t("access.qrAlt")} style={{ width: 260, height: 260, imageRendering: "pixelated", borderRadius: 4, alignSelf: "center" }} />
									<Caption1 className={styles.hint}>{t("access.qrHint")}{qr.large ? ` ${t("access.qrLarge")}` : ""}</Caption1>
								</> : <Caption1 className={styles.error}>{t("signing.qrTooLong")}</Caption1>}
								{invite.warning ? <Caption1 className={styles.error}>{t(`signing.${invite.warning}`)}</Caption1> : null}
							</div>
						) : null}
					</DialogContent>
					<DialogActions>
						<Button onClick={onClose}>{invite ? t("settings.close") : t("signing.cancel")}</Button>
						{invite ? null : <Button appearance="primary" icon={<SignatureRegular />} disabled={!ready || busy} onClick={sign}>{t("signing.sign")}</Button>}
					</DialogActions>
				</DialogBody>
			</DialogSurface>
			{signer.dialog}
		</Dialog>
	)
}

/** Section "Groups" in Access: the groups of the network (the same on every connected node). */
function GroupsSection() {
	const styles = useStyles()
	const t = useText()
	const label = useNodeName()
	// only own nodes: connected with admin rights (a node of someone else does not answer admin.groups.*); each once,
	// or two connections of one node would save the same group at the same time
	const answering = oncePerNode(useStore(useService(NetworkServiceIdentity).nodes).filter((n) => n.problem === undefined))
	return (
		<div className={styles.step} data-access-section="groups">
			<div className={styles.head}><Text weight="semibold" className={styles.grow}>{t("groups.title")}</Text><HelpButton guide="groups" /></div>
			<GroupsEditor nodes={answering} nameOf={label} methods={answering.flatMap((n) => (n.methods ?? []).map((m) => m.name))} />
		</div>
	)
}

/** One line for the master key: which file, locked or not, back up. */
function RootLine() {
	const styles = useStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const roots = useStore(signing.roots)
	const last = settings?.get<string>(LAST_ROOT_KEY, "") ?? ""
	const path = last || roots[0]?.path || ""
	const open = roots.some((r) => r.path === path)
	return (
		<div className={styles.rootLine} data-root-line="">
			<KeyRegular />
			<Caption1 className={styles.grow}>
				{path ? t(open ? "access.rootOpen" : "access.rootLocked", { file: path.split(/[\\/]/).pop() ?? path }) : t("access.rootNone")}
			</Caption1>
			{path ? <RootBackupButton size="small" appearance="transparent" root={path} /> : null}
		</div>
	)
}

/** "Advanced", each folded: the master keys, the network key, checking a permission someone gave you, and partners. */
const ACCESS_SECTIONS = [
	{ key: "keys", title: "details.keys", content: KeysPanel },
	{ key: "netkey", title: "netkey.title", content: NetworkKeyPanel },
	{ key: "inspect", title: "details.inspect", content: TokenCheck },
	{ key: "partners", title: "details.partners", content: PartnersPanel },
]

/** The middle of "Access": the devices with what they may do, the open invitations, the groups; the technical parts below under "Advanced". */
export function AccessView() {
	const styles = useStyles()
	const t = useText()
	const nodes = useNodes()
	const pending = useStore(pendingList).length
	const answers = useAnswers<InviteInfo[]>(nodes, "admin.invites.ls")
	const [signing, setSigning] = useState<IssuedEntry | null>()
	// a decided redemption changes the devices
	useEffect(changed, [pending])
	return (
		<div className={styles.page} data-center="access">
			<div className={styles.head}>
				<Subtitle1 className={styles.grow}>{t("issued.title")}</Subtitle1>
				<Button appearance="primary" icon={<PersonAddRegular />} onClick={() => inviteOpen.set({})} data-invite-open="">{t("inv.title")}</Button>
				<Menu>
					<MenuTrigger disableButtonEnhancement><Button icon={<MoreHorizontalRegular />} aria-label={t("access.moreInvite")} title={t("access.moreInvite")} /></MenuTrigger>
					<MenuPopover>
						<MenuList>
							<MenuItem icon={<PhoneLaptopRegular />} onClick={() => inviteOpen.set({ device: true })}>{t("inv.deviceTitle")}</MenuItem>
							<MenuItem icon={<TicketDiagonalRegular />} onClick={() => acceptOpen.set({})}>{t("accept.title")}</MenuItem>
							<MenuItem icon={<SignatureRegular />} onClick={() => setSigning(null)} data-manual-invite-open="">{t("access.manualInvite")}</MenuItem>
						</MenuList>
					</MenuPopover>
				</Menu>
			</div>
			<DevicesSection answers={answers} onExtend={setSigning} />
			<InvitesSection answers={answers} />
			<GroupsSection />
			<div className={styles.step} data-access-section="advanced">
				<Text weight="semibold">{t("wizard.advanced")}</Text>
				<RootLine />
				<Details sections={ACCESS_SECTIONS} />
			</div>
			<MoreExcluded />
			{/* mounted only while signing: a closed Fluent dialog mounted with the view showed up in the preview */}
			{signing !== undefined ? <InviteDialog open renewing={signing ?? undefined} onClose={() => setSigning(undefined)} /> : null}
		</div>
	)
}

const NO_NAMES = createStore<Record<string, string>>({})
const NO_RUN = createStore<RunNode[]>([])

/** Extension "Access view": the middle of the area "Access". */
export const accessViewExtension = defineService({
	friendlyName: "access view",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addCentralContent({ key: "access-center", component: AccessView, workspaces: ["access"] }),
})
