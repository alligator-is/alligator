/**
 * Workspace "Help": short step-by-step guides for what one does with the app, and the main terms.
 * A step can lead to the workspace where it happens; a small "?" elsewhere in the app opens the
 * matching guide (`HelpButton`).
 */
import { useMemo, useState, type ReactElement } from "react"
import {
	Button, Caption1, Input, makeStyles, mergeClasses, Subtitle1, Text, tokens, Tooltip,
} from "@fluentui/react-components"
import { ArrowRightRegular, BookInformationRegular, BookQuestionMarkRegular, LightbulbRegular, QuestionCircleRegular, SearchRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import { ShellServiceIdentity, type IShellService } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { findGuides, GUIDES, TERMS, TERMS_ID, type Guide } from "../services/help.ts"
import { useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { LICENSES_ID, LicensesPage } from "./licenses-page.tsx"

export const HELP_VIEW = "help"

/** The guide shown in the help workspace (`TERMS_ID` for the terms, `LICENSES_ID` for the licenses). */
export const helpTopic = createStore<string>(GUIDES[0]!.id)

const useStyles = makeStyles({
	root: {
		position: "absolute", inset: 0, pointerEvents: "auto", overflow: "hidden", boxSizing: "border-box",
		backgroundColor: tokens.colorNeutralBackground2, display: "grid", gridTemplateColumns: "260px minmax(0, 1fr)",
	},
	side: {
		display: "flex", flexDirection: "column", gap: "2px", padding: "12px 8px", overflow: "auto",
		borderRight: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
	},
	label: { padding: "10px 8px 4px", color: tokens.colorNeutralForeground3 },
	item: {
		display: "flex", alignItems: "center", gap: "8px", padding: "7px 10px", border: "none", borderRadius: tokens.borderRadiusMedium,
		background: "none", cursor: "pointer", textAlign: "left", color: tokens.colorNeutralForeground1, fontSize: tokens.fontSizeBase300,
		":hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
	},
	active: { backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground1, fontWeight: tokens.fontWeightSemibold },
	main: { overflow: "auto", padding: "24px 32px" },
	page: { maxWidth: "760px", display: "flex", flexDirection: "column", gap: "16px" },
	intro: { fontSize: tokens.fontSizeBase400, lineHeight: tokens.lineHeightBase400, color: tokens.colorNeutralForeground2 },
	steps: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "10px" },
	step: {
		display: "grid", gridTemplateColumns: "28px minmax(0, 1fr) auto", gap: "12px", alignItems: "start", padding: "12px 14px",
		borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow2,
	},
	num: {
		width: "28px", height: "28px", borderRadius: "50%", display: "grid", placeItems: "center", fontWeight: tokens.fontWeightSemibold,
		backgroundColor: tokens.colorBrandBackground, color: tokens.colorNeutralForegroundOnBrand,
	},
	stepText: { lineHeight: tokens.lineHeightBase400, paddingTop: "3px" },
	shot: {
		maxWidth: "100%", alignSelf: "flex-start", borderRadius: tokens.borderRadiusLarge, boxShadow: tokens.shadow8,
		border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1,
	},
	tip: {
		display: "flex", gap: "10px", alignItems: "flex-start", padding: "12px 14px", borderRadius: tokens.borderRadiusLarge,
		backgroundColor: tokens.colorPaletteYellowBackground1, lineHeight: tokens.lineHeightBase300,
	},
	related: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" },
	terms: { display: "grid", gridTemplateColumns: "160px minmax(0, 1fr)", gap: "10px 20px", alignItems: "baseline" },
	hint: { color: tokens.colorNeutralForeground3 },
	license: { marginTop: "auto", padding: "16px 8px 4px", color: tokens.colorNeutralForeground3 },
	licenses: { flexShrink: 0, alignSelf: "flex-start", fontWeight: tokens.fontWeightRegular },
})

/** Opens the help workspace at a guide. */
export function openHelp(shell: IShellService, id: string) {
	helpTopic.set(id)
	shell.selectWorkspace(HELP_VIEW)
}

/** A small "?" that opens the guide `guide`; `before` runs first (e.g. to close a dialog). */
export function HelpButton({ guide, before }: { guide: string, before?: () => void }) {
	const t = useText()
	const shell = useService(ShellServiceIdentity)
	const label = t("help.open", { title: t(`help.${guide}.title`) })
	return (
		<Tooltip content={label} relationship="label">
			<Button size="small" appearance="subtle" icon={<QuestionCircleRegular />} data-help={guide}
				onClick={() => { before?.(); openHelp(shell, guide) }} />
		</Tooltip>
	)
}

function GuidePage({ guide, onTopic }: { guide: Guide, onTopic: (id: string) => void }) {
	const styles = useStyles()
	const t = useText()
	const shell = useService(ShellServiceIdentity)
	return (
		<div className={styles.page} data-help-guide={guide.id}>
			<Subtitle1>{t(`help.${guide.id}.title`)}</Subtitle1>
			<Text className={styles.intro}>{t(`help.${guide.id}.intro`)}</Text>
			<Shot id={guide.id} />
			<ol className={styles.steps}>
				{guide.steps.map((go, i) => (
					<li key={i} className={styles.step}>
						<span className={styles.num}>{i + 1}</span>
						<Text className={styles.stepText}>{t(`help.${guide.id}.${i + 1}`)}</Text>
						{go ? <Button size="small" icon={<ArrowRightRegular />} iconPosition="after" onClick={() => shell.selectWorkspace(go)}>{t("help.go")}</Button> : <span />}
					</li>
				))}
			</ol>
			<div className={styles.tip}>
				<LightbulbRegular fontSize={20} style={{ flexShrink: 0, color: tokens.colorPaletteDarkOrangeForeground1 }} />
				<div><Text weight="semibold">{t("help.tip")}: </Text><Text>{t(`help.${guide.id}.tip`)}</Text></div>
			</div>
			<div className={styles.related}>
				<Caption1 className={styles.hint}>{t("help.related")}:</Caption1>
				{guide.related.map((r) => <Button key={r} size="small" appearance="subtle" onClick={() => onTopic(r)}>{t(`help.${r}.title`)}</Button>)}
				<Button size="small" appearance="subtle" onClick={() => onTopic(TERMS_ID)}>{t("help.terms")}</Button>
			</div>
		</div>
	)
}

/** The picture of a guide (made by the acceptance run, see `ui/public/help`); nothing when there is none. */
function Shot({ id }: { id: string }) {
	const styles = useStyles()
	const t = useText()
	const [missing, setMissing] = useState<string>()
	if (missing === id) return null
	return <img key={id} className={styles.shot} src={`help/${id}.png`} alt={t(`help.${id}.title`)} data-help-shot={id} onError={() => setMissing(id)} />
}

function TermsPage() {
	const styles = useStyles()
	const t = useText()
	return (
		<div className={styles.page} data-help-guide={TERMS_ID}>
			<Subtitle1>{t("help.terms")}</Subtitle1>
			<div className={styles.terms}>
				{TERMS.map((k) => [
					<Text key={k} weight="semibold">{t(`help.term.${k}`)}</Text>,
					<Text key={k + ".text"}>{t(`help.term.${k}.text`)}</Text>,
				])}
			</div>
		</div>
	)
}

/** The help workspace: guides on the left with a search, the chosen one on the right. */
function HelpView() {
	const styles = useStyles()
	const t = useText()
	const topic = useStore(helpTopic)
	const [query, setQuery] = useState("")
	const list = useMemo(() => findGuides(GUIDES, query, (k) => t(k)), [query, t])
	const guide = GUIDES.find((g) => g.id === topic)
	const item = (id: string, icon: ReactElement, title: string) => (
		<button key={id} type="button" className={mergeClasses(styles.item, topic === id && styles.active)} onClick={() => helpTopic.set(id)} data-help-item={id}>
			{icon}{title}
		</button>
	)
	return (
		<div className={styles.root} data-help-view="">
			<nav className={styles.side}>
				<Input contentBefore={<SearchRegular />} value={query} placeholder={t("help.search")} aria-label={t("help.search")}
					onChange={(_, d) => setQuery(d.value)} />
				<Caption1 className={styles.label}>{t("help.guides")}</Caption1>
				{list.map((g) => item(g.id, <BookQuestionMarkRegular />, t(`help.${g.id}.title`)))}
				{list.length === 0 ? <Caption1 className={styles.label}>{t("help.none")}</Caption1> : null}
				<Caption1 className={styles.label}> </Caption1>
				{item(TERMS_ID, <BookInformationRegular />, t("help.terms"))}
				<Caption1 className={styles.license} data-help-license="">{t("help.license")}</Caption1>
				<Button size="small" appearance="subtle" className={mergeClasses(styles.licenses, topic === LICENSES_ID && styles.active)}
					onClick={() => helpTopic.set(LICENSES_ID)} data-help-item={LICENSES_ID}>{t("help.licenses")}</Button>
			</nav>
			{/* with a key: another page starts at the top, not where the last one was scrolled to */}
			<main key={topic} className={styles.main}>
				{guide ? <GuidePage guide={guide} onTopic={(id) => helpTopic.set(id)} /> : topic === LICENSES_ID ? <LicensesPage /> : <TermsPage />}
			</main>
		</div>
	)
}

/** Extension "Help": the workspace, last. */
export const helpViewExtension = defineService({
	friendlyName: "help view",
	consumes: [ShellServiceIdentity],
	factory: (shell: IShellService): IDisposable => shell.addWorkspace({
		key: HELP_VIEW, title: "workspace.help", icon: BookQuestionMarkRegular, order: 40, kind: "tool", description: "workspace.help.desc",
		activate: () => shell.addOverlay({ key: HELP_VIEW, component: HelpView, order: 100 }),
	}),
})
