import { useMemo, useState } from "react"
import {
	Badge, Body1, Button, Caption1, Field, Input, makeStyles, Select, Switch, Tab, TabList, Text, Textarea, tokens,
} from "@fluentui/react-components"
import { BracesRegular, PlayRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import {
	I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity,
	type MethodInfo,
} from "../core/identities.ts"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { CodeEditor } from "../shell/code-editor.tsx"
import { BytesFileButton, ResultView, StreamRunner } from "./method-io.tsx"
import { argsFromForm, emptyValue, formFields, formFromArgs, type FieldError, type FieldValue, type FormField } from "../services/schema-form.ts"


const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "8px", padding: "10px", height: "100%", boxSizing: "border-box", overflow: "hidden" },
	list: { display: "flex", flexDirection: "column", overflow: "auto", minHeight: "120px", flex: "0 1 auto", maxHeight: "45%" },
	item: {
		display: "flex", alignItems: "center", gap: "6px", padding: "4px 6px", borderRadius: tokens.borderRadiusMedium, cursor: "pointer",
		":hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
	},
	selected: { backgroundColor: tokens.colorNeutralBackground1Selected },
	name: { flexGrow: 1, fontFamily: tokens.fontFamilyMonospace, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
	detail: { display: "flex", flexDirection: "column", gap: "8px", paddingTop: "8px", borderTop: `1px solid ${tokens.colorNeutralStroke2}`, flex: "1 1 auto", minHeight: 0, overflow: "auto" },
	pre: {
		margin: 0, padding: "8px", fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, whiteSpace: "pre-wrap",
		wordBreak: "break-all", backgroundColor: tokens.colorNeutralBackground3, borderRadius: tokens.borderRadiusMedium, maxHeight: "240px", overflow: "auto",
	},
	hint: { color: tokens.colorNeutralForeground3 },
	form: { display: "flex", flexDirection: "column", gap: "6px" },
})

