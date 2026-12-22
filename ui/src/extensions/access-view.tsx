/**
 * The middle of the area "Access" in plain terms (wish of the user: "Zugang ist noch sehr unverständlich"):
 * who may do what, with "revoke" and "extend", inviting someone in three steps (for whom, what, how long),
 * and one line for the master key. The passphrase is asked for in a small dialog only when signing; keys
 * stay in the Rust part. The detailed panels are in the expert view.
 */
import { useEffect, useState } from "react"
import {
	Avatar, Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input,
	makeStyles, Menu, MenuItem, MenuList, MenuPopover, MenuTrigger, Subtitle1, Switch, Text, tokens, ToggleButton, Tooltip,
} from "@fluentui/react-components"
import { AddRegular, ArrowClockwiseRegular, ArrowCounterclockwiseRegular, ChevronDownRegular, ChevronRightRegular, DeleteRegular, EditRegular, KeyRegular, PeopleTeamRegular, PersonAddRegular, PhoneLaptopRegular, ProhibitedRegular, QrCodeRegular, ServerRegular, SignatureRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	NetworkServiceIdentity, NicknameServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, SelectionServiceIdentity, SettingsServiceIdentity,
	ShellServiceIdentity, SigningServiceIdentity, type IssuedEntry, type NodeEntry, type RootInfo, type RunNode, type TicketInfo,
} from "../core/identities.ts"
import { groups as readGroups } from "../services/admin-forms.ts"
import { accessRows, DURATIONS, grantable, holderKind, invitationText, type AccessRow, ticketAddrs } from "../services/invite.ts"
import { samePath } from "../services/node-rows.ts"
import { LAST_ROOT_KEY, svgDataUrl } from "../services/signing-forms.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { useAction } from "./access-panels.tsx"
import { ConfirmButton, CopyButton, IdInput, idLabel, SecretInput, useHideIds } from "./node-view.tsx"
import { PathInput } from "./path-input.tsx"
import { RootBackupButton } from "./root-backup.tsx"
import { InspectPanel, KeysPanel, useOwnPeers } from "./signing-panels.tsx"
import { Details } from "./details.tsx"

const useStyles = makeStyles({
	page: { padding: "20px 24px", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "12px", maxWidth: "860px" },
	head: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: 0 },
	card: {
		display: "flex", flexDirection: "column", borderRadius: tokens.borderRadiusXLarge, border: `1px solid ${tokens.colorNeutralStroke2}`,
		backgroundColor: tokens.colorNeutralBackground1, padding: "4px 16px",
	},
	row: { display: "flex", alignItems: "center", gap: "12px", padding: "10px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, ":last-child": { borderBottom: "none" } },
	dim: { opacity: 0.6 },
	hint: { color: tokens.colorNeutralForeground3 },
	empty: { padding: "18px 0", color: tokens.colorNeutralForeground3 },
	rootLine: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", color: tokens.colorNeutralForeground3, padding: "4px 2px" },
	step: { display: "flex", flexDirection: "column", gap: "6px" },
	stepTitle: { fontWeight: tokens.fontWeightSemibold },
	checks: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: "0 8px" },
	chips: { display: "flex", gap: "6px", flexWrap: "wrap" },
	result: { display: "flex", flexDirection: "column", gap: "8px", paddingTop: "10px", borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
	invite: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, wordBreak: "break-all", maxHeight: "90px", overflow: "auto" },
	error: { color: tokens.colorPaletteRedForeground1 },
	form: { display: "flex", flexDirection: "column", gap: "8px" },
	item: { display: "flex", alignItems: "center", gap: "10px", padding: "6px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}` },
})

/**
 * A root for signing: an unlocked one (the one of `rootId` if given), else the passphrase dialog for the
 * root file used last. `dialog` must be rendered by the caller.
 */
