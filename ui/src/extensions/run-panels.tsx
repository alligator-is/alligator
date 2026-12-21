/**
 * Workspace "Run" (PLANUNG 61, step 5.4): start nodes from the app like `alligator run` (engines
 * rust, node, go), stop them, follow their output, create a new node like `alligator node init`
 * and edit `node.json` with schema and the Rust check. Everything runs in the Rust part; the tray
 * icon shows the running nodes.
 */
import { useEffect, useRef, useState } from "react"
import { Badge, Button, Caption1, Field, Input, Radio, RadioGroup, Text, Tooltip, tokens } from "@fluentui/react-components"
import {
	AddRegular, BroomRegular, DocumentTextRegular, EditRegular, FolderAddRegular, PlayRegular, PlugConnectedRegular,
	SaveRegular, ServerPlayRegular, StopRegular, TaskListLtrRegular, TextBulletListSquareRegular,
} from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	NetworkServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, ShellServiceIdentity,
	type ConfigIssue, type IShellService, type RunNode,
} from "../core/identities.ts"
import { words } from "../services/admin-forms.ts"
import { engineFields, nodeName, stateIntent } from "../services/run-forms.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { CodeEditor } from "../shell/code-editor.tsx"
import { useAction } from "./access-panels.tsx"
import { shortId, timeText, useViewStyles } from "./node-view.tsx"

type Engine = "rust" | "node" | "go"

/** One started node in the list. */
function RunItem({ n, selected }: { n: RunNode, selected: boolean }) {
	const styles = useViewStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const action = useAction()
	const active = n.state === "running" || n.state === "starting"
	return (
		<div className={styles.item} style={{ cursor: "pointer", alignItems: "flex-start", outline: selected ? `1px solid ${tokens.colorBrandStroke1}` : undefined }}
			onClick={() => run.selected.set(n.id)}>
			<div className={styles.grow}>
				<div className={styles.row}>
					<Text weight="semibold" truncate wrap={false}>{nodeName(n.path)}</Text>
					<Badge size="small" appearance="tint" color={stateIntent(n.state)}>{t(`run.state.${n.state}`)}</Badge>
					<Caption1 className={styles.hint}>{n.engine}</Caption1>
				</div>
				{n.peer ? <Tooltip content={n.peer} relationship="description"><Caption1 className={styles.mono}>{shortId(n.peer, 12)}</Caption1></Tooltip> : null}
				{n.addresses.map((a) => <Caption1 key={a} className={styles.mono} style={{ display: "block" }}>{a}</Caption1>)}
				<Caption1 className={styles.hint} style={{ display: "block" }}>
					{t("run.since", { time: timeText(n.sinceMs) })}{n.exit !== null ? ` · ${t("run.exit", { code: n.exit })}` : ""}
				</Caption1>
				{n.error ? <Caption1 className={styles.error} style={{ display: "block" }}>{t(`error.${n.error.code}`, n.error.params)}</Caption1> : null}
				<div className={styles.row} style={{ paddingTop: 4 }}>
					{active ? (
						<Button size="small" icon={<StopRegular />} disabled={action.busy}
							onClick={(e) => { e.stopPropagation(); void action.run("run.stopped", () => run.stop(n.id)) }}>
							{t("run.stop")}
						</Button>
					) : null}
					{n.state === "running" ? (
						<Tooltip content={n.local ? t("run.connectHint") : t("run.noLocal")} relationship="description">
							<Button size="small" icon={<PlugConnectedRegular />} disabled={!n.local || action.busy}
								onClick={(e) => { e.stopPropagation(); void action.run("run.connected", () => network.connect({ kind: "local", node: n.path })) }}>
								{t("run.connect")}
							</Button>
						</Tooltip>
					) : null}
					<Button size="small" appearance="subtle" icon={<EditRegular />} onClick={(e) => { e.stopPropagation(); run.configPath.set(n.path) }}>
						{t("run.edit")}
					</Button>
				</div>
			</div>
		</div>
	)
}

/** Form for a new node (`alligator node init`). */
function NewNode({ onCreated }: { onCreated: (path: string) => void }) {
	const styles = useViewStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const action = useAction()
	const [dir, setDir] = useState("")
	const [appKey, setAppKey] = useState("")
	const [profile, setProfile] = useState<"pq" | "classic">("pq")
	const [listen, setListen] = useState("")
	const [roots, setRoots] = useState("")
	return (
		<div className={styles.section}>
			<Text weight="semibold">{t("run.newTitle")}</Text>
			<Field label={t("run.dir")} hint={t("run.dirHint")}><Input value={dir} placeholder={"C:\\…\\mein-knoten"} onChange={(_, d) => setDir(d.value)} /></Field>
			<Field label={t("run.appKey")} hint={t("run.appKeyHint")}><Input value={appKey} onChange={(_, d) => setAppKey(d.value)} /></Field>
			<RadioGroup layout="horizontal" value={profile} onChange={(_, d) => setProfile(d.value as "pq" | "classic")}>
				<Radio value="pq" label="pq" />
				<Radio value="classic" label="classic" />
			</RadioGroup>
			<Field label={t("run.listen")} hint={t("run.listenHint")}><Input value={listen} placeholder="/ip4/0.0.0.0/tcp/4100" onChange={(_, d) => setListen(d.value)} /></Field>
			<Field label={t("run.roots")} hint={t("run.rootsHint")}><Input value={roots} onChange={(_, d) => setRoots(d.value)} /></Field>
			<Button icon={<FolderAddRegular />} disabled={!dir.trim() || !appKey.trim() || action.busy}
				onClick={() => void action.run("run.created", async () => {
					const path = await run.init({ dir, appKey, profile, listen: words(listen), roots: words(roots), accessTemplate: t("run.accessTemplate") })
					onCreated(path)
				})}>
				{t("run.create")}
			</Button>
		</div>
	)
}

