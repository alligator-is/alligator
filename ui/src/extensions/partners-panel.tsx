/**
 * "Partners" in Access (SPEC 8.13, PLANUNG DK32): lets another company issue permissions for its own people,
 * within a scope and until a day. The other way round: issue such a permission as the partner. Signing and
 * the files stay in the Rust part, which also asks before it signs a mandate.
 */
import { useCallback, useEffect, useState } from "react"
import { Button, Caption1, Checkbox, Field, Input, makeStyles, Radio, RadioGroup, Text, ToggleButton, tokens } from "@fluentui/react-components"
import { ArrowCounterclockwiseRegular, BuildingRegular, ProhibitedRegular, SignatureRegular } from "@fluentui/react-icons"
import { NetworkServiceIdentity, NotificationServiceIdentity, SettingsServiceIdentity, SigningServiceIdentity, type MandateInfo } from "../core/identities.ts"
import { oncePerNode } from "../services/device-list.ts"
import { words } from "../services/admin-forms.ts"
import { MANDATE_DAYS, scopeText, tokenDays, TOKEN_DAYS } from "../services/partners.ts"
import { LAST_ROOT_KEY } from "../services/signing-forms.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { useAction } from "./access-panels.tsx"
import { HelpButton } from "./help-view.tsx"
import { changed } from "./node-answers.ts"
import { ConfirmButton, CopyButton, IdInput, IdText, LongText, timeText, useHideIds } from "./node-view.tsx"
import { MASK } from "../services/privacy.ts"
import { PathInput } from "./path-input.tsx"
import { useSigner } from "./signer.tsx"

const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "10px" },
	head: { display: "flex", alignItems: "flex-start", gap: "4px" },
	grow: { flexGrow: 1, minWidth: 0 },
	hint: { color: tokens.colorNeutralForeground3 },
	card: { border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusLarge, padding: "4px 14px" },
	row: { display: "flex", alignItems: "center", gap: "10px", padding: "8px 0", flexWrap: "wrap" },
	dim: { opacity: 0.6 },
	chips: { display: "flex", gap: "6px", flexWrap: "wrap" },
	result: {
		display: "flex", flexDirection: "column", gap: "8px", padding: "12px 14px", borderRadius: tokens.borderRadiusLarge,
		backgroundColor: tokens.colorNeutralBackground2,
	},
})

/** Days to choose, as buttons. */
function Days({ all, value, onChange }: { all: readonly number[], value: number, onChange: (d: number) => void }) {
	const styles = useStyles()
	const t = useText()
	return (
		<div className={styles.chips}>
			{all.map((d) => <ToggleButton key={d} size="small" appearance={value === d ? "primary" : "secondary"} checked={value === d} onClick={() => onChange(d)}>{t("tokenCheck.days", { n: d })}</ToggleButton>)}
		</div>
	)
}

/** Until when a mandate holds, in words. */
export function useMandateState() {
	const t = useText()
	return (m: MandateInfo) => t(`partner.state.${m.state}`, { date: timeText(m.state === "later" ? m.fromMs : m.untilMs) })
}

