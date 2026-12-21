/**
 * Workspace "Signing" (PLANUNG 61, step 5.3): root file, tokens and tickets like `alligator root|token|
 * ticket`. Every key stays in the Rust part: the passphrase goes there once to unlock and is cleared
 * here right after; an unlocked root locks itself after 15 minutes without use.
 */
import { useEffect, useState } from "react"
import {
	Button, Caption1, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, Radio, RadioGroup, Switch, Text, Tooltip, tokens,
} from "@fluentui/react-components"
import { DocumentSearchRegular, KeyMultipleRegular, KeyRegular, LockClosedRegular, LockOpenRegular, QrCodeRegular, ShieldDismissRegular, SignatureRegular, TicketDiagonalRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	ConnectionServiceIdentity, SettingsServiceIdentity, ShellServiceIdentity, SigningServiceIdentity,
	type IShellService, type IssuedToken, type RootInfo, type Revoked, type TicketInfo, type TokenInfo,
} from "../core/identities.ts"
import { words } from "../services/admin-forms.ts"
import { expiryFromDays, LAST_ROOT_KEY, locksIn, MAX_TOKEN_DAYS, rootFor, svgDataUrl } from "../services/signing-forms.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { CodeEditor } from "../shell/code-editor.tsx"
import { useAction } from "./access-panels.tsx"
import { ConfirmButton, IdInput, IdText, LongText, SecretInput, shortId, timeText, useHideIds, useSelectedNode, useViewStyles } from "./node-view.tsx"
import { MASK } from "../services/privacy.ts"
import { NODE_JSON, PathInput } from "./path-input.tsx"
import { generatePassphrase, PASSPHRASE_MIN } from "../services/passphrase.ts"
import { RootBackupButton } from "./root-backup.tsx"

/** Own peer IDs of the app (`pq`, `classic`), or undefined (browser preview). */
export function useOwnPeers(): { pq: string, classic: string } | undefined {
	const connection = useOptionalService(ConnectionServiceIdentity)
	const [peers, setPeers] = useState<{ pq: string, classic: string }>()
	useEffect(() => {
		if (connection?.available) void connection.appInfo().then((i) => setPeers({ pq: i.peer, classic: i.peerClassic }), () => {})
	}, [connection])
	return peers
}

