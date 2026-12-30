/**
 * Invitations `ali1…` in the app (PLANUNG 68.6, step 4c.8; SPEC 2, 11.1): invite someone (groups, uses,
 * validity, mutual, own device) with QR code and link and how to pass them on; confirm a waiting redemption, if
 * the node asks for it; the list with remove and revoke; accept an invitation (pasted, or opened as link
 * `alligator://invite/…`) with one's own node; and join a network with a new node from an invitation. The
 * node does all of it (`admin.invites.*`); the text of a new invitation is shown once and never kept here.
 */
import { useEffect, useState } from "react"
import {
	Badge, Body1, Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Dropdown, Field, Input,
	makeStyles, mergeClasses, Option, Spinner, Switch, Text, tokens, ToggleButton,
} from "@fluentui/react-components"
import {
	CheckmarkCircleFilled, CheckmarkCircleRegular, ChevronDownRegular, ChevronRightRegular, CircleRegular, DeleteRegular, DismissCircleRegular, LinkRegular, LockClosedRegular,
	PeopleTeamRegular, PersonAddRegular, PhoneLaptopRegular, ProhibitedRegular, ShieldCheckmarkRegular, TicketDiagonalRegular,
} from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	CommandServiceIdentity, I18nServiceIdentity, InviteServiceIdentity, NetworkServiceIdentity, NicknameServiceIdentity, NotificationServiceIdentity,
	RunServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity, SigningServiceIdentity,
	type ICommandService, type IInviteService, type INetworkService, type INotificationService, type II18nService, type IShellService, type NodeEntry,
	type RunNode, type TicketInfo,
} from "../core/identities.ts"
import { groupHelp, groups as readGroups, words, type Group } from "../services/admin-forms.ts"
import {
	acceptArgs, acceptProblem, closable, countdown, createArg, defaultForm, EXPIRY_CHOICES, formProblem, inviteConfig, inviteLink, inviteRows, looksLikeInvite, olderAccept, omittedWarning, peerArg, peerText, pendingLeft,
	qrText, removable, USES_MAX, VALID_CHOICES,
	type AcceptResult, type Created, type HeldInfo, type InviteConfig, type InviteForm, type InviteInfo, type InviteInspect, type InviteRow, type Redemption,
} from "../services/invitations.ts"
import { invites, readInviteConfig, watchPending, type NodePending } from "../services/invite-watch.ts"
import { errorText } from "../services/network-service.ts"
import { nextListen, samePath } from "../services/node-rows.ts"
import { nodeName } from "../services/run-forms.ts"
import { svgDataUrl } from "../services/signing-forms.ts"
import { withLan } from "../services/lan.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { ConfirmButton, CopyButton, IdText, idLabel, LongText, MessageText, SecretArea, timeText, useHideIds } from "./node-view.tsx"
import { HelpButton } from "./help-view.tsx"
import { GroupsDialog } from "./invite-groups.tsx"
import { PathInput } from "./path-input.tsx"
import { DevicesSection, NetworkKeySection, RevokeDialog, useExclude, useKeyStatus } from "./network-key.tsx"

/** Opens the dialog "Jemanden einladen" (`device`: an own device). */
export const inviteOpen = createStore<{ device?: boolean } | undefined>(undefined)
/** Opens the dialog "Einladung annehmen", with a text or link if given. */
export const acceptOpen = createStore<{ text?: string } | undefined>(undefined)
/** Opens the wizard "Einem Netz beitreten", with a text or link if given. */
export const joinOpen = createStore<{ text?: string } | undefined>(undefined)

/** The waiting redemptions of all inviting nodes (filled by the extension). */
const pendingList = createStore<NodePending[]>([])
/** Looks at the nodes again after invitations were switched on (set by the extension). */
let recheck: () => void = () => {}

const useStyles = makeStyles({
	form: { display: "flex", flexDirection: "column", gap: "14px" },
	row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: 0 },
	hint: { color: tokens.colorNeutralForeground3 },
	error: { color: tokens.colorPaletteRedForeground1, wordBreak: "break-word" },
	warn: { color: tokens.colorPaletteDarkOrangeForeground1 },
	chips: { display: "flex", gap: "6px", flexWrap: "wrap" },
	checks: { display: "flex", flexDirection: "column", gap: "2px" },
	more: { alignSelf: "flex-start", paddingLeft: 0, minWidth: 0 },
	box: {
		display: "flex", flexDirection: "column", gap: "8px", padding: "10px 12px",
		borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground2,
	},
	qr: { width: "280px", height: "280px", imageRendering: "pixelated", borderRadius: "4px", alignSelf: "center", backgroundColor: "#ffffff" },
	card: {
		display: "flex", flexDirection: "column", borderRadius: tokens.borderRadiusXLarge, border: `1px solid ${tokens.colorNeutralStroke2}`,
		backgroundColor: tokens.colorNeutralBackground1, padding: "4px 16px",
	},
	item: { display: "flex", flexDirection: "column", gap: "4px", padding: "10px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, ":last-child": { borderBottom: "none" } },
	redeemed: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", paddingLeft: "28px" },
	/** the buttons of a line wrap together */
	pair: { display: "flex", gap: "8px" },
	dim: { opacity: 0.6 },
	steps: { display: "flex", flexDirection: "column", gap: "10px", padding: "8px 0" },
	step: { display: "flex", alignItems: "center", gap: "10px" },
	// the actions keep their text on one line
	action: { whiteSpace: "nowrap", flexShrink: 0 },
})

const NO_NAMES = createStore<Record<string, string>>({})
const NO_RUN = createStore<RunNode[]>([])

/** Now, every `ms` (countdowns). */
function useNow(ms = 1000): number {
	const [now, setNow] = useState(Date.now)
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), ms)
		return () => clearInterval(timer)
	}, [ms])
	return now
}

/** A node's name: its nickname, else the folder of `node.json`, else the shortened peer ID. */
function useNodeName(): (n: NodeEntry) => string {
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	return (n) => names[n.peer] ?? (n.kind === "local" ? nodeName(n.to) : idLabel(n.peer, hidden, names))
}

/**
 * The nodes that can do `method` and the one chosen: kept by its peer ID (the connection gets a new id when
 * the node starts again); the selected node first, else a local one.
 */
function useNodeChoice(method: string) {
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const all = useStore(network.nodes)
	const selected = useStore(selection.node)
	const list = all.filter((n) => invites(n, method))
	const [peer, setPeer] = useState<string>()
	const node = list.find((n) => n.peer === peer) ?? list.find((n) => n.id === selected) ?? list.find((n) => n.kind === "local") ?? list[0]
	return { list, node, pick: (n: NodeEntry) => setPeer(n.peer) }
}