/** The mandates issued with the master key used last, and a form for a new one. */
function GivePart() {
	const styles = useStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const roots = useStore(signing.roots)
	const hidden = useHideIds()
	const stateText = useMandateState()
	const signer = useSigner()
	const action = useAction()
	const [list, setList] = useState<MandateInfo[]>([])
	const [partner, setPartner] = useState("")
	const [prefixes, setPrefixes] = useState("")
	const [groups, setGroups] = useState("")
	const [days, setDays] = useState<number>(90)
	const [maxDays, setMaxDays] = useState<number>(30)
	const [given, setGiven] = useState<{ out: string, text: string }>()
	const path = settings?.get<string>(LAST_ROOT_KEY, "") || roots[0]?.path || ""
	const load = useCallback((root: string) => void signing.partners(root).then(setList, () => setList([])), [signing])
	useEffect(() => { if (path) load(path) }, [path, load])
	const again = (root: string) => { load(root); changed() }
	const ready = partner.trim() !== "" && (words(prefixes).length > 0 || words(groups).length > 0)
	const allow = () => signer.withRoot((root) => void action.run("partner.allowed", async () => {
		setGiven(undefined)
		setGiven(await signing.allowPartner({ root: root.path, partner: partner.trim(), prefixes: words(prefixes), groups: words(groups), days, maxDays }))
	}, () => again(root.path)))
	const revoke = (id: string, issuer?: string) => signer.withRoot((root) => void (async () => {
		try {
			const { file } = await signing.revokePartner(root.path, id)
			// handed to every connected node; the others get it from them, or from the files
			const nodes = oncePerNode(network.nodes.get())
			const done = await Promise.all(nodes.map((n) => network.admin(n.id, "revocations.put", [file], true).then(() => 1, () => 0)))
			notifications?.notify({ intent: "success", title: t("partner.revoked"), body: t("access.revokedNodes", { n: done.reduce<number>((a, b) => a + b, 0), m: nodes.length }) })
			again(root.path)
		} catch {
			// reported by the signing service
		}
	})(), issuer)
	const renew = (m: MandateInfo) => {
		setPartner(m.partner)
		setPrefixes(m.prefixes.join(" "))
		setGroups(m.groups.join(" "))
		setMaxDays(m.maxDays)
		setGiven(undefined)
	}
	return (
		<>
			{list.length === 0 ? <Caption1 className={styles.hint}>{t("partner.none")}</Caption1> : (
				<div className={styles.card} data-partners="">
					{list.map((m) => {
						const ended = m.state === "revoked" || m.state === "over"
						return (
							<div key={`${m.partner}:${m.fromMs}:${m.untilMs}`} className={`${styles.row} ${ended ? styles.dim : ""}`} data-partner={m.state}>
								<BuildingRegular />
								<div className={styles.grow}>
									<IdText id={m.partner} keep={12} />
									<Caption1 className={styles.hint} block>{t("access.may", { what: scopeText(m) })} · {stateText(m)}</Caption1>
								</div>
								{m.state === "renew" || m.state === "over" ? <Button size="small" icon={<ArrowCounterclockwiseRegular />} onClick={() => renew(m)}>{t("access.extend")}</Button> : null}
								{ended ? null : <ConfirmButton size="small" icon={<ProhibitedRegular />} onConfirm={() => revoke(m.partner, m.issuer)}>{t("partner.revoke")}</ConfirmButton>}
							</div>
						)
					})}
				</div>
			)}
			<Field label={t("partner.id")} hint={t("partner.idHint")}><IdInput value={partner} onChange={(_, d) => setPartner(d.value)} /></Field>
			<Field label={t("partner.prefixes")}><Input value={prefixes} placeholder="shop." onChange={(_, d) => setPrefixes(d.value)} /></Field>
			<Field label={t("partner.groups")} hint={t("partner.scopeHint")}><Input value={groups} placeholder="org:partner" onChange={(_, d) => setGroups(d.value)} /></Field>
			<Field label={t("partner.days")}><Days all={MANDATE_DAYS} value={days} onChange={setDays} /></Field>
			<Field label={t("partner.maxDays")}><Days all={TOKEN_DAYS} value={maxDays} onChange={setMaxDays} /></Field>
			<div className={styles.chips}>
				<Button appearance="primary" icon={<SignatureRegular />} disabled={!ready || action.busy} onClick={allow}>{t("partner.allow")}</Button>
				<ConfirmButton icon={<ProhibitedRegular />} disabled={partner.trim() === ""} onConfirm={() => revoke(partner.trim())}>{t("partner.revoke")}</ConfirmButton>
			</div>
			<Caption1 className={styles.hint}>{t("partner.revokeHint")}</Caption1>
			{given ? (
				<div className={styles.result} data-partner-given="">
					<Caption1>{t("partner.file")}</Caption1>
					<div className={styles.row}>
						<Text size={200} className={styles.grow} style={{ wordBreak: "break-all", fontFamily: tokens.fontFamilyMonospace }}>{hidden ? MASK : given.out}</Text>
						<CopyButton text={given.text} />
					</div>
				</div>
			) : null}
			{signer.dialog}
		</>
	)
}

