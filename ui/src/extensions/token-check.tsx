/**
 * "Check permission" in Access: paste a permission (`alt1…` or a file path) and see in plain terms
 * whether it holds, for whom, what it allows, until when and how it was restricted. It is checked against
 * the own master keys and those the connected nodes trust, without asking; another key only on request.
 * Restricting (chips and durations) and revoking are actions on the result; the Datalog under "Details".
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Badge, Button, Caption1, Field, makeStyles, mergeClasses, Text, tokens } from "@fluentui/react-components"
import {
	CheckmarkCircleRegular, ChevronDownRegular, ChevronRightRegular, DismissCircleRegular, DocumentSearchRegular, PeopleTeamRegular, ShieldDismissRegular,
	WarningRegular,
} from "@fluentui/react-icons"
import { NetworkServiceIdentity, SigningServiceIdentity, type Revoked, type TokenInfo } from "../core/identities.ts"
import type { Right } from "../services/admin-forms.ts"
import { holderKind } from "../services/invite.ts"
import { DURATIONS } from "../services/renew.ts"
import { scopeText } from "../services/partners.ts"
import { rootFor } from "../services/signing-forms.ts"
import { effectiveUntil, narrowedTo, tokenState, tokenView, type Restriction } from "../services/token-view.ts"
import { leftText } from "../services/overview.ts"
import { useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { CodeEditor } from "../shell/code-editor.tsx"
import { useAction } from "./access-panels.tsx"
import { RightsPicker } from "./groups-editor.tsx"
import { ConfirmButton, IdInput, IdText, LongText, SecretInput, timeText, useNickname } from "./node-view.tsx"
import { useMandateState } from "./partners-panel.tsx"
import { useOwnPeers } from "./signing-panels.tsx"
import { HelpButton } from "./help-view.tsx"

const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "10px" },
	hint: { color: tokens.colorNeutralForeground3 },
	result: {
		display: "flex", flexDirection: "column", gap: "10px", padding: "12px 14px", borderRadius: tokens.borderRadiusLarge,
		border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
	},
	banner: { display: "flex", alignItems: "center", gap: "8px", padding: "8px 10px", borderRadius: tokens.borderRadiusMedium, fontWeight: tokens.fontWeightSemibold },
	ok: { backgroundColor: tokens.colorPaletteGreenBackground1, color: tokens.colorPaletteGreenForeground1 },
	bad: { backgroundColor: tokens.colorPaletteRedBackground1, color: tokens.colorPaletteRedForeground1 },
	warn: { backgroundColor: tokens.colorPaletteYellowBackground1, color: tokens.colorPaletteDarkOrangeForeground1 },
	facts: { display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", gap: "8px 14px", alignItems: "start" },
	label: { color: tokens.colorNeutralForeground3, paddingTop: "2px" },
	value: { display: "flex", flexWrap: "wrap", gap: "4px", alignItems: "center", minWidth: 0 },
	mono: { fontFamily: tokens.fontFamilyMonospace },
	actions: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" },
	form: { display: "flex", flexDirection: "column", gap: "8px", paddingTop: "10px", borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
	block: { display: "flex", flexDirection: "column", gap: "4px" },
	link: { alignSelf: "flex-start", padding: 0, minWidth: 0 },
})

const chip = (text: string, kind: "method" | "prefix" | "group") => (
	<Badge key={kind + text} size="medium" appearance={kind === "method" ? "outline" : "tint"} color={kind === "group" ? "important" : kind === "prefix" ? "brand" : "informative"}
		icon={kind === "group" ? <PeopleTeamRegular /> : undefined} style={{ fontFamily: kind === "group" ? undefined : tokens.fontFamilyMonospace }}>
		{kind === "prefix" ? (text ? `${text}*` : "*") : text}
	</Badge>
)

/** The holder: symbol, name (nickname, "This app") and ID as everywhere, and whether it is a device or a node. */
function Holder({ peer, own, nodes }: { peer: string, own: boolean, nodes: string[] }) {
	const t = useText()
	const name = useNickname(peer)
	return (
		<span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
			{own && !name ? <Text weight="semibold">{t("access.thisApp")}</Text> : null}
			<IdText id={peer} keep={8} peer />
			<Badge size="small" appearance="tint">{t(holderKind(peer, nodes) === "node" ? "tokenCheck.node" : "tokenCheck.device")}</Badge>
		</span>
	)
}