/** Panel "Started nodes": start form, the list and a new node. */
export function RunPanel() {
	const styles = useViewStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const nodes = useStore(run.nodes)
	const selected = useStore(run.selected)
	const configPath = useStore(run.configPath)
	const action = useAction()
	const [path, setPath] = useState(configPath)
	const [engine, setEngine] = useState<Engine>("rust")
	const [program, setProgram] = useState("")
	const [modules, setModules] = useState("")
	const [showNew, setShowNew] = useState(false)
	const fields = engineFields(engine)
	useEffect(() => void run.refresh().catch(() => {}), [run])
	return (
		<div className={styles.root}>
			<Caption1 className={styles.hint}>{t("run.hint")}</Caption1>
			<Field label={t("run.path")}><Input value={path} placeholder={"C:\\…\\node.json"} onChange={(_, d) => setPath(d.value)} /></Field>
			<RadioGroup layout="horizontal" value={engine} onChange={(_, d) => setEngine(d.value as Engine)}>
				<Radio value="rust" label="Rust" />
				<Radio value="node" label="Node.js" />
				<Radio value="go" label="Go" />
			</RadioGroup>
			<Caption1 className={styles.hint}>{t(`run.engine.${engine}`)}</Caption1>
			{fields.program ? (
				<Field label={t("run.program")} hint={t(`run.programHint.${engine}`)}><Input value={program} placeholder={t("signing.optional")} onChange={(_, d) => setProgram(d.value)} /></Field>
			) : null}
			{fields.modules ? (
				<Field label={t("run.modules")} hint={t("run.modulesHint")}><Input value={modules} placeholder="chat.ts" onChange={(_, d) => setModules(d.value)} /></Field>
			) : null}
			<Button appearance="primary" icon={<PlayRegular />} disabled={!path.trim() || action.busy}
				onClick={() => void action.run("run.started", () => run.start({
					path: path.trim(), engine,
					program: fields.program && program.trim() ? program.trim() : undefined,
					modules: fields.modules ? words(modules) : [],
				}))}>
				{t("run.start")}
			</Button>
			<div className={styles.section}>
				<div className={styles.row}>
					<Text weight="semibold" className={styles.grow}>{t("run.listTitle")}</Text>
					{nodes.some((n) => n.state !== "running" && n.state !== "starting") ? (
						<Tooltip content={t("run.forget")} relationship="label">
							<Button size="small" appearance="subtle" icon={<BroomRegular />} onClick={() => void run.forget()} />
						</Tooltip>
					) : null}
				</div>
				{nodes.length === 0 ? <Caption1 className={styles.hint}>{t("run.none")}</Caption1> : null}
				{nodes.map((n) => <RunItem key={n.id} n={n} selected={n.id === selected} />)}
			</div>
			{showNew
				? <NewNode onCreated={(p) => { setPath(p); run.configPath.set(p); setShowNew(false) }} />
				: <Button appearance="subtle" icon={<AddRegular />} onClick={() => setShowNew(true)}>{t("run.newTitle")}</Button>}
		</div>
	)
}