function useSigner() {
	const signing = useService(SigningServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const [pending, setPending] = useState<{ rootId?: string, then: (root: RootInfo) => void }>()
	const withRoot = (then: (root: RootInfo) => void, rootId?: string) => {
		const last = settings?.get<string>(LAST_ROOT_KEY, "")
		const roots = signing.roots.get()
		const root = rootId ? roots.find((r) => r.rootId === rootId) : roots.find((r) => r.path === last) ?? roots.find((r) => r.path === signing.selected.get()) ?? roots[0]
		if (root) then(root)
		else setPending({ rootId, then })
	}
	const dialog = (
		<UnlockDialog open={pending !== undefined} rootId={pending?.rootId} onClose={() => setPending(undefined)}
			onUnlocked={(root) => { const p = pending; setPending(undefined); settings?.set(LAST_ROOT_KEY, root.path); p?.then(root) }} />
	)
	return { withRoot, dialog }
}

/** Small dialog: the master key file (the last one suggested) and its passphrase, sent once to the Rust part. */
function UnlockDialog({ open, rootId, onClose, onUnlocked }: { open: boolean, rootId?: string, onClose: () => void, onUnlocked: (root: RootInfo) => void }) {
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const [path, setPath] = useState("")
	const [pass, setPass] = useState("")
	const [busy, setBusy] = useState(false)
	const [failed, setFailed] = useState<string>()
	useEffect(() => { if (open) setPath(settings?.get<string>(LAST_ROOT_KEY, "") ?? "") }, [open, settings])
	const close = () => { setPass(""); setFailed(undefined); onClose() }
	const unlock = async () => {
		const p = pass
		setPass("")
		setBusy(true)
		setFailed(undefined)
		try {
			const root = await signing.unlock(path.trim(), p)
			if (rootId && root.rootId !== rootId) setFailed(t("access.otherRoot"))
			else onUnlocked(root)
		} catch {
			setFailed(t("signing.passWrong"))
		} finally {
			setBusy(false)
		}
	}
	return (
		<Dialog open={open} onOpenChange={(_, d) => { if (!d.open) close() }}>
			<DialogSurface style={{ maxWidth: 460 }}>
				<DialogBody>
					<DialogTitle>{t("signing.passTitle")}</DialogTitle>
					<DialogContent style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						<Field label={t("signing.rootFile")}>
							<PathInput kind="open" filter={["Root", ["root"]]} value={path} placeholder={"C:\\…\\root-pq.root"} onChange={(_, d) => setPath(d.value)} onPick={setPath} />
						</Field>
						<Field label={t("signing.passphrase")} validationMessage={failed}>
							<SecretInput autoFocus value={pass} onChange={(_, d) => setPass(d.value)}
								onKeyDown={(e) => { if (e.key === "Enter" && pass && path.trim() && !busy) void unlock() }} />
						</Field>
					</DialogContent>
					<DialogActions>
						<Button onClick={close}>{t("signing.cancel")}</Button>
						<Button appearance="primary" icon={<SignatureRegular />} disabled={!pass || !path.trim() || busy} onClick={() => void unlock()}>{t("signing.sign")}</Button>
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

/** The node an invitation is for: the selected one if it runs here, else the first one here. */
function useInviteNode(): NodeEntry | undefined {
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const nodes = useStore(network.nodes)
	const id = useStore(selection.node)
	const local = nodes.filter((n) => n.kind === "local")
	return local.find((n) => n.id === id) ?? local[0]
}

type Prefill = { holder: string, name: string, rights: string[], groups: string[] }

/** Dialog "Invite a device": for whom, what, how long; then the invitation to copy. */
function InviteDialog({ open, prefill, onClose }: { open: boolean, prefill?: Prefill, onClose: () => void }) {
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
	const node = useInviteNode()
	const others = useStore(network.nodes).filter((n) => n.peer !== node?.peer)
	const signer = useSigner()
	const [holder, setHolder] = useState("")
	const [name, setName] = useState("")
	const [rights, setRights] = useState<string[]>([])
	const [groups, setGroups] = useState<string[]>([])
	const [known, setKnown] = useState<string[]>([])
	const [days, setDays] = useState<number>(30)
	const [busy, setBusy] = useState(false)
	const [invite, setInvite] = useState<{ text: string, warning: string | null }>()
	const [qr, setQr] = useState<TicketInfo["qr"] | "off">("off")
	const methods = grantable(node?.methods)
	useEffect(() => {
		if (!open) return
		setHolder(prefill?.holder ?? "")
		setName(prefill?.name ?? "")
		setRights(prefill?.rights ?? [])
		setGroups(prefill?.groups ?? [])
		setInvite(undefined)
		setQr("off")
		if (node) void network.call(node.id, "admin.groups.ls", []).then((g) => setKnown(readGroups(g).map((x) => x.name)), () => setKnown([]))
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open])
	const toggle = (list: string[], set: (l: string[]) => void, v: string, on: boolean) => set(on ? [...list, v] : list.filter((x) => x !== v))
	const ready = node !== undefined && holder.trim() !== "" && (rights.length > 0 || groups.length > 0)
	const sign = () => signer.withRoot((root) => void (async () => {
		setBusy(true)
		try {
			const token = await signing.issue({
				root: root.path, holder: holder.trim(), rights, prefixes: [], groups, expiresMs: Date.now() + days * 86_400_000,
			})
			if (name.trim()) nicknames?.set(holder.trim(), name.trim())
			const started = run?.nodes.get().find((r) => samePath(r.path, node!.to))
			const addrs = ticketAddrs(started?.addresses ?? [])
			const ticket = await signing.createTicket(node!.to, addrs, false)
			const config = JSON.parse(await run!.readConfig(node!.to)) as { appKey?: string }
			setInvite({ text: invitationText({ ticket: ticket.ticket, token: token.token, appKey: config.appKey ?? "" }), warning: ticket.warning })
			notifications?.notify({ intent: "success", title: t("access.invited", { name: name.trim() || idLabel(holder.trim(), hidden, names) }) })
		} catch {
			// reported by the services
		} finally {
			setBusy(false)
		}
	})())
	return (
		<Dialog open={open} onOpenChange={(_, d) => { if (!d.open) onClose() }}>
			<DialogSurface style={{ maxWidth: 560 }} aria-label={t("overview.action.invite")}>
				<DialogBody>
					<DialogTitle>{t("overview.action.invite")}</DialogTitle>
					<DialogContent style={{ display: "flex", flexDirection: "column", gap: 16 }}>
						{!node ? <Caption1 className={styles.error}>{t("access.noNode")}</Caption1> : null}
						<div className={styles.step}>
							<Text className={styles.stepTitle}>{t("access.step1")}</Text>
							<div className={styles.head}>
								<Input className={styles.grow} value={name} placeholder={t("access.namePlaceholder")} onChange={(_, d) => setName(d.value)} />
								<Menu>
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
								</Menu>
							</div>
							<Field hint={t("access.idHint")}><IdInput value={holder} placeholder={t("access.idPlaceholder")} onChange={(_, d) => setHolder(d.value)} /></Field>
						</div>
						<div className={styles.step}>
							<Text className={styles.stepTitle}>{t("access.step2")}</Text>
							{methods.length === 0 && known.length === 0 ? <Caption1 className={styles.hint}>{t("access.noMethods")}</Caption1> : null}
							<div className={styles.checks}>
								{methods.map((m) => <Checkbox key={m} label={m} checked={rights.includes(m)} onChange={(_, d) => toggle(rights, setRights, m, !!d.checked)} />)}
								{known.map((g) => (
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

/** Dialog with the groups of the selected node. */
type GroupForm = { name: string, rights: string[], prefixes: string, isNew: boolean }

/**
 * Access groups in plain terms: a name and the methods ticked (the same boxes as when inviting), kept on
 * the node invitations come from. Prefixes ("all methods starting with …") sit under "Advanced".
 */
function SimpleGroups() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const node = useInviteNode()
	const action = useAction()
	const [list, setList] = useState<{ name: string, rights: string[], prefixes: string[] }[]>()
	const [form, setForm] = useState<GroupForm>()
	const [more, setMore] = useState(false)
	const load = async () => {
		if (!node) return
		try { setList(readGroups(await network.call(node.id, "admin.groups.ls", []))) } catch { setList([]) }
	}
	useEffect(() => void load(), [node?.id])
	if (!node) return <Caption1 className={styles.hint}>{t("groups.noNode")}</Caption1>
	const methods = grantable(node.methods)
	const boxes = form ? [...new Set([...methods, ...form.rights])].sort() : []
	const toggle = (m: string, on: boolean) => form && setForm({ ...form, rights: on ? [...form.rights, m] : form.rights.filter((x) => x !== m) })
	const save = () => form && void action.run("groups.saved",
		() => network.call(node.id, "admin.groups.set", [form.name.trim(), form.rights, form.prefixes.split(/[\s,]+/).filter(Boolean)]),
		() => { setForm(undefined); return load() })
	return (
		<div className={styles.form}>
			<Caption1 className={styles.hint}>{t("groups.simpleHint")}</Caption1>
			{list?.length === 0 && !form ? <Caption1 className={styles.hint}>{t("groups.none")}</Caption1> : null}
			{(list ?? []).map((g) => (
				<div key={g.name} className={styles.item}>
					<PeopleTeamRegular />
					<div className={styles.grow}>
						<Text weight="semibold">{g.name}</Text>
						<Caption1 className={styles.hint} style={{ display: "block" }}>
							{[...g.rights, ...g.prefixes.map((p) => t("groups.startsWith", { prefix: p }))].join(", ") || t("groups.empty")}
						</Caption1>
					</div>
					<Button size="small" appearance="subtle" icon={<EditRegular />} onClick={() => { setForm({ name: g.name, rights: g.rights, prefixes: g.prefixes.join(" "), isNew: false }); setMore(g.prefixes.length > 0) }}>{t("groups.edit")}</Button>
					<ConfirmButton size="small" appearance="subtle" icon={<DeleteRegular />} disabled={action.busy}
						onConfirm={() => void action.run("groups.removed", () => network.call(node.id, "admin.groups.remove", [g.name]), load)}>
						{t("view.remove")}
					</ConfirmButton>
				</div>
			))}
			{form ? (
				<div className={styles.result}>
					<Field label={t("groups.name")}>
						<Input value={form.name} disabled={!form.isNew} placeholder={t("groups.namePlaceholder")} onChange={(_, d) => setForm({ ...form, name: d.value })} />
					</Field>
					<Text weight="semibold">{t("groups.methods")}</Text>
					{boxes.length === 0 ? <Caption1 className={styles.hint}>{t("access.noMethods")}</Caption1> : null}
					<div className={styles.checks}>
						{boxes.map((m) => <Checkbox key={m} label={m} checked={form.rights.includes(m)} onChange={(_, d) => toggle(m, !!d.checked)} />)}
					</div>
					<Button appearance="transparent" size="small" style={{ alignSelf: "flex-start", padding: 0 }} icon={more ? <ChevronDownRegular /> : <ChevronRightRegular />} onClick={() => setMore(!more)}>{t("wizard.advanced")}</Button>
					{more ? (
						<Field label={t("groups.prefixes")} hint={t("groups.prefixesHint")}>
							<Input value={form.prefixes} placeholder="chat." onChange={(_, d) => setForm({ ...form, prefixes: d.value })} />
						</Field>
					) : null}
					<div className={styles.head}>
						<Button onClick={() => setForm(undefined)}>{t("signing.cancel")}</Button>
						<Button appearance="primary" disabled={!form.name.trim() || (form.rights.length === 0 && !form.prefixes.trim()) || action.busy} onClick={save}>{t("groups.save")}</Button>
					</div>
				</div>
			) : (
				<Button icon={<AddRegular />} style={{ alignSelf: "flex-start" }} onClick={() => { setForm({ name: "", rights: [], prefixes: "", isNew: true }); setMore(false) }}>{t("groups.new")}</Button>
			)}
		</div>
	)
}

function GroupsDialog({ open, onClose }: { open: boolean, onClose: () => void }) {
	const t = useText()
	return (
		<Dialog open={open} onOpenChange={(_, d) => { if (!d.open) onClose() }}>
			<DialogSurface style={{ maxWidth: 560 }}>
				<DialogBody>
					<DialogTitle>{t("groups.title")}</DialogTitle>
					<DialogContent><SimpleGroups /></DialogContent>
					<DialogActions><Button appearance="primary" onClick={onClose}>{t("settings.close")}</Button></DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

/** One line for the master key: which file, locked or not, back up, groups. */
function RootLine({ onGroups }: { onGroups: () => void }) {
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
			<Button size="small" appearance="transparent" icon={<PeopleTeamRegular />} onClick={onGroups}>{t("groups.title")}</Button>
		</div>
	)
}

/** One person or device in "who may do what". */
function AccessItem({ entry, state, daysLeft, kind, onExtend, onRevoke }: {
	entry: IssuedEntry, state: "valid" | "expired" | "revoked", daysLeft: number, kind: "device" | "node", onExtend: () => void, onRevoke: () => void,
}) {
	const styles = useStyles()
	const t = useText()
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	const label = idLabel(entry.holder, hidden, names)
	const what = [...entry.rights, ...entry.prefixes.map((p) => p + "*"), ...entry.groups.map((g) => t("access.group", { name: g }))].join(", ")
	const when = state === "valid" ? t("access.daysLeft", { n: daysLeft }) : state === "expired" ? t("access.expired") : t("access.revoked")
	return (
		<div className={`${styles.row} ${state === "valid" ? "" : styles.dim}`} data-access={state}>
			<Avatar icon={kind === "node" ? <ServerRegular /> : <PhoneLaptopRegular />} size={32} color={state === "valid" ? "brand" : "neutral"} />
			<div className={styles.grow}>
				<Text weight="semibold" block truncate wrap={false}>{label}</Text>
				<Caption1 className={styles.hint} block>{t("access.may", { what: what || "–" })} · {when}</Caption1>
			</div>
			{state === "valid" ? (
				<Tooltip content={entry.revocationId ? t("access.revokeHint") : t("access.cannotRevoke")} relationship="description">
					<Button size="small" icon={<ProhibitedRegular />} disabled={!entry.revocationId} onClick={onRevoke}>{t("access.revoke")}</Button>
				</Tooltip>
			) : (
				<Button size="small" icon={<ArrowCounterclockwiseRegular />} onClick={onExtend}>{t("access.extend")}</Button>
			)}
		</div>
	)
}

/** More about access, folded: the master keys and checking a permission someone gave you. */
const ACCESS_SECTIONS = [
	{ key: "keys", title: "details.keys", content: KeysPanel },
	{ key: "inspect", title: "details.inspect", content: InspectPanel },
]

/** The middle of "Access": who may do what, invite, the master key. */
export function AccessView() {
	const styles = useStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const issued = useStore(signing.issued)
	const run = useOptionalService(RunServiceIdentity)
	const connected = useStore(network.nodes)
	const started = useStore(run?.nodes ?? NO_RUN)
	const nodePeers = [...connected.map((n) => n.peer), ...started.map((n) => n.peer).filter((p): p is string => !!p)]
	const kindOf = (r: AccessRow) => holderKind(r.entry.holder, nodePeers)
	const [all, setAll] = useState(false)
	const [inviting, setInviting] = useState<Prefill | null>()
	const [groupsOpen, setGroupsOpen] = useState(false)
	const signer = useSigner()
	const rows = accessRows(issued, Date.now()).filter((r) => all || r.state === "valid")
	const hiddenCount = issued.length - accessRows(issued, Date.now()).filter((r) => r.state === "valid").length
	const revoke = (e: IssuedEntry) => signer.withRoot((root) => void (async () => {
		try {
			const r = await signing.revoke(root.path, e.revocationId!, 0)
			// handed to every connected node; a node that refuses keeps the file for later
			const nodes = network.nodes.get()
			const done = await Promise.all(nodes.map((n) => network.admin(n.id, "revocations.put", [r.out], true).then(() => 1, () => 0)))
			notifications?.notify({ intent: "success", title: t("access.revokedDone"), body: t("access.revokedNodes", { n: done.reduce<number>((a, b) => a + b, 0), m: nodes.length }) })
		} catch {
			// reported by the signing service
		}
	})(), e.rootId)
	return (
		<div className={styles.page} data-center="access">
			<div className={styles.head}>
				<Subtitle1 className={styles.grow}>{t("issued.title")}</Subtitle1>
				{hiddenCount > 0 ? <Switch checked={all} label={t("access.showOld", { n: hiddenCount })} onChange={(_, d) => setAll(d.checked)} /> : null}
				<Button appearance="primary" icon={<PersonAddRegular />} onClick={() => setInviting(null)}>{t("overview.action.invite")}</Button>
			</div>
			{(["device", "node"] as const).map((k) => {
				const list = rows.filter((r) => kindOf(r) === k)
				return (
					<div key={k} className={styles.step} data-access-section={k}>
						<Text weight="semibold">{t(`access.section.${k}`)}</Text>
						<div className={styles.card}>
							{list.length === 0
								? <Caption1 className={styles.empty}>{t(`access.none.${k}`)}</Caption1>
								: list.map((r, i) => (
									<AccessItem key={`${r.entry.holder}:${r.entry.issuedMs}:${i}`} {...r} kind={k}
										onRevoke={() => revoke(r.entry)}
										onExtend={() => setInviting({ holder: r.entry.holder, name: nicknames?.names.get()[r.entry.holder] ?? "", rights: r.entry.rights, groups: r.entry.groups })} />
								))}
						</div>
					</div>
				)
			})}
			<RootLine onGroups={() => setGroupsOpen(true)} />
			<Caption1 className={styles.hint}><ArrowClockwiseRegular style={{ verticalAlign: "-2px" }} /> {t("access.listHint")}</Caption1>
			<Details sections={ACCESS_SECTIONS} />
			{/* mounted only while inviting: a closed Fluent dialog mounted with the view showed up in the preview */}
			{inviting !== undefined ? <InviteDialog open prefill={inviting ?? undefined} onClose={() => setInviting(undefined)} /> : null}
			<GroupsDialog open={groupsOpen} onClose={() => setGroupsOpen(false)} />
			{signer.dialog}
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
