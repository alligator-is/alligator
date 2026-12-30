import { useEffect, useMemo, useState } from "react"
import {
	Badge, Body1, Button, Caption1, Field, Input, makeStyles, MessageBar, MessageBarActions, MessageBarBody, Switch, Text, tokens, Tooltip,
} from "@fluentui/react-components"
import { BookQuestionMarkRegular, BracesRegular, ChevronDownRegular, ChevronRightRegular, PlayRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import {
	I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity,
	type MethodInfo, type NodeEntry,
} from "../core/identities.ts"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { CodeEditor } from "../shell/code-editor.tsx"
import { ResultView, StreamRunner } from "./method-io.tsx"
import { CandidatesSection } from "./candidates.tsx"
import { openHelp } from "./help-view.tsx"
import { ValueEditor } from "./value-editor.tsx"
import { filterMethods, isFast, methodDesc, oldText } from "../services/method-text.ts"
import { draftFrom, draftOf, valueOf, type Draft, type Schema } from "../services/value-form.ts"
import { CHUNK_MAX } from "../core/identities.ts"
import { sizeText, wireSize } from "../services/bytes.ts"


const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "8px", padding: "10px", height: "100%", boxSizing: "border-box", overflow: "hidden" },
	list: { display: "flex", flexDirection: "column", overflow: "auto", minHeight: "100px", flex: "1 1 auto" },
	item: {
		display: "flex", alignItems: "center", gap: "6px", padding: "4px 6px", borderRadius: tokens.borderRadiusMedium, cursor: "pointer",
		":hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
	},
	selected: { backgroundColor: tokens.colorNeutralBackground1Selected },
	name: { fontFamily: tokens.fontFamilyMonospace, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
	text: { display: "flex", flexDirection: "column", flexGrow: 1, minWidth: 0 },
	desc: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
	detail: { display: "flex", flexDirection: "column", gap: "10px", maxWidth: "820px" },
	pre: {
		margin: 0, padding: "8px", fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, whiteSpace: "pre-wrap",
		wordBreak: "break-all", backgroundColor: tokens.colorNeutralBackground3, borderRadius: tokens.borderRadiusMedium, maxHeight: "240px", overflow: "auto",
	},
	hint: { color: tokens.colorNeutralForeground3 },
	form: { display: "flex", flexDirection: "column", gap: "6px" },
})

/** Methods the node brings itself (`$…`, `admin.*`, `node.*`), listed apart from the network's own. */
export function isBuiltIn(name: string): boolean {
	return name.startsWith("$") || name.startsWith("admin.") || name.startsWith("node.")
}

/** The argument text as a list; `undefined` if it is not a JSON list. Empty text = no arguments. */
export function parseArgs(text: string): unknown[] | undefined {
	if (!text.trim()) return []
	try {
		const v: unknown = JSON.parse(text)
		return Array.isArray(v) ? v : undefined
	} catch {
		return undefined
	}
}