function RestrictionText({ r }: { r: Restriction }) {
	const t = useText()
	const styles = useStyles()
	switch (r.kind) {
		case "methods": return <span className={styles.value}><Caption1>{t("tokenCheck.only")}</Caption1>{r.methods.map((m) => m.endsWith("*") ? chip(m.slice(0, -1), "prefix") : chip(m, "method"))}</span>
		case "until": return <Caption1>{t("tokenCheck.until", { date: timeText(r.ms) })}</Caption1>
		case "nodes": return <span className={styles.value}><Caption1>{t("tokenCheck.onNodes")}</Caption1>{r.peers.map((p) => <IdText key={p} id={p} keep={6} peer />)}</span>
		default: return <Caption1 className={styles.mono}>{r.text}</Caption1>
	}
}

/** The whole section. */
export function TokenCheck() {
	const styles = useStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const roots = useStore(signing.roots)
	const issued = useStore(signing.issued)
	const nodes = useStore(network.nodes)
	const own = useOwnPeers()
	const stateText = useMandateState()
	const action = useAction()
	const [token, setToken] = useState("")
	const [otherRoot, setOtherRoot] = useState("")
	const [askRoot, setAskRoot] = useState(false)
	const [checked, setChecked] = useState<{ info: TokenInfo, root: string }>()
	const [notFound, setNotFound] = useState(false)
	const [busy, setBusy] = useState(false)
	const [nodeRoots, setNodeRoots] = useState<string[]>([])
	const [restrictOpen, setRestrictOpen] = useState(false)
	const [only, setOnly] = useState<Right[]>([])
	const [days, setDays] = useState<number>()
	const [restricted, setRestricted] = useState<string>()
	const [revoked, setRevoked] = useState<Revoked>()
	const [details, setDetails] = useState(false)
	const answering = nodes.filter((n) => n.problem === undefined)
	// the roots the connected nodes trust (quietly; without admin rights there are none)
	const nodeKey = answering.map((n) => n.id).join(",")
	useEffect(() => {
		let gone = false
		void Promise.all(answering.map((n) => (network.admin(n.id, "roots.ls", [], true) as Promise<string[]>).catch(() => [] as string[])))
			.then((lists) => { if (!gone) setNodeRoots([...new Set(lists.flat().filter((x) => typeof x === "string"))]) })
		return () => { gone = true }
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [nodeKey, network])
	const candidates = useMemo(() => [...new Set([
		...roots.filter((r) => r.path === signing.selected.get()).map((r) => r.rootId), ...roots.map((r) => r.rootId),
		...issued.map((e) => e.rootId), ...nodeRoots,
	].filter(Boolean))], [roots, issued, nodeRoots, signing])
	const seq = useRef(0)
	const check = async (text: string, root?: string) => {
		const n = ++seq.current
		setRestricted(undefined)
		setRevoked(undefined)
		setRestrictOpen(false)
		setNotFound(false)
		if (!text.trim()) { setChecked(undefined); return }
		setBusy(true)
		try {
			for (const r of root ? [root] : candidates) {
				try {
					const info = await signing.inspect(text.trim(), r, !root)
					if (n === seq.current) setChecked({ info, root: r })
					return
				} catch { /* the next root */ }
			}
			if (n === seq.current) { setChecked(undefined); setNotFound(true); setAskRoot(true) }
		} finally { if (n === seq.current) setBusy(false) }
	}
	// pasted or typed: checked right away (a permission text, or a path once it looks complete)
	useEffect(() => {
		const v = token.trim()
		if (!/^alt1[a-z2-7]{20,}$/i.test(v)) return
		const timer = setTimeout(() => void check(v), 300)
		return () => clearTimeout(timer)
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [token, candidates.join(" ")])

	const info = checked?.info
	const view = info ? tokenView(info.blocks) : undefined
	const now = Date.now()
	const until = view ? effectiveUntil(view) ?? info?.expiresMs ?? undefined : undefined
	const state = info ? tokenState(info.seal, until, now) : undefined
	const narrowed = view ? narrowedTo(view) : undefined
	const signer = info ? rootFor(roots, info.rootId) : undefined
	const ownRoot = info ? roots.some((r) => r.rootId === info.rootId) || issued.some((e) => e.rootId === info.rootId) : false
	const nodePeers = nodes.map((n) => n.peer)
	const methodsKnown = [...new Set([...(view?.rights ?? []), ...answering.flatMap((n) => (n.methods ?? []).map((m) => m.name))])]
	const banner = (cls: string, icon: ReactNode, text: string) => <div className={mergeClasses(styles.banner, cls)} data-token-state={state}>{icon}{text}</div>

	const restrict = () => void action.run("signing.restricted", async () => {
		const r = await signing.attenuate(token.trim(), checked!.root, only.map((x) => x.value), days ? now + days * 86400_000 : undefined)
		setRestricted(r.token)
	})
	const sendRevocation = (out: string) => void action.run("revocations.added", () => Promise.all(answering.map((n) => network.admin(n.id, "revocations.put", [out]))))

	return (
		<div className={styles.root} data-token-check="">
			<div style={{ display: "flex", alignItems: "flex-start", gap: 4 }}><Caption1 className={styles.hint} style={{ flexGrow: 1 }}>{t("tokenCheck.hint")}</Caption1><HelpButton guide="check" /></div>
			<Field label={t("signing.token")} hint={t("tokenCheck.pasteHint")}>
				<SecretInput value={token} placeholder="alt1…" onChange={(_, d) => setToken(d.value)} />
			</Field>
			<div className={styles.actions}>
				<Button appearance="primary" icon={<DocumentSearchRegular />} disabled={!token.trim() || busy} onClick={() => void check(token, askRoot && otherRoot.trim() ? otherRoot.trim() : undefined)}>
					{busy ? t("tokenCheck.checking") : t("signing.check")}
				</Button>
				<Button appearance="transparent" size="small" icon={askRoot ? <ChevronDownRegular /> : <ChevronRightRegular />} onClick={() => setAskRoot(!askRoot)}>{t("tokenCheck.otherRoot")}</Button>
			</div>
			{askRoot ? (
				<Field label={t("signing.rootId")} hint={t("tokenCheck.otherRootHint")}>
					<IdInput value={otherRoot} onChange={(_, d) => setOtherRoot(d.value)} />
				</Field>
			) : null}
			{notFound ? <Caption1 className={styles.hint} style={{ color: tokens.colorPaletteRedForeground1 }}>{t("tokenCheck.noRoot")}</Caption1> : null}

			{info && view ? (
				<div className={styles.result} data-token-result="">
					{state === "valid" ? banner(styles.ok, <CheckmarkCircleRegular />, until ? t("tokenCheck.valid", { left: leftText(until - now), date: timeText(until) }) : t("tokenCheck.validForever"))
						: state === "expired" ? banner(styles.bad, <DismissCircleRegular />, t("tokenCheck.expired", { date: timeText(until!) }))
						: banner(state === "sealInvalid" ? styles.bad : styles.warn, <WarningRegular />, t(state === "sealInvalid" ? "signing.sealInvalid" : "signing.sealMissing"))}
					<div className={styles.facts}>
						<Caption1 className={styles.label}>{t("tokenCheck.for")}</Caption1>
						<div className={styles.value}>{view.holder ? <Holder peer={view.holder} own={!!own && (view.holder === own.pq || view.holder === own.classic)} nodes={nodePeers} /> : <Caption1 className={styles.hint}>–</Caption1>}</div>
						<Caption1 className={styles.label}>{t("tokenCheck.allows")}</Caption1>
						<div className={styles.value}>
							{view.rights.map((r) => chip(r, "method"))}
							{view.prefixes.map((p) => chip(p, "prefix"))}
							{view.groups.map((g) => chip(g, "group"))}
							{view.rights.length + view.prefixes.length + view.groups.length === 0 ? <Caption1 className={styles.hint}>{t("tokenCheck.nothing")}</Caption1> : null}
						</div>
						{view.restrictions.some((b) => b.length > 0) ? <>
							<Caption1 className={styles.label}>{t("tokenCheck.restricted")}</Caption1>
							<div className={styles.block}>
								{view.restrictions.flatMap((b, i) => b.map((r, j) => <RestrictionText key={`${i}.${j}`} r={r} />))}
								{narrowed ? <Caption1 className={styles.hint}>{t("tokenCheck.narrowed", { n: narrowed.length })}</Caption1> : null}
							</div>
						</> : null}
						<Caption1 className={styles.label}>{t("tokenCheck.signedBy")}</Caption1>
						<div className={styles.value}>
							<IdText id={info.rootId} keep={8} />
							{ownRoot ? <Badge size="small" appearance="tint" color="success">{t("tokenCheck.ownRoot")}</Badge> : null}
							{info.seal === "valid" ? <Badge size="small" appearance="tint">{t("signing.sealValid")}</Badge> : null}
						</div>
						{info.mandates?.length ? <>
							<Caption1 className={styles.label}>{t("tokenCheck.partnerOf")}</Caption1>
							<div className={styles.block} data-token-mandates="">
								{info.mandates.map((m, i) => m ? (
									<span key={i} className={styles.value}><IdText id={m.issuer} keep={8} /><Caption1 className={styles.hint}>{scopeText(m)} · {stateText(m)}</Caption1></span>
								) : <Caption1 key={i} style={{ color: tokens.colorPaletteRedForeground1 }}>{t("tokenCheck.mandateBroken")}</Caption1>)}
							</div>
						</> : null}
						<Caption1 className={styles.label}>{t("tokenCheck.size")}</Caption1>
						<Caption1>{t("tokenCheck.sizeText", { bytes: info.bytes, blocks: info.blocks.length })}</Caption1>
					</div>
					<div className={styles.actions}>
						<Button icon={<ChevronRightRegular />} onClick={() => setRestrictOpen(!restrictOpen)}>{t("signing.restrict")}</Button>
						{signer ? (
							<ConfirmButton icon={<ShieldDismissRegular />} disabled={action.busy}
								onConfirm={() => void action.run("signing.revoked", async () => setRevoked(await signing.revoke(signer.path, token.trim(), 0)))}>
								{t("tokenCheck.revokeAll")}
							</ConfirmButton>
						) : <Caption1 className={styles.hint}>{t("signing.revokeNeedsRoot")}</Caption1>}
					</div>
					{revoked ? (
						<div className={styles.form}>
							<Text>{t("signing.revokedInfo", { seq: revoked.seq, until: revoked.untilMs ? timeText(revoked.untilMs) : t("signing.forever") })}</Text>
							{answering.length ? <Button icon={<ShieldDismissRegular />} style={{ alignSelf: "flex-start" }} disabled={action.busy} onClick={() => sendRevocation(revoked.out)}>{t("tokenCheck.revocationToNodes", { n: answering.length })}</Button> : null}
						</div>
					) : null}
					{restrictOpen ? (
						<div className={styles.form} data-token-restrict="">
							<Caption1 className={styles.hint}>{t("signing.restrictHint")}</Caption1>
							<Field label={t("tokenCheck.onlyThese")} hint={t("tokenCheck.onlyTheseHint")}>
								<RightsPicker methods={methodsKnown} value={only} onChange={setOnly} />
							</Field>
							<Field label={t("tokenCheck.validFor")}>
								<div className={styles.actions}>
									<Button size="small" appearance={days === undefined ? "primary" : "secondary"} onClick={() => setDays(undefined)}>{t("tokenCheck.unchanged")}</Button>
									{DURATIONS.map((d) => <Button key={d} size="small" appearance={days === d ? "primary" : "secondary"} onClick={() => setDays(d)}>{t("tokenCheck.days", { n: d })}</Button>)}
								</div>
							</Field>
							<Button appearance="primary" style={{ alignSelf: "flex-start" }} disabled={(only.length === 0 && days === undefined) || action.busy} onClick={restrict}>{t("signing.restrictButton")}</Button>
							{restricted ? <LongText text={restricted} label={t("signing.restrictedToken")} /> : null}
						</div>
					) : null}
					<Button appearance="transparent" size="small" className={styles.link} icon={details ? <ChevronDownRegular /> : <ChevronRightRegular />} onClick={() => setDetails(!details)}>{t("tokenCheck.details")}</Button>
					{details ? info.blocks.map((b, i) => (
						<div key={b.revocationId} className={styles.block}>
							<div className={styles.actions}>
								<Text size={200} weight="semibold" style={{ flexGrow: 1 }}>{t(b.kind === "authority" ? "signing.blockAuthority" : "signing.blockAttenuation", { i })} · v{b.version}</Text>
								{signer && i > 0 ? (
									<ConfirmButton size="small" appearance="subtle" icon={<ShieldDismissRegular />} disabled={action.busy}
										onConfirm={() => void action.run("signing.revoked", async () => setRevoked(await signing.revoke(signer.path, token.trim(), i)))}>
										{t("signing.revoke")}
									</ConfirmButton>
								) : null}
							</div>
							<IdText id={b.revocationId} keep={20} />
							<CodeEditor language="datalog" readOnly value={b.code} height={Math.min(220, 24 + 18 * b.code.split("\n").length)} label={t("signing.datalog")} />
						</div>
					)) : null}
				</div>
			) : null}
		</div>
	)
}