/** As the partner: a permission for one of the own people, with a mandate of someone else. */
function UsePart() {
	const styles = useStyles()
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const stateText = useMandateState()
	const signer = useSigner()
	const action = useAction()
	const [mandate, setMandate] = useState("")
	const [info, setInfo] = useState<MandateInfo>()
	const [off, setOff] = useState<string[]>([])
	const [holder, setHolder] = useState("")
	const [days, setDays] = useState<number>()
	const [token, setToken] = useState<string>()
	useEffect(() => {
		let gone = false
		setInfo(undefined)
		setToken(undefined)
		setOff([])
		const v = mandate.trim()
		if (!v) return
		const timer = setTimeout(() => void signing.inspectMandate(v).then((m) => { if (!gone) setInfo(m) }, () => {}), 300)
		return () => { gone = true; clearTimeout(timer) }
	}, [mandate, signing])
	const holds = info?.state === "holds" || info?.state === "renew"
	const choices = info ? tokenDays(info, Date.now()) : []
	const chosen = days !== undefined && choices.includes(days) ? days : choices.at(-1)
	const on = (list: string[], kind: string) => list.filter((x) => !off.includes(kind + x))
	const prefixes = on(info?.prefixes ?? [], "p:")
	const groups = on(info?.groups ?? [], "g:")
	const issue = () => signer.withRoot((root) => void action.run("partner.issued", async () => {
		const until = Math.min(Date.now() + chosen! * 86_400_000, info!.untilMs)
		const r = await signing.issue({ root: root.path, holder: holder.trim(), rights: [], prefixes, groups, expiresMs: until, mandates: [mandate.trim()] })
		setToken(r.token)
	}), info!.partner)
	const box = (kind: string, value: string, label: string) => (
		<Checkbox key={kind + value} label={label} checked={!off.includes(kind + value)}
			onChange={(_, d) => setOff(d.checked ? off.filter((x) => x !== kind + value) : [...off, kind + value])} />
	)
	return (
		<>
			<Field label={t("partner.mandate")} hint={t("partner.mandateHint")}>
				<PathInput kind="open" filter={[t("partner.mandate"), ["mandate"]]} value={mandate} placeholder="alm1…" onChange={(_, d) => setMandate(d.value)} onPick={setMandate} />
			</Field>
			{info ? (
				<div className={styles.result} data-mandate={info.state}>
					<Caption1>{t("partner.from")} <IdText id={info.issuer} keep={12} /></Caption1>
					<Caption1 className={styles.hint}>{stateText(info)}</Caption1>
				</div>
			) : null}
			{info && holds ? <>
				<Field label={t("access.step2").replace(/^\d+ · /, "")}>
					<div className={styles.chips}>
						{info.prefixes.map((p) => box("p:", p, `${p}*`))}
						{info.groups.map((g) => box("g:", g, t("access.group", { name: g })))}
					</div>
				</Field>
				<Field label={t("partner.holder")} hint={t("access.idHint")}><IdInput value={holder} placeholder={t("access.idPlaceholder")} onChange={(_, d) => setHolder(d.value)} /></Field>
				<Field label={t("tokenCheck.validFor")}><Days all={choices} value={chosen ?? 0} onChange={setDays} /></Field>
				<Button appearance="primary" icon={<SignatureRegular />} style={{ alignSelf: "flex-start" }}
					disabled={!holder.trim() || !chosen || prefixes.length + groups.length === 0 || action.busy} onClick={issue}>{t("partner.issue")}</Button>
			</> : null}
			{token ? (
				<div className={styles.result} data-partner-token="">
					<LongText text={token} label={t("signing.token")} />
					<Caption1 className={styles.hint}>{t("partner.tokenHint")}</Caption1>
				</div>
			) : null}
			{signer.dialog}
		</>
	)
}

/** The whole section. */
export function PartnersPanel() {
	const styles = useStyles()
	const t = useText()
	const [part, setPart] = useState<"give" | "use">("give")
	return (
		<div className={styles.root} data-partners-panel="">
			<div className={styles.head}><Caption1 className={`${styles.hint} ${styles.grow}`}>{t("partner.hint")}</Caption1><HelpButton guide="partner" /></div>
			<RadioGroup layout="horizontal" value={part} onChange={(_, d) => setPart(d.value as "give" | "use")}>
				<Radio value="give" label={t("partner.give")} />
				<Radio value="use" label={t("partner.use")} />
			</RadioGroup>
			{part === "give" ? <GivePart /> : <UsePart />}
		</div>
	)
}