export function MethodDetail({ id, method }: { id: number, method: MethodInfo }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const selection = useOptionalService(SelectionServiceIdentity)
	const desc = methodDesc(method, t)
	const old = oldText(method, t)
	const next = method.replacedBy
	const [args, setArgs] = useState("")
	// with an argument tuple a form (SPEC 7.2: args is always a tuple)
	const argSchema = useMemo(() => {
		const a = method.args as Schema | undefined
		return a && typeof a === "object" && a.t === "tuple" && Array.isArray(a.elems) ? a : undefined
	}, [method.args])
	const fields = argSchema
	// with an argument schema the form first; JSON on request (and the way back keeps the values)
	const [mode, setMode] = useState<"form" | "json">(fields ? "form" : "json")
	const [details, setDetails] = useState(false)
	const [draft, setDraft] = useState<Draft>(() => argSchema ? draftOf(argSchema) : { k: "tuple", elems: [] })
	const [touched, setTouched] = useState(false)
	// the schema on request: the form shows what it says
	const [showSchema, setShowSchema] = useState(false)
	const [result, setResult] = useState<{ value: unknown } | undefined>()
	const [busy, setBusy] = useState(false)
	const fromForm = argSchema ? valueOf(argSchema, draft) : undefined
	const listed = mode === "form" && fromForm ? (fromForm.errors.length ? undefined : fromForm.value as unknown[]) : parseArgs(args)
	// all arguments go in one frame (SPEC 5): bigger data as a stream
	const size = listed ? wireSize(listed) : 0
	const tooBig = size > CHUNK_MAX
	const parsed = tooBig ? undefined : listed
	const switchMode = (next: "form" | "json") => {
		if (next === mode || !fields) return
		if (next === "json") setArgs(JSON.stringify(fromForm?.value ?? []))
		else {
			const list = parseArgs(args)
			if (list && argSchema) setDraft(draftFrom(argSchema, list))
		}
		setMode(next)
	}
	// in the form the button stays usable: a click shows what is missing
	const formMode = mode === "form" && fields !== undefined
	const call = async () => {
		setTouched(true)
		if (!parsed) return
		setBusy(true)
		try {
			setResult({ value: await network.call(id, method.name, parsed) })
		} catch (e) {
			setResult(undefined)
			notifications?.notify({ intent: "error", title: t("methods.callFailed"), body: errorText(e, i18n) })
		} finally {
			setBusy(false)
		}
	}
	const schema = Object.fromEntries((["args", "input", "item", "result"] as const)
		.filter((k) => method[k] !== undefined).map((k) => [k, method[k]]))
	return (
		<div className={styles.detail}>
			<Text weight="semibold" font="monospace">{method.name}</Text>
			{desc ? <Body1>{desc}</Body1> : null}
			{method.usage ? <Caption1 className={styles.hint}>{method.usage}</Caption1> : null}
			{old ? (
				<MessageBar intent="warning" data-old={method.name}>
					<MessageBarBody>{old}</MessageBarBody>
					{next !== undefined && selection ? (
						<MessageBarActions><Button size="small" onClick={() => selection.method.set(next)}>{t("methods.toNew")}</Button></MessageBarActions>
					) : null}
				</MessageBar>
			) : null}
			{<>
				{mode === "form" && fields ? (
					<div className={styles.form} data-form={method.name}>
						{fields.elems!.length === 0 ? <Caption1 className={styles.hint}>{t("form.noArgs")}</Caption1> : null}
						{fields.elems!.map((es, i) => (
							<ValueEditor key={i} schema={es} draft={draft.k === "tuple" ? draft.elems[i] ?? draftOf(es) : draftOf(es)} path={[i]} arg={i}
								label={es.desc ?? t("form.arg", { n: i + 1 })} errors={fromForm?.errors ?? []} touched={touched}
								onChange={(d) => setDraft((old) => ({ k: "tuple", elems: fields.elems!.map((e, j) => j === i ? d : (old.k === "tuple" ? old.elems[j] : undefined) ?? draftOf(e)) }))} />
						))}
					</div>
				) : (
					<Field label={t("methods.args")} validationMessage={parsed ? undefined : tooBig ? t("form.tooBig", { size: sizeText(size), max: sizeText(CHUNK_MAX) }) : t("methods.argsInvalid")}>
						<CodeEditor language="json" value={args} onChange={setArgs} height={90} label={t("methods.args")} />
					</Field>
				)}
				{tooBig && mode === "form" ? <Caption1 role="alert" style={{ color: tokens.colorPaletteRedForeground1 }}>{t("form.tooBig", { size: sizeText(size), max: sizeText(CHUNK_MAX) })}</Caption1> : null}
				{method.kind === 1 || method.kind === 2 || method.kind === 3
					? <StreamRunner id={id} method={method} args={parsed} onTry={() => setTouched(true)} />
					: <>
						<div><Button appearance="primary" icon={<PlayRegular />} disabled={(!parsed && !formMode) || busy} onClick={() => void call()}>{t("methods.call")}</Button></div>
						{result !== undefined ? <ResultView value={result.value} /> : null}
					</>}
				<CandidatesSection method={method} args={parsed} onTry={() => setTouched(true)} />
				<div>
					<Button size="small" appearance="subtle" icon={details ? <ChevronDownRegular /> : <ChevronRightRegular />} aria-expanded={details} onClick={() => setDetails(!details)}>
						{t("methods.details")}
					</Button>
				</div>
				{details ? (
					<div className={styles.form}>
						<Caption1 className={styles.hint}>{t("methods.detailsHint", { name: method.name, kind: t("methods.kind." + method.kind) })}</Caption1>
						{isFast(method) ? <Caption1 className={styles.hint}>{t("methods.fastHint")}</Caption1> : null}
						{fields ? (
							<Switch checked={mode === "json"} label={t("methods.asJson")} onChange={(_, d) => switchMode(d.checked ? "json" : "form")} />
						) : null}
						{Object.keys(schema).length > 0 ? <>
							<Button size="small" appearance="subtle" icon={<BracesRegular />} style={{ alignSelf: "flex-start" }} aria-expanded={showSchema} onClick={() => setShowSchema(!showSchema)}>
								{t(showSchema ? "methods.hideSchema" : "methods.showSchema")}
							</Button>
							{showSchema ? <pre className={styles.pre}>{JSON.stringify(schema, null, 2)}</pre> : null}
						</> : null}
					</div>
				) : null}
			</>}
		</div>
	)
}