function NodePicker({ list, node, onPick, label }: { list: NodeEntry[], node: NodeEntry | undefined, onPick: (n: NodeEntry) => void, label: string }) {
	const styles = useStyles()
	const name = useNodeName()
	if (!node) return null
	return (
		<div className={styles.row}>
			<Caption1 className={styles.hint}>{label}</Caption1>
			{list.length > 1 ? (
				<Dropdown size="small" aria-label={label} value={name(node)} selectedOptions={[node.peer]}
					onOptionSelect={(_, d) => { const n = list.find((x) => x.peer === d.optionValue); if (n) onPick(n) }}>
					{list.map((n) => <Option key={n.peer} value={n.peer} text={name(n)}>{name(n)}</Option>)}
				</Dropdown>
			) : <Text weight="semibold">{name(node)}</Text>}
		</div>
	)
}

type ConfigState = { status: "loading" } | { status: "error", error: unknown } | { status: "ok", config: InviteConfig, groups: Group[] }

/** `invite` of the node's `node.json` and its groups (`admin.groups.ls`, for the methods as help). */
function useInviteConfig(node: NodeEntry | undefined): [ConfigState, () => void] {
	const network = useService(NetworkServiceIdentity)
	const [state, setState] = useState<ConfigState>({ status: "loading" })
	const [n, setN] = useState(0)
	useEffect(() => {
		if (!node) return
		let live = true
		setState({ status: "loading" })
		void Promise.all([
			readInviteConfig(network, node.id),
			network.call(node.id, "admin.groups.ls", []).then(readGroups, () => [] as Group[]),
		]).then(([config, groups]) => { if (live) setState({ status: "ok", config, groups }) }, (error: unknown) => { if (live) setState({ status: "error", error }) })
		return () => { live = false }
	}, [network, node?.id, n])
	return [state, () => setN((x) => x + 1)]
}

/** Waits until `check` gives a value (polling), at most `ms`. */
async function until<T>(check: () => Promise<T | undefined>, ms: number): Promise<T> {
	const end = Date.now() + ms
	for (;;) {
		const v = await check()
		if (v !== undefined) return v
		if (Date.now() > end) throw new Error("timeout")
		await new Promise((r) => setTimeout(r, 300))
	}
}

/**
 * Switching invitations on (SPEC 11.4: `invite` only in `node.json`, not over `admin.config.set`): for a
 * node on this computer the app writes it and starts the node again if it started it; else the snippet.
 */