/** Panel "Keys": create a root file, unlock and lock roots. */
export function KeysPanel() {
	const hideIds = useHideIds()
	const styles = useViewStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const roots = useStore(signing.roots)
	const selected = useStore(signing.selected)
	const { id, network } = useSelectedNode()
	const action = useAction()
	const settings = useOptionalService(SettingsServiceIdentity)
	const [path, setPath] = useState(() => settings?.get<string>(LAST_ROOT_KEY, "") ?? "")
	const [passphrase, setPassphrase] = useState("")
	const [repeat, setRepeat] = useState("")
	const [profile, setProfile] = useState<"pq" | "classic">("pq")
	const [mode, setMode] = useState<"unlock" | "create">("unlock")
	const creating = mode === "create"
	const mismatch = creating && repeat !== "" && repeat !== passphrase
	const [generated, setGenerated] = useState(false)
	const [checking, setChecking] = useState(false)
	const checkCopy = (_: unknown, copy: string) => { setMode("unlock"); setPath(copy); setPassphrase(""); setRepeat(""); setChecking(true) }
	const short = creating && passphrase !== "" && [...passphrase].length < PASSPHRASE_MIN
	const ready = path.trim() !== "" && passphrase !== "" && (!creating || (repeat === passphrase && !short))
	const submit = () => {
		const pass = passphrase
		setPassphrase("")
		setRepeat("")
		void action.run(creating ? "signing.rootCreated" : "signing.unlocked",
			async () => settings?.set(LAST_ROOT_KEY, (await (creating ? signing.createRoot(path, profile, pass) : signing.unlock(path, pass))).path))
	}
	return (
		<div className={styles.root}>
			<Caption1 className={styles.hint}>{t("signing.keysHint")}</Caption1>
			{roots.length === 0 ? <Caption1 className={styles.hint}>{t("signing.noneUnlocked")}</Caption1> : null}
			{roots.map((r) => (
				<div key={r.path} className={styles.item} style={{ cursor: "pointer", outline: r.path === selected ? `1px solid ${tokens.colorBrandStroke1}` : undefined }}
					onClick={() => signing.selected.set(r.path)}>
					<LockOpenRegular />
					<div className={styles.grow}>
						<Tooltip content={hideIds ? MASK : r.path} relationship="description"><Text weight="semibold" truncate wrap={false}>{r.path.split(/[\\/]/).pop()}</Text></Tooltip>
						<div className={styles.row}>
							<IdText id={r.rootId} keep={14} />
						</div>
						<Caption1 className={styles.hint}>{r.profile} · {t("signing.locksIn", { time: locksIn(r.locksInS) })}</Caption1>
						{id !== undefined ? (
							<Button size="small" appearance="transparent" icon={<KeyRegular />} disabled={action.busy} onClick={(e) => {
								e.stopPropagation()
								void action.run("roots.added", () => network.admin(id, "roots.add", r.pqKey ? [r.rootId, r.pqKey] : [r.rootId]))
							}}>
								{t("signing.rootToNode")}
							</Button>
						) : null}
					</div>
					<RootBackupButton size="small" appearance="subtle" iconOnly root={r.path} onDone={checkCopy} />
					<Tooltip content={t("signing.lock")} relationship="label">
						<Button size="small" appearance="subtle" icon={<LockClosedRegular />} onClick={(e) => {
							e.stopPropagation()
							void action.run("signing.locked", () => signing.lock(r.path))
						}} />
					</Tooltip>
				</div>
			))}
			<div className={styles.section}>
				<RadioGroup layout="horizontal" value={mode} onChange={(_, d) => setMode(d.value as "unlock" | "create")}>
					<Radio value="unlock" label={t("signing.modeUnlock")} />
					<Radio value="create" label={t("signing.modeCreate")} />
				</RadioGroup>
				<Field label={t("signing.rootFile")} hint={creating ? t("signing.rootFileNewHint") : t("signing.rootFileHint")}>
					<PathInput kind={creating ? "save" : "open"} filter={["Root", ["root"]]} value={path} placeholder={"C:\\…\\root.root"} onChange={(_, d) => { setPath(d.value); setChecking(false) }} onPick={(p) => { setPath(p); setChecking(false) }} />
				</Field>
				{creating ? (
					<RadioGroup layout="horizontal" value={profile} onChange={(_, d) => setProfile(d.value as "pq" | "classic")}>
						<Radio value="pq" label={t("signing.profilePq")} />
						<Radio value="classic" label={t("signing.profileClassic")} />
					</RadioGroup>
				) : null}
				<Field label={t("signing.passphrase")} validationMessage={short ? t("error.passphraseShort") : undefined}>
					<SecretInput key={generated ? "generated" : "typed"} revealed={generated} value={passphrase} onChange={(_, d) => { setPassphrase(d.value); setGenerated(false) }}
						onGenerate={creating ? () => { const p = generatePassphrase(); setPassphrase(p); setRepeat(p); setGenerated(true) } : undefined}
						onKeyDown={(e) => { if (e.key === "Enter" && ready && !creating) submit() }} />
				</Field>
				{creating && !generated ? (
					<Field label={t("signing.passphraseRepeat")} validationMessage={mismatch ? t("signing.passphraseMismatch") : undefined}>
						<SecretInput value={repeat} onChange={(_, d) => { setRepeat(d.value); setGenerated(false) }} />
					</Field>
				) : null}
				{creating && generated ? <Caption1 className={styles.hint}>{t("passphrase.generated")}</Caption1> : null}
				{checking && !creating ? <Caption1 className={styles.hint}>{t("backup.checkHint")}</Caption1> : null}
				<div className={styles.row}>
					<Button appearance="primary" icon={creating ? <KeyMultipleRegular /> : <LockOpenRegular />} disabled={!ready || action.busy} onClick={() => { setChecking(false); submit() }}>
						{creating ? t("signing.create") : t("signing.unlock")}
					</Button>
					{!creating ? <RootBackupButton root={path} disabled={action.busy} onDone={checkCopy} /> : null}
				</div>
				<Caption1 className={styles.hint}>{t("signing.passphraseNote")}</Caption1>
			</div>
		</div>
	)
}