/**
 * For views that show the methods of `node`: their texts in the language of the app, again when the
 * language changes. Not before, so a node no one looks at does not learn the language (SPEC 7.2).
 */
export function useMethodTexts(node: NodeEntry | undefined) {
	const network = useService(NetworkServiceIdentity)
	const lang = useStore(useService(I18nServiceIdentity).lang)
	const id = node?.id
	const loaded = node?.methods !== undefined
	useEffect(() => { if (id !== undefined && loaded) void network.showMethods(id) }, [network, id, loaded, lang])
}

/** Panel "Methods": methods of the selected node from `$describe`, with calls. */
export function MethodsPanel() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const shell = useOptionalService(ShellServiceIdentity)
	const nodes = useStore(network.nodes)
	const id = useStore(selection.node)
	const selected = useStore(selection.method)
	const [filter, setFilter] = useState("")
	const node = nodes.find((n) => n.id === id)
	useMethodTexts(node)
	const methods = filterMethods(node?.methods ?? [], filter, t)
	const [builtIn, setBuiltIn] = useState(false)
	if (!node) return <div className={styles.root}><Caption1 className={styles.hint}>{t("methods.none")}</Caption1></div>
	// all of the node, not only those the filter leaves
	const hasOwn = (node.methods ?? []).some((m) => !isBuiltIn(m.name))
	const own = methods.filter((m) => !isBuiltIn(m.name))
	const base = methods.filter((m) => isBuiltIn(m.name))
	const row = (m: MethodInfo) => {
		const desc = methodDesc(m, t)
		const old = oldText(m, t)
		return (
			<div key={m.name} role="option" aria-selected={m.name === selected}
				className={`${styles.item} ${m.name === selected ? styles.selected : ""}`} onClick={() => selection.method.set(m.name)}>
				<div className={styles.text}>
					<Text className={styles.name}>{m.name}</Text>
					{desc ? <Caption1 className={`${styles.hint} ${styles.desc}`}>{desc}</Caption1> : null}
				</div>
				{old ? (
					<Tooltip content={old} relationship="description">
						<Badge size="small" appearance="outline" color="warning">{t("methods.old")}</Badge>
					</Tooltip>
				) : null}
				{isFast(m) ? (
					<Tooltip content={t("methods.fastHint")} relationship="description">
						<Badge size="small" appearance="outline" color="informative">{t("methods.fast")}</Badge>
					</Tooltip>
				) : null}
				<Badge size="small" appearance="tint" color={m.kind === 0 ? "subtle" : "informative"}>{t("methods.kind." + m.kind)}</Badge>
			</div>
		)
	}
	const showBase = builtIn || (filter.trim() !== "" && own.length === 0)
	return (
		<div className={styles.root}>
			<Input size="small" placeholder={t("methods.filter")} value={filter} onChange={(_, d) => setFilter(d.value)} />
			<div className={styles.list} role="listbox" aria-label={t("methods.title")}>
				<Caption1 className={styles.hint}>{hasOwn ? t("methods.ownHint") : t("methods.noOwn")}</Caption1>
				{hasOwn || !shell ? null : (
					<Button size="small" style={{ alignSelf: "flex-start", marginTop: 6 }} icon={<BookQuestionMarkRegular />} data-help="own"
						onClick={() => openHelp(shell, "own")}>{t("help.own.title")}</Button>
				)}
				{own.map(row)}
				{base.length > 0 ? (
					<Button size="small" appearance="subtle" style={{ alignSelf: "flex-start", marginTop: 8 }} icon={showBase ? <ChevronDownRegular /> : <ChevronRightRegular />}
						aria-expanded={showBase} onClick={() => setBuiltIn(!builtIn)}>{t("methods.builtIn", { n: base.length })}</Button>
				) : null}
				{showBase ? base.map(row) : null}
			</div>
		</div>
	)
}

/** Extension "Methods": the panel in the right dock. */
export const methodsExtension = defineService({
	friendlyName: "methods",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addPanel({
		key: "methods", title: "methods.title", icon: BracesRegular, content: MethodsPanel, defaultDock: "right", order: 0, workspaces: ["network"],
	}),
})