/** Panel "node.json": edit with schema, check with the rules of the Rust part, save. */
export function NodeJsonPanel() {
	const styles = useViewStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const configPath = useStore(run.configPath)
	const action = useAction()
	const [path, setPath] = useState(configPath)
	const [text, setText] = useState("")
	const [loaded, setLoaded] = useState<string | undefined>()
	const [issues, setIssues] = useState<ConfigIssue[] | undefined>()
	const [schema, setSchema] = useState<unknown>()
	useEffect(() => void run.configSchema().then(setSchema, () => setSchema({})), [run])
	const load = async (p: string) => {
		const s = await run.readConfig(p)
		setText(s)
		setLoaded(s)
		setIssues(undefined)
	}
	// a path chosen elsewhere (list, new node) is loaded right away
	useEffect(() => {
		setPath(configPath)
		if (configPath) void load(configPath).catch(() => setLoaded(undefined))
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [configPath])
	const dirty = loaded !== undefined && text !== loaded
	const check = () => void action.run("run.checked", async () => setIssues(await run.checkConfig(text)))
	const save = () => void action.run("run.saved", async () => {
		const found = await run.checkConfig(text)
		setIssues(found)
		if (found.length > 0) {
			notifications?.notify({ intent: "warning", title: t("run.notSaved", { count: found.length }) })
			throw new Error("invalid")
		}
		await run.writeConfig(path.trim(), text)
		setLoaded(text)
	})
	return (
		<div className={styles.root}>
			<div className={styles.row} style={{ flexWrap: "nowrap" }}>
				<Input className={styles.grow} value={path} placeholder={"C:\\…\\node.json"} onChange={(_, d) => setPath(d.value)}
					onKeyDown={(e) => { if (e.key === "Enter" && path.trim()) run.configPath.set(path.trim()) }} />
				<Button disabled={!path.trim()} onClick={() => {
					if (path.trim() === configPath) void load(path.trim()).catch(() => {})
					else run.configPath.set(path.trim())
				}}>{t("run.load")}</Button>
			</div>
			{loaded === undefined ? <Caption1 className={styles.hint}>{t("run.editorHint")}</Caption1> : <>
				<div style={{ flex: "1 1 auto", minHeight: 240, display: "flex", flexDirection: "column" }}>
					{schema === undefined ? null : (
						<CodeEditor language="json" value={text} onChange={setText} height="100%" label="node.json" schema={schema} uri="inmemory://alligator/node.json" />
					)}
				</div>
				<div className={styles.row}>
					<Button icon={<TaskListLtrRegular />} disabled={action.busy} onClick={check}>{t("run.check")}</Button>
					<Button appearance="primary" icon={<SaveRegular />} disabled={!dirty || action.busy} onClick={save}>{t("run.save")}</Button>
					{dirty ? <Caption1 className={styles.hint}>{t("run.unsaved")}</Caption1> : null}
				</div>
				{issues === undefined ? null : issues.length === 0
					? <Caption1 className={styles.hint}>{t("run.noIssues")}</Caption1>
					: issues.map((i, k) => (
						<Caption1 key={k} className={styles.error} style={{ display: "block" }}>
							<span className={styles.mono}>{i.path || (i.line ? t("run.lineCol", { line: i.line, column: i.column ?? 0 }) : "node.json")}</span>: {i.message}
						</Caption1>
					))}
				<Caption1 className={styles.hint}>{t("run.restartHint")}</Caption1>
			</>}
		</div>
	)
}

/** Panel "Output": lines of the selected started node, followed live. */
export function OutputPanel() {
	const styles = useViewStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const nodes = useStore(run.nodes)
	const selected = useStore(run.selected)
	const node = nodes.find((n) => n.id === selected)
	const [lines, setLines] = useState<string[]>([])
	const next = useRef(0)
	const box = useRef<HTMLPreElement>(null)
	useEffect(() => {
		setLines([])
		next.current = 0
		if (selected === undefined) return
		let stop = false
		const poll = async () => {
			try {
				const out = await run.output(selected, next.current)
				next.current = out.next
				if (out.lines.length > 0) setLines((l) => [...l, ...out.lines].slice(-1000))
			} catch {
				stop = true
			}
		}
		void poll()
		const timer = setInterval(() => { if (!stop) void poll() }, 1000)
		return () => clearInterval(timer)
	}, [run, selected])
	useEffect(() => {
		const b = box.current
		if (b) b.scrollTop = b.scrollHeight
	}, [lines])
	if (!node) return <div className={styles.root}><Caption1 className={styles.hint}>{t("run.noOutput")}</Caption1></div>
	return (
		<div className={styles.root}>
			<div className={styles.row}>
				<Text weight="semibold" className={styles.grow}>{nodeName(node.path)} · {node.engine} · {t(`run.state.${node.state}`)}</Text>
				<Caption1 className={styles.hint}>{t("run.lines", { n: node.lines })}</Caption1>
			</div>
			{lines.length === 0
				? <Caption1 className={styles.hint}>{t("run.outputEmpty")}</Caption1>
				: <pre ref={box} className={styles.pre} style={{ flex: "1 1 auto", minHeight: 0 }}>{lines.join("\n")}</pre>}
		</div>
	)
}

/** Registers the workspace "Run" and its panels. */
export function addRun(shell: IShellService): IDisposable {
	const parts = [
		shell.addWorkspace({ key: "run", title: "workspace.run", order: 5, description: "workspace.run.desc" }),
		shell.addPanel({ key: "started", title: "run.title", icon: ServerPlayRegular, content: RunPanel, defaultDock: "left", order: -10, workspaces: ["run"] }),
		shell.addPanel({ key: "nodejson", title: "run.editorTitle", icon: DocumentTextRegular, content: NodeJsonPanel, defaultDock: "right", order: 0, workspaces: ["run"] }),
		shell.addPanel({ key: "output", title: "run.outputTitle", icon: TextBulletListSquareRegular, content: OutputPanel, defaultDock: "bottom", order: 0, workspaces: ["run"] }),
	]
	return { dispose: () => parts.forEach((p) => p.dispose()) }
}

/** Extension "Run": start nodes, their output and node.json in their own workspace. */
export const runExtension = defineService({
	friendlyName: "run",
	consumes: [ShellServiceIdentity],
	factory: (shell) => addRun(shell),
})