/** Small dialog: the passphrase of a root file, sent once to the Rust part to unlock it, then cleared. */
export function PassphraseDialog({ open, path, onClose, onUnlocked }: { open: boolean, path: string, onClose: () => void, onUnlocked: (root: RootInfo) => void }) {
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const [pass, setPass] = useState("")
	const [busy, setBusy] = useState(false)
	const [failed, setFailed] = useState(false)
	const unlock = async () => {
		const p = pass
		setPass("")
		setBusy(true)
		setFailed(false)
		try {
			onUnlocked(await signing.unlock(path, p))
		} catch {
			setFailed(true)
		} finally {
			setBusy(false)
		}
	}
	const close = () => { setPass(""); setFailed(false); onClose() }
	return (
		<Dialog open={open} onOpenChange={(_, d) => { if (!d.open) close() }}>
			<DialogSurface style={{ maxWidth: 420 }}>
				<DialogBody>
					<DialogTitle>{t("signing.passTitle")}</DialogTitle>
					<DialogContent style={{ display: "flex", flexDirection: "column", gap: 8 }}>
						<Caption1>{t("signing.passFor", { file: path.split(/[\\/]/).pop() ?? path })}</Caption1>
						<Field label={t("signing.passphrase")} validationMessage={failed ? t("signing.passWrong") : undefined}>
							<SecretInput autoFocus value={pass} onChange={(_, d) => setPass(d.value)} onKeyDown={(e) => { if (e.key === "Enter" && pass && !busy) void unlock() }} />
						</Field>
					</DialogContent>
					<DialogActions>
						<Button onClick={close}>{t("signing.cancel")}</Button>
						<Button appearance="primary" icon={<SignatureRegular />} disabled={!pass || busy} onClick={() => void unlock()}>{t("signing.sign")}</Button>
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

/** Panel "Issue token": a token for a peer, signed with the selected unlocked root. */
export function IssuePanel() {
	const styles = useViewStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const selected = useStore(signing.selected)
	const roots = useStore(signing.roots)
	const { id, node, network } = useSelectedNode()
	const action = useAction()
	const own = useOwnPeers()
	const [holder, setHolder] = useState("")
	const [rights, setRights] = useState("")
	const [prefixes, setPrefixes] = useState("")
	const [groups, setGroups] = useState("")
	const [days, setDays] = useState("30")
	const [out, setOut] = useState("")
	const [issued, setIssued] = useState<{ token: IssuedToken, holder: string, info?: TokenInfo }>()
	const settings = useOptionalService(SettingsServiceIdentity)
	const [rootPath, setRootPath] = useState(() => settings?.get<string>(LAST_ROOT_KEY, "") ?? "")
	const [asking, setAsking] = useState(false)
	const root = roots.find((r) => r.path === selected)
	const expires = expiryFromDays(days, Date.now())
	const ready = (root !== undefined || rootPath.trim() !== "") && holder.trim() !== "" && expires !== undefined
	const issueWith = (r: RootInfo) => action.run("signing.issued", async () => {
		const token = await signing.issue({
			root: r.path, holder: holder.trim(), rights: words(rights), prefixes: words(prefixes), groups: words(groups),
			expiresMs: expiryFromDays(days, Date.now())!, out: out.trim() || undefined,
		})
		const info = await signing.inspect(token.token, r.rootId).catch(() => undefined)
		setIssued({ token, holder: holder.trim(), info })
	})
	// without an unlocked root the passphrase is asked for right here, in a small dialog
	const issue = () => root ? void issueWith(root) : setAsking(true)
	return (
		<div className={styles.root}>
			{root ? (
				<Caption1 className={styles.hint}>{t("signing.issueWith", { file: root.path.split(/[\\/]/).pop() ?? root.path, profile: root.profile })}</Caption1>
			) : (
				<Field label={t("signing.rootFile")} hint={t("signing.askedWhenSigning")}>
					<PathInput kind="open" filter={["Root", ["root"]]} value={rootPath} placeholder={"C:\\…\\root-pq.root"}
						onChange={(_, d) => setRootPath(d.value)} onPick={setRootPath} />
				</Field>
			)}
			<PassphraseDialog open={asking} path={rootPath.trim()} onClose={() => setAsking(false)}
				onUnlocked={(r) => { settings?.set(LAST_ROOT_KEY, r.path); setAsking(false); void issueWith(r) }} />
			<Field label={t("signing.holder")} hint={t("signing.holderHint")}>
				<div className={styles.row}>
					<IdInput className={styles.grow} value={holder} onChange={(_, d) => setHolder(d.value)} />
					{node ? <Button size="small" onClick={() => setHolder(node.peer)}>{t("signing.thisNode")}</Button> : null}
					{own && root ? <Button size="small" onClick={() => setHolder(root.profile === "classic" ? own.classic : own.pq)}>{t("signing.thisApp")}</Button> : null}
				</div>
			</Field>
			<Field label={t("signing.rights")} hint={t("signing.rightsHint")}><Input value={rights} placeholder="chat.send chat.read" onChange={(_, d) => setRights(d.value)} /></Field>
			<Field label={t("signing.prefixes")} hint={t("signing.prefixesHint")}><Input value={prefixes} placeholder="chat." onChange={(_, d) => setPrefixes(d.value)} /></Field>
			<Field label={t("signing.groups")} hint={t("signing.groupsHint")}><Input value={groups} placeholder="chat" onChange={(_, d) => setGroups(d.value)} /></Field>
			<div className={styles.row}>
				<Field label={t("signing.days")} validationMessage={expires === undefined ? t("signing.daysInvalid", { max: MAX_TOKEN_DAYS }) : undefined}>
					<Input type="number" min={1} max={MAX_TOKEN_DAYS} value={days} style={{ width: 90 }} onChange={(_, d) => setDays(d.value)} />
				</Field>
				<Field label={t("signing.outFile")} className={styles.grow}><Input value={out} placeholder={t("signing.optional")} onChange={(_, d) => setOut(d.value)} /></Field>
			</div>
			<Button appearance="primary" icon={<SignatureRegular />} disabled={!ready || action.busy} onClick={issue}>{t("signing.issue")}</Button>
			{issued ? (
				<div className={styles.section}>
					<Text weight="semibold">
						{t("signing.issuedInfo", { bytes: issued.token.bytes, until: timeText(issued.token.expiresMs) })}
						{issued.token.seal ? ` · ${t("signing.sealed")}` : ""}
					</Text>
					{issued.token.out ? <Caption1 className={styles.hint} style={{ wordBreak: "break-all" }}>{t("signing.writtenTo", { path: issued.token.out })}</Caption1> : null}
					<LongText text={issued.token.token} label={t("signing.token")} />
					{issued.info ? (
						<Field label={t("signing.datalog")}>
							<CodeEditor language="datalog" readOnly value={issued.info.blocks.map((b) => b.code).join("\n\n")} height={140} label={t("signing.datalog")} />
						</Field>
					) : null}
					{id !== undefined && node?.peer === issued.holder ? (
						<Button icon={<TicketDiagonalRegular />} disabled={action.busy}
							onClick={() => void action.run("tokens.added", () => network.admin(id, "tokens.put", [issued.token.token]))}>
							{t("signing.giveToNode")}
						</Button>
					) : null}
				</div>
			) : null}
		</div>
	)
}

/** Panel "Check token": shows a token's blocks as Datalog, restricts it, revokes it. */
export function InspectPanel() {
	const hideIds = useHideIds()
	const styles = useViewStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const roots = useStore(signing.roots)
	const { id, network } = useSelectedNode()
	const action = useAction()
	const [token, setToken] = useState("")
	const [root, setRoot] = useState("")
	const [info, setInfo] = useState<TokenInfo>()
	const [only, setOnly] = useState("")
	const [days, setDays] = useState("")
	const [restricted, setRestricted] = useState<string>()
	const [revoked, setRevoked] = useState<Revoked>()
	const rootText = root.trim() || roots.find((r) => r.path === signing.selected.get())?.rootId || ""
	const signer = info ? rootFor(roots, info.rootId) : undefined
	const inspect = () => void action.run("signing.checked", async () => {
		setRestricted(undefined)
		setRevoked(undefined)
		setInfo(await signing.inspect(token, rootText))
	})
	const restrict = () => void action.run("signing.restricted", async () => {
		const r = await signing.attenuate(token, rootText, words(only), days.trim() ? expiryFromDays(days, Date.now()) : undefined)
		setRestricted(r.token)
	})
	const seal = info?.seal === "valid" ? "signing.sealValid" : info?.seal === "invalid" ? "signing.sealInvalid" : info?.seal === "missing" ? "signing.sealMissing" : undefined
	return (
		<div className={styles.root}>
			<Caption1 className={styles.hint}>{t("signing.inspectHint")}</Caption1>
			<Field label={t("signing.token")} hint={t("signing.tokenHint")}><SecretInput value={token} onChange={(_, d) => setToken(d.value)} /></Field>
			<Field label={t("signing.rootId")} hint={t("signing.rootIdHint")}>
				<IdInput value={root} placeholder={rootText ? (hideIds ? MASK : shortId(rootText, 16)) : undefined} onChange={(_, d) => setRoot(d.value)} />
			</Field>
			<Button appearance="primary" icon={<DocumentSearchRegular />} disabled={!token.trim() || !rootText || action.busy} onClick={inspect}>{t("signing.check")}</Button>
			{info ? (
				<div className={styles.section}>
					<Text weight="semibold">
						{t("signing.checkedInfo", { bytes: info.bytes, blocks: info.blocks.length, until: info.expiresMs ? timeText(info.expiresMs) : t("signing.noExpiry") })}
					</Text>
					{seal ? <Caption1 className={info.seal === "valid" ? styles.hint : styles.error}>{t(seal)}</Caption1> : null}
					{info.blocks.map((b, i) => (
						<div key={b.revocationId} className={styles.section} style={{ borderTop: "none", paddingTop: 0 }}>
							<div className={styles.row}>
								<Text className={styles.grow} size={200}>
									{t(b.kind === "authority" ? "signing.blockAuthority" : "signing.blockAttenuation", { i })} · v{b.version}
								</Text>
								{signer ? (
									<ConfirmButton size="small" appearance="subtle" icon={<ShieldDismissRegular />} disabled={action.busy}
										onConfirm={() => void action.run("signing.revoked", async () => setRevoked(await signing.revoke(signer.path, token, i)))}>
										{t("signing.revoke")}
									</ConfirmButton>
								) : null}
							</div>
							<IdText id={b.revocationId} keep={20} />
							<CodeEditor language="datalog" readOnly value={b.code} height={Math.min(220, 24 + 18 * b.code.split("\n").length)} label={t("signing.datalog")} />
						</div>
					))}
					{signer ? null : <Caption1 className={styles.hint}>{t("signing.revokeNeedsRoot")}</Caption1>}
					{revoked ? (
						<div className={styles.section}>
							<Text>{t("signing.revokedInfo", { seq: revoked.seq, until: revoked.untilMs ? timeText(revoked.untilMs) : t("signing.forever") })}</Text>
							<Caption1 className={styles.hint} style={{ wordBreak: "break-all" }}>{t("signing.writtenTo", { path: revoked.out })}</Caption1>
							{id !== undefined ? (
								<Button icon={<ShieldDismissRegular />} disabled={action.busy}
									onClick={() => void action.run("revocations.added", () => network.admin(id, "revocations.put", [revoked.out]))}>
									{t("signing.revocationToNode")}
								</Button>
							) : null}
						</div>
					) : null}
					<div className={styles.section}>
						<Text weight="semibold">{t("signing.restrict")}</Text>
						<Caption1 className={styles.hint}>{t("signing.restrictHint")}</Caption1>
						<Field label={t("signing.only")}><Input value={only} placeholder="chat.read" onChange={(_, d) => setOnly(d.value)} /></Field>
						<Field label={t("signing.days")} validationMessage={days.trim() && expiryFromDays(days, 0) === undefined ? t("signing.daysInvalid", { max: MAX_TOKEN_DAYS }) : undefined}>
							<Input type="number" min={1} max={MAX_TOKEN_DAYS} value={days} placeholder={t("signing.optional")} style={{ width: 120 }} onChange={(_, d) => setDays(d.value)} />
						</Field>
						<Button disabled={(!only.trim() && !days.trim()) || action.busy} onClick={restrict}>{t("signing.restrictButton")}</Button>
						{restricted ? <LongText text={restricted} label={t("signing.restrictedToken")} /> : null}
					</div>
				</div>
			) : null}
		</div>
	)
}

/** Panel "Ticket": a node's ticket from its `node.json`, or a ticket read back – with QR code. */
export function TicketPanel() {
	const styles = useViewStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const action = useAction()
	const [node, setNode] = useState("")
	const [addrs, setAddrs] = useState("")
	const [staticEk, setStaticEk] = useState(false)
	const [read, setRead] = useState("")
	const [ticket, setTicket] = useState<TicketInfo>()
	return (
		<div className={styles.root} style={{ flexDirection: "row", alignItems: "flex-start", gap: 16, flexWrap: "wrap" }}>
			<div style={{ display: "flex", flexDirection: "column", gap: 8, flex: "1 1 280px", minWidth: 0 }}>
				<Caption1 className={styles.hint}>{t("signing.ticketHint")}</Caption1>
				<Field label={t("signing.nodeJson")}><PathInput kind="open" filter={NODE_JSON} value={node} placeholder={"C:\\…\\node.json"} onChange={(_, d) => setNode(d.value)} onPick={setNode} /></Field>
				<Field label={t("signing.addrs")} hint={t("signing.addrsHint")}><Input value={addrs} placeholder="/ip4/203.0.113.7/tcp/4100" onChange={(_, d) => setAddrs(d.value)} /></Field>
				<Switch checked={staticEk} label={t("signing.staticEk")} onChange={(_, d) => setStaticEk(d.checked)} />
				<Button appearance="primary" icon={<QrCodeRegular />} disabled={!node.trim() || action.busy}
					onClick={() => void action.run("signing.ticketCreated", async () => setTicket(await signing.createTicket(node, words(addrs), staticEk)))}>
					{t("signing.ticketCreate")}
				</Button>
				<Field label={t("signing.ticketRead")}>
					<div className={styles.row}>
						<Input className={styles.grow} value={read} placeholder="alg1…" onChange={(_, d) => setRead(d.value)} />
						<Button disabled={!read.trim() || action.busy}
							onClick={() => void action.run("signing.ticketChecked", async () => setTicket(await signing.inspectTicket(read)))}>
							{t("signing.check")}
						</Button>
					</div>
				</Field>
			</div>
			{ticket ? (
				<div style={{ display: "flex", flexDirection: "column", gap: 6, flex: "1 1 280px", minWidth: 0 }}>
					<Text weight="semibold">{t("signing.ticketInfo", { profile: ticket.profile, addrs: ticket.addrs.length, chars: ticket.ticket.length })}</Text>
					{ticket.warning ? <Caption1 className={styles.error}>{t(`signing.${ticket.warning}`)}</Caption1> : null}
					<IdText id={ticket.peer} keep={20} peer />
					{ticket.addrs.map((a) => <Caption1 key={a} className={styles.mono}>{a}</Caption1>)}
					{ticket.staticEk ? <Caption1 className={styles.hint}>{t("signing.withStaticEk")}</Caption1> : null}
					<LongText text={ticket.ticket} label={t("signing.ticket")} />
					{ticket.qr ? <>
						<img src={svgDataUrl(ticket.qr.svg)} alt={t("signing.qrAlt")} style={{ width: 220, height: 220, imageRendering: "pixelated", borderRadius: 4 }} />
						<Caption1 className={styles.hint}>
							{t("signing.qrInfo", { version: ticket.qr.version, size: ticket.qr.size })}{ticket.qr.large ? ` · ${t("signing.qrLarge")}` : ""}
						</Caption1>
					</> : <Caption1 className={styles.error}>{t("signing.qrTooLong")}</Caption1>}
				</div>
			) : null}
		</div>
	)
}

/** Registers the signing panels in the area "Access". */
export function addSigning(shell: IShellService): IDisposable {
	const parts = [
		shell.addPanel({ key: "keys", title: "signing.keys", icon: KeyMultipleRegular, content: KeysPanel, defaultDock: "left", order: 10, workspaces: ["access"], expert: true }),
		shell.addPanel({ key: "issue", title: "signing.issueTitle", icon: SignatureRegular, content: IssuePanel, defaultDock: "bottom", order: 5, workspaces: ["access"], expert: true }),
		shell.addPanel({ key: "ticket", title: "signing.ticketTitle", icon: QrCodeRegular, content: TicketPanel, defaultDock: "bottom", order: 10, workspaces: ["access"], expert: true }),
		shell.addPanel({ key: "inspect", title: "signing.inspectTitle", icon: DocumentSearchRegular, content: InspectPanel, defaultDock: "bottom", order: 20, workspaces: ["access"], expert: true }),
	]
	return { dispose: () => parts.forEach((p) => p.dispose()) }
}

/** Extension "Signing": root file, tokens and tickets in the area "Access". */
export const signingExtension = defineService({
	friendlyName: "signing",
	consumes: [ShellServiceIdentity],
	factory: (shell) => addSigning(shell),
})