function EnableInvites({ node, groups }: { node: NodeEntry, groups: Group[] }) {
	const styles = useStyles()
	const t = useText()
	const run = useOptionalService(RunServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const started = useStore(run?.nodes ?? NO_RUN).find((r) => node.kind === "local" && samePath(r.path, node.to))
	const [chosen, setChosen] = useState<string[]>(groups.length === 1 ? [groups[0]!.name] : [])
	const [other, setOther] = useState("")
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string>()
	const list = inviteConfig([...chosen, ...words(other)])
	const local = node.kind === "local" && run !== undefined
	const go = async () => {
		if (!run) return
		setBusy(true)
		setError(undefined)
		try {
			const config = JSON.parse(await run.readConfig(node.to)) as Record<string, unknown>
			await run.writeConfig(node.to, JSON.stringify({ ...config, invite: list }, null, "\t") + "\n")
			if (started?.state === "running") {
				await run.stop(started.id)
				await until(async () => { await run.refresh(); const r = run.nodes.get().find((x) => x.id === started.id); return r?.state !== "running" && r?.state !== "starting" ? true : undefined }, 15_000)
				const again = await run.start({ path: started.path, engine: started.engine, ...(started.program ? { program: started.program } : {}) })
				await until(async () => { await run.refresh(); const r = run.nodes.get().find((x) => x.id === again.id); if (r?.state === "failed" || r?.state === "ended") throw r.error ?? new Error(r.state); return r?.state === "running" ? r : undefined }, 20_000)
				// the app connects again by itself; then the node is asked once more
				await until(async () => network.nodes.get().some((n) => n.peer === node.peer && n.id !== node.id) ? true : undefined, 20_000).catch(() => undefined)
				notifications?.notify({ intent: "success", title: t("inv.enabled"), body: t("inv.enabledRestarted") })
			} else {
				notifications?.notify({ intent: "success", title: t("inv.enabled"), body: t("inv.enabledRestart") })
			}
			recheck()
		} catch (e) {
			setError(errorText(e, i18n))
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className={styles.box} data-invites-off="">
			<Text weight="semibold">{t("inv.offTitle")}</Text>
			<Caption1 className={styles.hint}>{t("inv.offText")}</Caption1>
			{local ? <>
				{groups.length > 0 ? (
					<div className={styles.checks}>
						{groups.map((g) => (
							<Checkbox key={g.name} checked={chosen.includes(g.name)} onChange={(_, d) => setChosen((c) => d.checked ? [...c, g.name] : c.filter((x) => x !== g.name))}
								label={<><PeopleTeamRegular style={{ verticalAlign: "-2px" }} /> {g.name} <Caption1 className={styles.hint}>{groupHelp(groups, g.name)}</Caption1></>} />
						))}
					</div>
				) : null}
				<Field label={t("inv.offOther")} hint={t("inv.offOtherHint")}>
					<Input value={other} placeholder="chat" onChange={(_, d) => setOther(d.value)} />
				</Field>
				<div className={styles.row}>
					<Button appearance="primary" disabled={busy || list.groups.length === 0} icon={busy ? <Spinner size="extra-tiny" /> : undefined} onClick={() => void go()}>
						{t(started?.state === "running" ? "inv.enableRestart" : "inv.enable")}
					</Button>
				</div>
				{error ? <Caption1 role="alert" className={styles.error}><MessageText text={error} /></Caption1> : null}
			</> : (
				<Caption1 className={styles.hint} style={{ fontFamily: tokens.fontFamilyMonospace }}>{"\"invite\": { \"groups\": [\"chat\"] }"}</Caption1>
			)}
		</div>
	)
}

// -------------------------------------------------------------------------------------------------
// Invite

function InviteResult({ created, device }: { created: Created, device: boolean }) {
	const styles = useStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const invite = useService(InviteServiceIdentity)
	const now = useNow()
	const [qr, setQr] = useState<TicketInfo["qr"] | "loading">("loading")
	// the node puts only the addresses of its own record in (SPEC 2, EL7): none for a node only on this computer
	const [read, setRead] = useState<InviteInspect>()
	useEffect(() => { void signing.qr(qrText(created.text)).then(setQr, () => setQr(null)) }, [signing, created.text])
	useEffect(() => { void invite.inspect(created.text).then(setRead, () => setRead(undefined)) }, [invite, created.text])
	const left = created.expires * 1000 - now
	const link = inviteLink(created.text)
	const omitted = read ? omittedWarning(created.omitted, read) : []
	return (
		<div className={styles.form} data-invite-created={created.id}>
			{qr === "loading" ? <Spinner /> : qr ? <img className={styles.qr} src={svgDataUrl(qr.svg)} alt={t("inv.qrAlt")} data-invite-qr="" /> : <Caption1 className={styles.error}>{t("signing.qrTooLong")}</Caption1>}
			<Text align="center" className={left > 0 ? undefined : styles.error} data-invite-left="">
				{left > 0 ? t("inv.validFor", { time: countdown(left) }) : t("inv.expired")}
			</Text>
			<div className={styles.box} data-invite-way="">
				<Body1>{t("inv.shareWay")}{device ? ` ${t("inv.shareDevice")}` : ""}</Body1>
			</div>
			<div className={styles.row}>
				<LinkRegular />
				<Text className={styles.grow}>{t("inv.link")}</Text>
				<CopyButton text={link} />
			</div>
			<LongText text={created.text} label={t("inv.text")} />
			{omitted.length ? <Caption1 className={styles.warn} data-invite-omitted="">{omitted.map((k) => t(k)).join(" ")}</Caption1>
				: read?.addrs.length === 0 ? <Caption1 className={styles.warn} data-invite-noaddr="">{t("inv.noAddr")}</Caption1> : null}
			<Caption1 className={styles.hint}>{t("inv.shareHint")}</Caption1>
		</div>
	)
}

function InviteFields({ form, setForm, config, groups, device }: {
	form: InviteForm, setForm: (f: InviteForm) => void, config: NonNullable<InviteConfig>, groups: Group[], device: boolean,
}) {
	const styles = useStyles()
	const t = useText()
	const [more, setMore] = useState(false)
	const set = (patch: Partial<InviteForm>) => setForm({ ...form, ...patch })
	const toggle = (g: string, on: boolean) => set({ groups: on ? [...form.groups, g] : form.groups.filter((x) => x !== g) })
	return (
		<div className={styles.form}>
			<Field label={t(device ? "inv.deviceGroups" : "inv.groups")} hint={t(device ? "inv.deviceGroupsHint" : "inv.groupsHint")}>
				<div className={styles.checks}>
					{config.groups.map((g) => (
						<Checkbox key={g} checked={form.groups.includes(g)} onChange={(_, d) => toggle(g, !!d.checked)}
							label={<><PeopleTeamRegular style={{ verticalAlign: "-2px" }} /> {g} <Caption1 className={styles.hint}>{groupHelp(groups, g) || t("inv.groupNoMethods")}</Caption1></>} />
					))}
				</div>
			</Field>
			<Field label={t("inv.label")} hint={t("inv.labelHint")}>
				<Input value={form.label} maxLength={64} placeholder={t(device ? "inv.labelDevicePlaceholder" : "inv.labelPlaceholder")} onChange={(_, d) => set({ label: d.value })} />
			</Field>
			<Field label={t("inv.expires")}>
				<div className={styles.chips}>
					{EXPIRY_CHOICES.map((s) => <ToggleButton key={s} size="small" appearance={form.expiresS === s ? "primary" : "secondary"} checked={form.expiresS === s} onClick={() => set({ expiresS: s })}>{t(`inv.dur.${s}`)}</ToggleButton>)}
				</div>
			</Field>
			{device ? <Caption1 className={styles.hint}>{t("inv.deviceHint")}</Caption1> : (
				<Switch checked={form.mutual} label={t("inv.mutual")} onChange={(_, d) => set({ mutual: d.checked })} />
			)}
			<Button className={styles.more} appearance="transparent" size="small" icon={more ? <ChevronDownRegular /> : <ChevronRightRegular />} onClick={() => setMore(!more)}>{t("wizard.advanced")}</Button>
			{more ? (
				<div className={styles.box}>
					<Field label={t("inv.uses")} hint={t("inv.usesHint")}>
						<Input type="number" min={1} max={USES_MAX} value={String(form.uses)} onChange={(_, d) => set({ uses: Number(d.value) })} style={{ maxWidth: 120 }} />
					</Field>
					<Field label={t("inv.valid")} hint={t("inv.validHint")}>
						<div className={styles.chips}>
							{VALID_CHOICES.map((s) => <ToggleButton key={s} size="small" appearance={form.validS === s ? "primary" : "secondary"} checked={form.validS === s} onClick={() => set({ validS: s })}>{t(`inv.dur.${s}`)}</ToggleButton>)}
						</div>
					</Field>
					{device ? null : <>
						<Switch checked={form.net} label={t("inv.net")} onChange={(_, d) => set({ net: d.checked })} />
						<Caption1 className={styles.hint}>{t("inv.netHint")}</Caption1>
						<Switch checked={form.anywhere} label={t("inv.anywhere")} onChange={(_, d) => set({ anywhere: d.checked })} />
						<Caption1 className={styles.hint}>{t("inv.anywhereHint")}</Caption1>
					</>}
				</div>
			) : null}
		</div>
	)
}

/** Dialog "Jemanden einladen" / "Eigenes Gerät hinzufügen": the form, then QR code, link and text. */
function InviteDialog() {
	const open = useStore(inviteOpen)
	return open ? <Invite device={!!open.device} onClose={() => inviteOpen.set(undefined)} /> : null
}

function Invite({ device, onClose }: { device: boolean, onClose: () => void }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const { list, node, pick } = useNodeChoice("admin.invites.create")
	const [cfg] = useInviteConfig(node)
	const [form, setForm] = useState<InviteForm>()
	const [created, setCreated] = useState<Created>()
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string>()
	const config = cfg.status === "ok" ? cfg.config : undefined
	useEffect(() => { if (cfg.status === "ok" && cfg.config) setForm(defaultForm(cfg.config, device)) }, [cfg, device])
	const problem = form && config !== undefined ? formProblem(form, config) : "inv.loading"
	const create = async () => {
		if (!node || !form) return
		setBusy(true)
		setError(undefined)
		try {
			setCreated(await network.call(node.id, "admin.invites.create", [createArg(form)]) as Created)
		} catch (e) {
			setError(errorText(e, i18n))
		} finally {
			setBusy(false)
		}
	}
	const title = t(device ? "inv.deviceTitle" : "inv.title")
	return (
		<Dialog open onOpenChange={(_, d) => { if (!d.open && !busy) onClose() }}>
			<DialogSurface style={{ maxWidth: 520 }} aria-label={title} data-invite-dialog={device ? "device" : "person"}>
				<DialogBody>
					<DialogTitle action={<HelpButton guide={device ? "device" : "invite"} before={onClose} />}>{title}</DialogTitle>
					<DialogContent className={styles.form}>
						{created ? <InviteResult created={created} device={device} /> : <>
							{!node ? <Caption1 className={styles.error}>{t("inv.noNode")}</Caption1> : null}
							<NodePicker list={list} node={node} onPick={(n) => { pick(n); setForm(undefined) }} label={t("inv.from")} />
							{node && cfg.status === "loading" ? <Spinner size="tiny" /> : null}
							{node && cfg.status === "error" ? <Caption1 className={styles.error}><MessageText text={errorText(cfg.error, i18n)} /></Caption1> : null}
							{node && cfg.status === "ok" && cfg.config === null ? <EnableInvites node={node} groups={cfg.groups} /> : null}
							{node && cfg.status === "ok" && cfg.config && form ? <InviteFields form={form} setForm={setForm} config={cfg.config} groups={cfg.groups} device={device} /> : null}
							{error ? <Caption1 role="alert" className={styles.error}><MessageText text={error} /></Caption1> : null}
						</>}
					</DialogContent>
					<DialogActions>
						<Button onClick={onClose} disabled={busy}>{created ? t("settings.close") : t("signing.cancel")}</Button>
						{created ? null : (
							<Button className={styles.action} appearance="primary" icon={busy ? <Spinner size="extra-tiny" /> : <PersonAddRegular />} disabled={!!problem || busy} onClick={() => void create()}
								title={problem && problem !== "inv.loading" ? t(problem) : undefined}>
								{t("inv.create")}
							</Button>
						)}
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

// -------------------------------------------------------------------------------------------------
// Confirm

/** Dialog above the whole app while a redemption waits: label, peer, groups, yes or no. */
function ConfirmLayer() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const nodes = useStore(network.nodes)
	const list = useStore(pendingList)
	const name = useNodeName()
	const now = useNow(500)
	const [busy, setBusy] = useState(false)
	const p = list.find((x) => pendingLeft(x, now) > 0)
	if (!p) return null
	const node = nodes.find((n) => n.id === p.node)
	const peer = peerText(p.peer)
	const decide = async (ok: boolean) => {
		setBusy(true)
		try {
			await network.call(p.node, "admin.invites.confirm", [p.id, peerArg(p.peer), ok])
			notifications?.notify({ intent: ok ? "success" : "info", title: t(ok ? "confirm.yesDone" : "confirm.noDone") })
		} catch (e) {
			const gone = (e as { params?: { code?: unknown } })?.params?.code === "404"
			notifications?.notify({ intent: gone ? "info" : "error", title: t(gone ? "confirm.gone" : "confirm.failed"), body: gone ? undefined : errorText(e, i18n) })
		} finally {
			setBusy(false)
			// the stream reports the end; until then it would be offered again
			pendingList.set((l) => l.filter((x) => !(x.node === p.node && x.id === p.id && x.peer === p.peer)))
		}
	}
	return (
		<Dialog open modalType="alert">
			<DialogSurface style={{ maxWidth: 480 }} aria-label={t("confirm.title")} data-invite-confirm={p.id}>
				<DialogBody>
					<DialogTitle>{t("confirm.title")}</DialogTitle>
					<DialogContent className={styles.form}>
						<Body1>{t(p.label ? "confirm.textLabel" : "confirm.text", { label: p.label ?? "", node: node ? name(node) : "" })}</Body1>
						<div className={styles.row} title={t("inv.peerTip")}><Caption1 className={styles.hint}>{t("confirm.peer")}</Caption1><IdText id={peer} peer /></div>
						<div className={styles.row}><Caption1 className={styles.hint}>{t("confirm.groups")}</Caption1>{p.groups.map((g) => <Badge key={g} appearance="tint" icon={<PeopleTeamRegular />}>{g}</Badge>)}</div>
						<Caption1 className={styles.hint}>{t("confirm.left", { time: countdown(pendingLeft(p, now)) })}</Caption1>
						{list.length > 1 ? <Caption1 className={styles.hint}>{t("confirm.more", { n: list.length - 1 })}</Caption1> : null}
					</DialogContent>
					<DialogActions>
						<Button className={styles.action} appearance="primary" icon={<ShieldCheckmarkRegular />} disabled={busy} onClick={() => void decide(true)}>{t("confirm.yes")}</Button>
						<Button className={styles.action} icon={<ProhibitedRegular />} disabled={busy} onClick={() => void decide(false)}>{t("confirm.no")}</Button>
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

// -------------------------------------------------------------------------------------------------
// List

function RedemptionLine({ r, asks, onGroups, onRevoke }: { r: Redemption, asks: boolean, onGroups?: () => void, onRevoke: () => void }) {
	const styles = useStyles()
	const t = useText()
	return (
		<div className={styles.redeemed} data-redemption="">
			<span title={t("inv.peerTip")}><IdText id={peerText(r.peer)} peer size={200} /></span>
			<Caption1 className={styles.hint}>{t("inv.redeemedAt", { time: timeText(r.time * 1000), until: timeText(r.until * 1000) })}</Caption1>
			{r.groups?.map((g) => <Badge key={g} size="small" appearance="outline" title={t("inv.ownGroups")} data-own-group={g}>{g}</Badge>)}
			<div className={styles.pair}>
				{onGroups ? <Button className={styles.action} size="small" icon={<PeopleTeamRegular />} onClick={onGroups} data-groups="">{t("inv.regroup")}</Button> : null}
				{asks ? <Button size="small" icon={<ProhibitedRegular />} onClick={onRevoke} data-revoke="">{t("inv.revoke")}</Button>
					: <ConfirmButton size="small" icon={<ProhibitedRegular />} onConfirm={onRevoke}>{t("inv.revoke")}</ConfirmButton>}
			</div>
		</div>
	)
}

/** `asks`: revoking opens a question (exclude from the network, too?), so the button needs no second press. */
function InviteItem({ row, asks, onRemove, onClose, onGroups, onRevoke }: {
	row: InviteRow, asks: boolean, onRemove: () => void, onClose?: () => void, onGroups?: (r: Redemption) => void, onRevoke: (peer?: string) => void,
}) {
	const styles = useStyles()
	const t = useText()
	const i = row.info
	const flags = [row.device ? t("inv.flag.device") : "", row.confirm ? t("inv.flag.confirm") : "", row.mutual && !row.device ? t("inv.flag.mutual") : "", i.anywhere ? t("inv.flag.anywhere") : ""].filter(Boolean)
	const state = row.state === "open" ? t("inv.state.open", { n: i.uses, time: timeText(i.expires * 1000) }) : t(`inv.state.${row.state}`)
	return (
		<div className={mergeClasses(styles.item, row.state !== "open" && row.active.length === 0 ? styles.dim : undefined)} data-invite={i.id} data-invite-state={row.state}>
			<div className={styles.row}>
				{row.device ? <PhoneLaptopRegular /> : <TicketDiagonalRegular />}
				<Text weight="semibold" className={styles.grow} truncate wrap={false}>{i.label ?? t("inv.unnamed", { id: i.id.slice(0, 6) })}</Text>
				{i.groups.map((g) => <Badge key={g} size="small" appearance="tint">{g}</Badge>)}
				{closable(row) && onClose ? <Button size="small" icon={<LockClosedRegular />} onClick={onClose} data-close="">{t("inv.close")}</Button> : null}
				{row.active.length > 1 ? <ConfirmButton size="small" icon={<ProhibitedRegular />} onConfirm={() => onRevoke()}>{t("inv.revokeAll")}</ConfirmButton> : null}
				{removable(row) ? <ConfirmButton size="small" appearance="subtle" icon={<DeleteRegular />} onConfirm={onRemove}>{t("inv.remove")}</ConfirmButton> : null}
			</div>
			<Caption1 className={styles.hint} style={{ paddingLeft: 28 }}>{[state, ...flags].join(" · ")}</Caption1>
			{closable(row) ? <Caption1 className={styles.hint} style={{ paddingLeft: 28 }}>{t("inv.revokeCloses")}</Caption1> : null}
			{row.active.map((r) => <RedemptionLine key={r.peer} r={r} asks={asks} onGroups={onGroups && !row.device ? () => onGroups(r) : undefined} onRevoke={() => onRevoke(r.peer)} />)}
		</div>
	)
}

/** The invitations of one node: open, used, expired; redemptions with revoke. */
function NodeInvites({ node, title }: { node: NodeEntry, title?: string }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const pending = useStore(pendingList)
	const [list, setList] = useState<InviteInfo[]>()
	const [error, setError] = useState<unknown>()
	const [n, setN] = useState(0)
	const [asked, setAsked] = useState<{ id: string, peer: string }>()
	const [regroup, setRegroup] = useState<{ info: InviteInfo, r: Redemption }>()
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	const leads = useKeyStatus(node)?.role === "leads"
	const exclude = useExclude(node)
	const reload = () => setN((x) => x + 1)
	useEffect(() => {
		let live = true
		const load = () => void network.call(node.id, "admin.invites.ls", []).then((l) => { if (live) { setList(l as InviteInfo[]); setError(undefined) } }, (e: unknown) => { if (live) setError(e) })
		load()
		const timer = setInterval(load, 10_000)
		return () => { live = false; clearInterval(timer) }
		// a decided redemption changes the list: loaded again when the waiting ones change
	}, [network, node.id, n, pending.length])
	const act = async (method: string, args: unknown[], done: string) => {
		try {
			const r = await network.call(node.id, method, args)
			notifications?.notify({ intent: "success", title: t(done, { n: typeof r === "number" ? r : 0 }) })
		} catch (e) {
			notifications?.notify({ intent: "error", title: t("inv.actionFailed"), body: errorText(e, i18n) })
		}
		reload()
	}
	const revoke = (id: string, peer?: string) => act("admin.invites.revoke", peer ? [id, peerArg(peer)] : [id], "inv.revoked")
	const rows = inviteRows(list ?? [], Date.now() / 1000)
	return (
		<div className={styles.form} style={{ gap: 6 }} data-node-invites={node.peer}>
			{title ? <Caption1 className={styles.hint}>{title}</Caption1> : null}
			<div className={styles.card}>
				{error !== undefined ? <Caption1 className={styles.error} style={{ padding: "10px 0" }}><MessageText text={errorText(error, i18n)} /></Caption1>
					: list === undefined ? <Spinner size="tiny" style={{ padding: 10 }} />
						: rows.length === 0 ? <Caption1 className={styles.hint} style={{ padding: "18px 0" }}>{t("inv.none")}</Caption1>
							: rows.map((r) => (
								<InviteItem key={r.info.id} row={r} asks={leads}
									onRemove={() => void act("admin.invites.remove", [r.info.id], "inv.removed")}
									onClose={invites(node, "admin.invites.close") ? () => void act("admin.invites.close", [r.info.id], "inv.closed") : undefined}
									onGroups={invites(node, "admin.invites.regroup") ? (x) => setRegroup({ info: r.info, r: x }) : undefined}
									onRevoke={(peer) => { if (leads && peer) setAsked({ id: r.info.id, peer: peerText(peer) }); else void revoke(r.info.id, peer) }} />
							))}
			</div>
			{regroup ? <GroupsDialog node={node} {...regroup} onDone={reload} onClose={() => setRegroup(undefined)} /> : null}
			{asked ? <RevokeDialog name={idLabel(asked.peer, hidden, names)} onClose={() => setAsked(undefined)}
				onRevoke={async (out) => { await revoke(asked.id, asked.peer); if (out) await exclude(asked.peer) }} /> : null}
		</div>
	)
}

/** Section "Einladungen" of the area "Access": the invitations of every node that invites. */
export function InvitesSection() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const name = useNodeName()
	const nodes = useStore(network.nodes).filter((n) => invites(n, "admin.invites.ls"))
	return (
		<div className={styles.form} style={{ gap: 6 }} data-access-section="invites">
			<div className={styles.row}>
				<Text weight="semibold" className={styles.grow}>{t("inv.listTitle")}</Text>
				<HelpButton guide="invite" />
				<Button size="small" icon={<TicketDiagonalRegular />} onClick={() => acceptOpen.set({})}>{t("accept.title")}</Button>
				<Button size="small" icon={<PhoneLaptopRegular />} onClick={() => inviteOpen.set({ device: true })}>{t("inv.deviceTitle")}</Button>
			</div>
			{nodes.length === 0 ? <Caption1 className={styles.hint}>{t("inv.noNode")}</Caption1> : null}
			{nodes.map((n) => <NodeInvites key={n.id} node={n} title={nodes.length > 1 ? name(n) : undefined} />)}
		</div>
	)
}

/** The sections "Own devices" and "Network key" of the area "Access". */
export function NetworkSections() {
	const name = useNodeName()
	return <><DevicesSection name={name} /><NetworkKeySection name={name} /></>
}

// -------------------------------------------------------------------------------------------------
// Accept

/** Reads the pasted invitation in the Rust part, a moment after typing. */
function useInspect(text: string): InviteInspect | "invalid" | undefined {
	const invite = useService(InviteServiceIdentity)
	const [info, setInfo] = useState<InviteInspect | "invalid">()
	useEffect(() => {
		if (!text.trim()) { setInfo(undefined); return }
		if (!looksLikeInvite(text)) { setInfo("invalid"); return }
		let live = true
		const timer = setTimeout(() => void invite.inspect(text.trim()).then((i) => { if (live) setInfo(i) }, () => { if (live) setInfo("invalid") }), 200)
		return () => { live = false; clearTimeout(timer) }
	}, [invite, text])
	return info
}

/** Who invites, until when, and what the invitation asks for. */
function InspectView({ info, profile }: { info: InviteInspect, profile?: string }) {
	const styles = useStyles()
	const t = useText()
	const expired = info.expires * 1000 <= Date.now()
	return (
		<div className={styles.box} data-invite-inspect="">
			<div className={styles.row} title={t("inv.peerTip")}><Caption1 className={styles.hint}>{t("accept.from")}</Caption1><IdText id={info.peer} peer /></div>
			<Caption1 className={expired ? styles.error : styles.hint}>{t(expired ? "accept.expired" : "accept.until", { time: timeText(info.expires * 1000) })}</Caption1>
			<div className={styles.chips}>
				{info.device ? <Badge appearance="tint" icon={<PhoneLaptopRegular />}>{t("inv.flag.device")}</Badge> : null}
				{info.confirm ? <Badge appearance="tint" icon={<ShieldCheckmarkRegular />}>{t("inv.flag.confirm")}</Badge> : null}
				{info.mutual && !info.device ? <Badge appearance="tint">{t("inv.flag.mutual")}</Badge> : null}
				{info.net ? <Badge appearance="tint">{t("accept.withNet")}</Badge> : null}
			</div>
			{profile && profile !== info.profile ? <Caption1 className={styles.error}>{t("accept.otherProfile", { want: info.profile, have: profile })}</Caption1> : null}
		</div>
	)
}

/** While it is redeemed; with `confirm` the inviting node waits for its person. */
function Waiting({ confirm, since }: { confirm: boolean, since: number }) {
	const styles = useStyles()
	const t = useText()
	const now = useNow(500)
	return (
		<div className={styles.box} data-invite-waiting="">
			<div className={styles.row}><Spinner size="tiny" /><Text weight="semibold">{t(confirm ? "accept.waitConfirm" : "accept.redeeming")}</Text></div>
			{confirm ? <Caption1 className={styles.hint}>{t("confirm.left", { time: countdown(Math.max(0, since + 110_000 - now)) })}</Caption1> : null}
		</div>
	)
}

/** After accepting: what the node may do now, counter-token, own device. */
function Accepted({ result, held }: { result: AcceptResult, held?: HeldInfo }) {
	const styles = useStyles()
	const t = useText()
	return (
		<div className={styles.form} data-invite-accepted="">
			<div className={styles.row}>
				<CheckmarkCircleFilled fontSize={24} style={{ color: tokens.colorPaletteGreenForeground1 }} />
				<Text weight="semibold">{t("accept.done")}</Text>
			</div>
			<div className={styles.row} title={t("inv.peerTip")}><Caption1 className={styles.hint}>{t("accept.from")}</Caption1><IdText id={peerText(result.peer)} peer /></div>
			{held ? <>
				<div className={styles.row}>
					<Caption1 className={styles.hint}>{t("accept.mayNow")}</Caption1>
					{held.groups.map((g) => <Badge key={g} appearance="tint" icon={<PeopleTeamRegular />}>{g}</Badge>)}
				</div>
				{held.expiresMs ? <Caption1 className={styles.hint}>{t("accept.tokenUntil", { time: timeText(held.expiresMs) })}{held.anywhere ? ` · ${t("inv.flag.anywhere")}` : ""}</Caption1> : null}
			</> : null}
			<Caption1 className={styles.hint}>{t(result.back ? "accept.backYes" : "accept.backNo")}</Caption1>
			{result.device ? <Caption1 className={styles.hint}>{t("accept.deviceYes")}</Caption1> : null}
		</div>
	)
}

/**
 * Before an invitation for an own device is accepted (SPEC 2): whoever wrote it set the bit, so the
 * person here says that the inviting node is theirs.
 */
function DeviceConsent({ checked, onChange }: { checked: boolean, onChange: (own: boolean) => void }) {
	const styles = useStyles()
	const t = useText()
	return (
		<div className={styles.box} data-device-consent="">
			<Caption1>{t("accept.deviceWarn")}</Caption1>
			<Checkbox label={t("accept.deviceOwn")} checked={checked} onChange={(_, d) => onChange(d.checked === true)} />
		</div>
	)
}

/** Accepts an invitation at a node of the app, with `device` as an own device; reasons when it fails. */
async function accept(network: INetworkService, invite: IInviteService, node: NodeEntry, text: string, back: string[], device: boolean): Promise<{ result: AcceptResult, held?: HeldInfo }> {
	const call = (own: boolean) => network.call(node.id, "admin.invites.accept", acceptArgs(text, back, own)) as Promise<AcceptResult>
	const result = await call(device).catch((e: unknown) => {
		if (device && olderAccept(e)) return call(false)
		throw e
	})
	const held = node.kind === "local" ? await invite.heldInfo(node.to, result.ref).catch(() => undefined) : undefined
	return { result, held }
}

/** Why accepting failed, as text. */
function acceptError(e: unknown, t: (k: string, p?: Record<string, string | number>) => string, i18n: II18nService | undefined): string {
	const p = acceptProblem(e)
	return p ? t(p.key, p.params) : errorText(e, i18n)
}

function AcceptDialog() {
	const open = useStore(acceptOpen)
	return open ? <Accept initial={open.text} onClose={() => acceptOpen.set(undefined)} /> : null
}

function Accept({ initial, onClose }: { initial?: string, onClose: () => void }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const invite = useService(InviteServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const { list, node, pick } = useNodeChoice("admin.invites.accept")
	const [text, setText] = useState(initial ?? "")
	const info = useInspect(text)
	const [cfg] = useInviteConfig(node)
	const [back, setBack] = useState<string[]>([])
	const [mine, setMine] = useState(false)
	useEffect(() => setMine(false), [text])
	const [waiting, setWaiting] = useState<number>()
	const [done, setDone] = useState<{ result: AcceptResult, held?: HeldInfo }>()
	const [error, setError] = useState<string>()
	const ok = info && info !== "invalid" ? info : undefined
	const own = cfg.status === "ok" ? cfg.config : undefined
	const profile = typeof node?.status.profile === "string" ? node.status.profile : undefined
	const blocked = !node || !ok || ok.expires * 1000 <= Date.now() || (profile !== undefined && profile !== ok.profile) || (ok.device && (own === null || !mine))
	const go = async () => {
		if (!node || !ok) return
		setError(undefined)
		setWaiting(Date.now())
		try {
			setDone(await accept(network, invite, node, text.trim(), ok.mutual && !ok.device ? back : [], ok.device))
		} catch (e) {
			setError(acceptError(e, t, i18n))
		} finally {
			setWaiting(undefined)
		}
	}
	return (
		<Dialog open onOpenChange={(_, d) => { if (!d.open && waiting === undefined) onClose() }} modalType={waiting !== undefined ? "alert" : "modal"}>
			<DialogSurface style={{ maxWidth: 520 }} aria-label={t("accept.title")} data-accept-dialog="">
				<DialogBody>
					<DialogTitle action={<HelpButton guide="connect" before={onClose} />}>{t("accept.title")}</DialogTitle>
					<DialogContent className={styles.form}>
						{done ? <Accepted {...done} /> : <>
							<Field label={t("accept.text")} hint={t("accept.textHint")}
								validationState={info === "invalid" ? "error" : undefined} validationMessage={info === "invalid" ? t("accept.invalid") : undefined}>
								<SecretArea value={text} rows={3} label={t("accept.text")} placeholder="ali1… / alligator://invite/ali1…" onChange={setText} />
							</Field>
							{ok ? <InspectView info={ok} profile={profile} /> : null}
							{list.length === 0 ? (
								<div className={styles.box}>
									<Caption1 className={styles.hint}>{t("accept.noNode")}</Caption1>
									<div><Button icon={<PersonAddRegular />} onClick={() => { onClose(); joinOpen.set({ text }) }}>{t("join.title")}</Button></div>
								</div>
							) : <NodePicker list={list} node={node} onPick={pick} label={t("accept.with")} />}
							{ok?.device ? <DeviceConsent checked={mine} onChange={setMine} /> : null}
							{ok?.device && own === null && node ? <>
								<Caption1 className={styles.error}>{t("accept.needsInvite")}</Caption1>
								<EnableInvites node={node} groups={cfg.status === "ok" ? cfg.groups : []} />
							</> : null}
							{ok?.mutual && !ok.device && cfg.status === "ok" ? (
								own ? (
									<Field label={t("accept.back")} hint={t("accept.backHint")}>
										<div className={styles.checks}>
											{own.groups.map((g) => (
												<Checkbox key={g} label={g} checked={back.includes(g)} disabled={!back.includes(g) && back.length >= 4}
													onChange={(_, d) => setBack((b) => d.checked ? [...b, g] : b.filter((x) => x !== g))} />
											))}
										</div>
									</Field>
								) : <Caption1 className={styles.hint}>{t("accept.backOff")}</Caption1>
							) : null}
							{waiting !== undefined && ok ? <Waiting confirm={ok.confirm} since={waiting} /> : null}
							{error ? <Caption1 role="alert" className={styles.error} data-accept-error=""><MessageText text={error} /></Caption1> : null}
						</>}
					</DialogContent>
					<DialogActions>
						<Button onClick={onClose} disabled={waiting !== undefined}>{done ? t("settings.close") : t("signing.cancel")}</Button>
						{done ? null : (
							<Button appearance="primary" icon={waiting !== undefined ? <Spinner size="extra-tiny" /> : <CheckmarkCircleRegular />} disabled={blocked || waiting !== undefined} onClick={() => void go()}>
								{t("accept.go")}
							</Button>
						)}
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

// -------------------------------------------------------------------------------------------------
// Join a network

type StepState = "todo" | "busy" | "done" | "failed"
const JOIN_STEPS = ["node", "start", "connect", "accept"] as const

/** A port nobody here listens on yet: after the highest in the configs and addresses of the started nodes. */
async function freeListen(run: { nodes: { get(): RunNode[] }, readConfig(path: string, quiet?: boolean): Promise<string> }): Promise<string> {
	const started = run.nodes.get()
	const lists = await Promise.all(started.map((n) => run.readConfig(n.path, true).then((text) => {
		const l = (JSON.parse(text) as { listen?: unknown }).listen
		return Array.isArray(l) ? l.filter((x): x is string => typeof x === "string") : []
	}, () => [] as string[])))
	const used = [...lists.flat(), ...started.flatMap((n) => n.addresses.map((a) => {
		const m = /^(?:\[[^\]]+\]|[^:]+):(\d+)$/.exec(a)
		return m ? `/ip4/127.0.0.1/tcp/${m[1]}` : a
	}))]
	return nextListen(used.filter((a) => a.startsWith("/"))) || "/ip4/127.0.0.1/tcp/4100"
}

function JoinDialog() {
	const open = useStore(joinOpen)
	return open ? <Join initial={open.text} onClose={() => joinOpen.set(undefined)} /> : null
}

/**
 * Wizard "Einem Netz beitreten" (PLANUNG 68.6): an invitation with the app key → a new node in its own
 * folder (app key and profile from the invitation, in the Rust part), started, connected, and it accepts.
 */
function Join({ initial, onClose }: { initial?: string, onClose: () => void }) {
	const styles = useStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const invite = useService(InviteServiceIdentity)
	const shell = useService(ShellServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const [text, setText] = useState(initial ?? "")
	const info = useInspect(text)
	const ok = info && info !== "invalid" ? info : undefined
	const [dir, setDir] = useState("")
	const [lan, setLan] = useState(false)
	const [more, setMore] = useState(false)
	const [deviceGroups, setDeviceGroups] = useState(t("join.deviceGroupsDefault"))
	const [mine, setMine] = useState(false)
	useEffect(() => setMine(false), [text])
	const [steps, setSteps] = useState<Record<string, StepState>>({})
	const [error, setError] = useState<string>()
	const [waiting, setWaiting] = useState<number>()
	const [done, setDone] = useState<{ result: AcceptResult, held?: HeldInfo }>()
	const busy = Object.values(steps).includes("busy")
	const started = Object.keys(steps).length > 0
	useEffect(() => { void run.suggestDir(t("join.dirName")).then((d) => { if (d) setDir((cur) => cur || d) }) }, [run])
	const step = async <T,>(name: string, f: () => Promise<T>): Promise<T> => {
		setSteps((s) => ({ ...s, [name]: "busy" }))
		try {
			const v = await f()
			setSteps((s) => ({ ...s, [name]: "done" }))
			return v
		} catch (e) {
			setSteps((s) => ({ ...s, [name]: "failed" }))
			throw e
		}
	}
	const ready = !!ok && ok.net && ok.expires * 1000 > Date.now() && dir.trim() !== "" && (!ok.device || (mine && words(deviceGroups).length > 0))
	const go = async () => {
		if (!ok) return
		setError(undefined)
		const invitation = text.trim()
		try {
			const path = await step("node", async () => {
				const listen = await freeListen(run)
				const p = await run.init({ dir: dir.trim(), appKey: "", profile: ok.profile, listen: [listen], roots: [], accessTemplate: t("run.accessTemplate"), invite: invitation })
				const config = JSON.parse(await run.readConfig(p)) as Record<string, unknown>
				// an own device sends its root back: it needs invitations itself (SPEC 2, EL23)
				const next = { ...withLan(config, lan), ...(ok.device ? { invite: inviteConfig(words(deviceGroups)) } : {}) }
				await run.writeConfig(p, JSON.stringify(next, null, "\t") + "\n")
				return p
			})
			await step("start", async () => {
				const s = await run.start({ path, engine: "rust" })
				await until(async () => {
					await run.refresh()
					const n = run.nodes.get().find((x) => x.id === s.id)
					if (n?.state === "failed" || n?.state === "ended") throw n.error ?? new Error(n.state)
					return n?.state === "running" ? n : undefined
				}, 20_000)
			})
			const entry = await step("connect", () => until(async () => network.nodes.get().find((n) => n.kind === "local" && samePath(n.to, path))
				?? await network.connect({ kind: "local", node: path }, true).catch(() => undefined), 20_000))
			const r = await step("accept", async () => {
				setWaiting(Date.now())
				try {
					return await accept(network, invite, entry, invitation, [], ok.device)
				} finally {
					setWaiting(undefined)
				}
			})
			setDone(r)
		} catch (e) {
			setError(acceptError(e, t, i18n))
		}
	}
	const icon = (s: StepState | undefined) => s === "busy" ? <Spinner size="extra-tiny" /> : s === "done"
		? <CheckmarkCircleRegular style={{ color: tokens.colorPaletteGreenForeground1 }} />
		: s === "failed" ? <DismissCircleRegular style={{ color: tokens.colorPaletteRedForeground1 }} /> : <CircleRegular style={{ color: tokens.colorNeutralForeground3 }} />
	return (
		<Dialog open onOpenChange={(_, d) => { if (!d.open && !busy) onClose() }} modalType={busy ? "alert" : "modal"}>
			<DialogSurface style={{ maxWidth: 520 }} aria-label={t("join.title")} data-join-dialog="">
				<DialogBody>
					<DialogTitle action={<HelpButton guide="connect" before={onClose} />}>{t("join.title")}</DialogTitle>
					<DialogContent className={styles.form}>
						{done ? <Accepted {...done} /> : started ? (
							<div className={styles.steps} role="list" aria-label={t("wizard.progress")}>
								{JOIN_STEPS.map((s) => <div key={s} className={styles.step} role="listitem" data-step={s} data-state={steps[s] ?? "todo"}>{icon(steps[s])}<Body1>{t("join.step." + s)}</Body1></div>)}
								{waiting !== undefined && ok ? <Waiting confirm={ok.confirm} since={waiting} /> : null}
								{error ? <Caption1 role="alert" className={styles.error}><MessageText text={error} /></Caption1> : null}
							</div>
						) : <>
							<Body1>{t("join.intro")}</Body1>
							<Field label={t("accept.text")} validationState={info === "invalid" || (ok && !ok.net) ? "error" : undefined}
								validationMessage={info === "invalid" ? t("accept.invalid") : ok && !ok.net ? t("join.noNet") : undefined}>
								<SecretArea value={text} rows={3} label={t("accept.text")} placeholder="ali1… / alligator://invite/ali1…" onChange={setText} />
							</Field>
							{ok ? <InspectView info={ok} /> : null}
							<Field label={t("wizard.dir")} required>
								<PathInput kind="folder" value={dir} placeholder={"C:\\…\\network"} onChange={(_, d) => setDir(d.value)} onPick={setDir} />
							</Field>
							{ok?.device ? <>
								<Field label={t("join.deviceGroups")} hint={t("join.deviceGroupsHint")}>
									<Input value={deviceGroups} onChange={(_, d) => setDeviceGroups(d.value)} />
								</Field>
								<DeviceConsent checked={mine} onChange={setMine} />
							</> : null}
							<Button className={styles.more} appearance="transparent" size="small" icon={more ? <ChevronDownRegular /> : <ChevronRightRegular />} onClick={() => setMore(!more)}>{t("wizard.advanced")}</Button>
							{more ? (
								<div className={styles.box}>
									<Switch checked={lan} label={t("lan.label")} onChange={(_, d) => setLan(d.checked)} />
									<Caption1 className={styles.hint}>{t("lan.hint")}</Caption1>
								</div>
							) : null}
						</>}
					</DialogContent>
					<DialogActions>
						{done ? <>
							<Button appearance="primary" onClick={() => { onClose(); shell.selectWorkspace("overview") }}>{t("wizard.toOverview")}</Button>
						</> : started && error ? <>
							<Button appearance="primary" onClick={() => { setSteps({}); setError(undefined) }}>{t("wizard.back")}</Button>
							<Button onClick={onClose}>{t("wizard.cancel")}</Button>
						</> : <>
							<Button appearance="primary" disabled={!ready || started} onClick={() => void go()}>{t("join.go")}</Button>
							<Button disabled={busy} onClick={onClose}>{t("wizard.cancel")}</Button>
						</>}
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

// -------------------------------------------------------------------------------------------------

/**
 * Extension "Invitations": the dialogs above the whole app, the watch of waiting redemptions (the app comes
 * to the front), links that opened the app, and the commands of the palette.
 */
export const invitesExtension = defineService({
	friendlyName: "invites",
	consumes: [ShellServiceIdentity, NetworkServiceIdentity, InviteServiceIdentity, CommandServiceIdentity],
	optional: [NotificationServiceIdentity, I18nServiceIdentity],
	factory: (shell: IShellService, network: INetworkService, invite: IInviteService, commands: ICommandService,
		notifications?: INotificationService, i18n?: II18nService): IDisposable => {
		const watch = watchPending(network, (p) => {
			notifications?.notify({ intent: "warning", title: i18n?.t("confirm.waiting") ?? "waiting", body: p.label ?? undefined })
			invite.front()
		})
		recheck = () => watch.check()
		const offPending = watch.pending.subscribe(() => pendingList.set(watch.pending.get()))
		// a link (deep link) opens the dialog to accept it
		const takeLink = () => {
			const l = invite.link.get()
			if (!l) return
			invite.link.set(undefined)
			acceptOpen.set({ text: l })
		}
		const offLink = invite.link.subscribe(takeLink)
		takeLink()
		const list = [
			shell.addFullscreen({ key: "invite-dialog", component: InviteDialog }),
			shell.addFullscreen({ key: "invite-accept", component: AcceptDialog }),
			shell.addFullscreen({ key: "invite-join", component: JoinDialog }),
			shell.addFullscreen({ key: "invite-confirm", component: ConfirmLayer, order: 100 }),
			commands.addCommand({ id: "ui.invite", title: "inv.title", description: "open the dialog to invite someone", execute: () => inviteOpen.set({}) }),
			commands.addCommand({ id: "ui.inviteDevice", title: "inv.deviceTitle", description: "open the dialog to add an own device", execute: () => inviteOpen.set({ device: true }) }),
			commands.addCommand({
				id: "ui.acceptInvite", title: "accept.title", description: "open the dialog to accept an invitation",
				args: [{ name: "text", description: "invitation text or link", type: "string" }],
				execute: (args) => acceptOpen.set({ text: typeof args.text === "string" ? args.text : undefined }),
			}),
			commands.addCommand({ id: "ui.joinNetwork", title: "join.title", description: "open the wizard to join a network with an invitation", execute: () => joinOpen.set({}) }),
		]
		return {
			dispose: () => {
				offPending()
				offLink()
				watch.dispose()
				recheck = () => {}
				list.forEach((d) => d.dispose())
			},
		}
	},
})
