import { useMemo, useState } from "react"
import {
	Badge, Body1, Button, Caption1, Field, Input, makeStyles, Text, Textarea, tokens,
} from "@fluentui/react-components"
import { BracesRegular, PlayRegular, StopRegular } from "@fluentui/react-icons"
import { defineService } from "../core/service-container.ts"
import {
	I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity,
	type MethodInfo,
} from "../core/identities.ts"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { useLive } from "./node-view.tsx"
import { LiveBadge } from "./peers-panel.tsx"

/** At most this many stream items stay in the view. */
const MAX_ITEMS = 500
const appendItem = (items: unknown[], item: unknown) => [...items, item].slice(-MAX_ITEMS)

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

function MethodDetail({ id, method }: { id: number, method: MethodInfo }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const [args, setArgs] = useState("")
	const [result, setResult] = useState<string | undefined>()
	const [busy, setBusy] = useState(false)
	const [streaming, setStreaming] = useState<unknown[] | undefined>()
	const live = useLive<unknown>(id, method.name, streaming ?? [], appendItem, streaming !== undefined)
	const parsed = parseArgs(args)
	const call = async () => {
		if (!parsed) return
		setBusy(true)
		try {
			setResult(JSON.stringify(await network.call(id, method.name, parsed), null, 2))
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
			{method.kind === 1 || method.kind === 3 ? <Caption1 className={styles.hint}>{t("methods.inputLater")}</Caption1> : <>
				<Field label={t("methods.args")} validationMessage={parsed ? undefined : t("methods.argsInvalid")}>
					<Textarea value={args} placeholder='["hi"]' resize="vertical" onChange={(_, d) => setArgs(d.value)}
						textarea={{ style: { fontFamily: tokens.fontFamilyMonospace } }} />
				</Field>
				{method.kind === 2 ? <>
					{streaming === undefined
						? <Button appearance="primary" icon={<PlayRegular />} disabled={!parsed} onClick={() => setStreaming(parsed)}>{t("methods.start")}</Button>
						: <Button icon={<StopRegular />} onClick={() => setStreaming(undefined)}>{t("methods.stop")}</Button>}
					{live ? <>
						<div><LiveBadge status={live.status} /> <Caption1 className={styles.hint}>{t("methods.items", { n: live.items.length })}</Caption1></div>
						<pre className={styles.pre}>{live.items.map((x) => JSON.stringify(x)).join("\n")}</pre>
					</> : null}
				</> : <>
					<Button appearance="primary" icon={<PlayRegular />} disabled={!parsed || busy} onClick={() => void call()}>{t("methods.call")}</Button>
					{result !== undefined ? <Field label={t("methods.result")}><pre className={styles.pre}>{result}</pre></Field> : null}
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