/** Methods whose name or description contains `filter` (case ignored), sorted by name. */
export function filterMethods(methods: MethodInfo[], filter: string): MethodInfo[] {
	const f = filter.trim().toLowerCase()
	return methods
		.filter((m) => !f || m.name.toLowerCase().includes(f) || (m.desc ?? "").toLowerCase().includes(f))
		.sort((a, b) => a.name.localeCompare(b.name))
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

/** One field of the form, by its kind. */
function FormInput({ field, value, error, onChange }: { field: FormField, value: FieldValue | undefined, error?: FieldError, onChange: (v: FieldValue) => void }) {
	const t = useText()
	const label = `${field.desc ?? t("form.arg", { n: field.index + 1 })} (${field.type})`
	const text = typeof value === "string" ? value : ""
	const hint = [
		field.optional ? t("form.optional") : "",
		field.min !== undefined ? t("form.minHint", { min: field.min }) : "",
		field.max !== undefined ? t("form.maxHint", { max: field.max }) : "",
		field.kind === "bytes" ? t("form.bytesHint") : field.kind === "json" ? t("form.jsonHint") : "",
	].filter(Boolean).join(" · ") || undefined
	const message = error ? t(error.key, error.params) : undefined
	const input = (() => {
		switch (field.kind) {
			case "bool": return <Switch checked={value === true} onChange={(_, d) => onChange(d.checked)} />
			case "null": return <Caption1>null</Caption1>
			case "choice": return (
				<Select value={text} onChange={(_, d) => onChange(d.value)}>
					<option value="">{t("form.choose")}</option>
					{(field.choices ?? []).map((c, i) => <option key={i} value={String(i)}>{JSON.stringify(c)}</option>)}
				</Select>
			)
			case "bytes": return (
				<div style={{ display: "flex", gap: 6 }}>
					<Input style={{ flexGrow: 1, minWidth: 0 }} value={text} onChange={(_, d) => onChange(d.value)} />
					<BytesFileButton onLoad={(hex) => onChange(hex.replace(/^hex:/, ""))} />
				</div>
			)
			case "json": return <Textarea resize="vertical" value={text} onChange={(_, d) => onChange(d.value)} style={{ fontFamily: tokens.fontFamilyMonospace }} />
			default: return <Input value={text} inputMode={field.kind === "int" || field.kind === "float" ? "decimal" : undefined} onChange={(_, d) => onChange(d.value)} />
		}
	})()
	return (
		<Field label={label} hint={hint} required={!field.optional && field.kind !== "bool" && field.kind !== "null"}
			validationMessage={message} validationState={message ? "error" : "none"} data-arg={field.index}>
			{input}
		</Field>
	)
}

function MethodDetail({ id, method }: { id: number, method: MethodInfo }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const [args, setArgs] = useState("")
	const fields = useMemo(() => formFields(method.args), [method.args])
	// with an argument schema the form first; JSON on request (and the way back keeps the values)
	const [mode, setMode] = useState<"form" | "json">(fields ? "form" : "json")
	const [values, setValues] = useState<Record<number, FieldValue>>(() => Object.fromEntries((fields ?? []).map((f) => [f.index, emptyValue(f)])))
	const [touched, setTouched] = useState(false)
	const [result, setResult] = useState<{ value: unknown } | undefined>()
	const [busy, setBusy] = useState(false)
	const fromForm = fields ? argsFromForm(fields, values) : undefined
	const parsed = mode === "form" && fromForm ? (fromForm.errors.length ? undefined : fromForm.args) : parseArgs(args)
	const switchMode = (next: "form" | "json") => {
		if (next === mode || !fields) return
		if (next === "json") setArgs(JSON.stringify(fromForm?.args ?? []))
		else {
			const list = parseArgs(args)
			if (list) setValues((v) => ({ ...v, ...formFromArgs(fields, list) }))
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
			{method.desc ? <Body1>{method.desc}</Body1> : null}
			{method.usage ? <Caption1 className={styles.hint}>{method.usage}</Caption1> : null}
			{Object.keys(schema).length > 0 ? (
				<Field label={t("methods.schema")}><pre className={styles.pre}>{JSON.stringify(schema, null, 2)}</pre></Field>
			) : null}
			{<>
				{fields ? (
					<TabList size="small" selectedValue={mode} onTabSelect={(_, d) => switchMode(d.value as "form" | "json")} aria-label={t("methods.args")}>
						<Tab value="form">{t("form.form")}</Tab>
						<Tab value="json">JSON</Tab>
					</TabList>
				) : null}
				{mode === "form" && fields ? (
					<div className={styles.form} data-form={method.name} onBlur={() => setTouched(true)}>
						{fields.length === 0 ? <Caption1 className={styles.hint}>{t("form.noArgs")}</Caption1> : null}
						{fields.map((f) => (
							<FormInput key={f.index} field={f} value={values[f.index]}
								error={touched ? fromForm?.errors.find((e) => e.index === f.index) : undefined}
								onChange={(v) => setValues((old) => ({ ...old, [f.index]: v }))} />
						))}
					</div>
				) : (
					<Field label={t("methods.args")} validationMessage={parsed ? undefined : t("methods.argsInvalid")}>
						<CodeEditor language="json" value={args} onChange={setArgs} height={90} label={t("methods.args")} />
					</Field>
				)}
				{method.kind === 1 || method.kind === 2 || method.kind === 3
					? <StreamRunner id={id} method={method} args={parsed} onTry={() => setTouched(true)} />
					: <>
						<Button appearance="primary" icon={<PlayRegular />} disabled={(!parsed && !formMode) || busy} onClick={() => void call()}>{t("methods.call")}</Button>
						{result !== undefined ? <ResultView value={result.value} /> : null}
					</>}
			</>}
		</div>
	)
}

/** Panel "Methods": methods of the selected node from `$describe`, with calls. */
export function MethodsPanel() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const nodes = useStore(network.nodes)
	const id = useStore(selection.node)
	const selected = useStore(selection.method)
	const [filter, setFilter] = useState("")
	const node = nodes.find((n) => n.id === id)
	const methods = useMemo(() => filterMethods(node?.methods ?? [], filter), [node, filter])
	if (!node) return <div className={styles.root}><Caption1 className={styles.hint}>{t("methods.none")}</Caption1></div>
	const method = node.methods?.find((m) => m.name === selected)
	return (
		<div className={styles.root}>
			<Input size="small" placeholder={t("methods.filter")} value={filter} onChange={(_, d) => setFilter(d.value)} />
			<Caption1 className={styles.hint}>{t("methods.count", { n: methods.length })}</Caption1>
			<div className={styles.list} role="listbox" aria-label={t("methods.title")}>
				{methods.map((m) => (
					<div key={m.name} role="option" aria-selected={m.name === selected}
						className={`${styles.item} ${m.name === selected ? styles.selected : ""}`} onClick={() => selection.method.set(m.name)}>
						<Text className={styles.name}>{m.name}</Text>
						<Badge size="small" appearance="tint" color={m.kind === 0 ? "subtle" : "informative"}>{t("methods.kind." + m.kind)}</Badge>
					</div>
				))}
			</div>
			{method && id !== undefined ? <MethodDetail key={`${id}:${method.name}`} id={id} method={method} /> : null}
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
