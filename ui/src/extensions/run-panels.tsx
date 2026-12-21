/**
 * Workspace "Run" (PLANUNG 61, step 5.4): start nodes from the app like `alligator run` (engines
 * rust, node, go), stop them, follow their output, create a new node like `alligator node init`
 * and edit `node.json` with schema and the Rust check. Everything runs in the Rust part; the tray
 * icon shows the running nodes.
 */
import { useEffect, useRef, useState } from "react"
import { Badge, Button, Caption1, Field, Input, Radio, RadioGroup, Switch, Text, Tooltip, tokens } from "@fluentui/react-components"
import { AddRegular, AppsRegular, ArrowDownloadRegular, ArrowSyncRegular, BroomRegular, DocumentTextRegular, EditRegular, FolderAddRegular, PlayRegular, PlugConnectedRegular, SaveRegular, ServerPlayRegular, StopRegular, TaskListLtrRegular, TextBulletListSquareRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	NetworkServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, ShellServiceIdentity,
	type AppAutostart, type ConfigIssue, type FoundUpdate, type IShellService, type RunNode, type UpdateInfo,
} from "../core/identities.ts"
import { words } from "../services/admin-forms.ts"
import { engineFields, nodeName, stateIntent } from "../services/run-forms.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { CodeEditor } from "../shell/code-editor.tsx"
import { useAction } from "./access-panels.tsx"
import { ConfirmButton, IdText, SecretInput, shortId, timeText, useHideIds, useIdMask, useViewStyles } from "./node-view.tsx"
import { MASK } from "../services/privacy.ts"
import { useOwnPeers } from "./signing-panels.tsx"
import { NODE_JSON, PathInput } from "./path-input.tsx"

type Engine = "rust" | "node" | "go"

/** One started node in the list. */
function RunItem({ n, selected }: { n: RunNode, selected: boolean }) {
	const styles = useViewStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const action = useAction()
	const autostart = useStore(run.autostartNodes).some((a) => a.path === n.path)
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
				{n.peer ? <div><IdText id={n.peer} keep={12} peer /></div> : null}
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
				<div onClick={(e) => e.stopPropagation()}>
					<Switch checked={autostart} label={t("run.autostart")}
						onChange={(_, d) => void run.setNodeAutostart({ path: n.path, engine: n.engine, program: n.program ?? undefined, modules: n.modules }, d.checked).catch(() => {})} />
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
			<Field label={t("run.dir")} hint={t("run.dirHint")}><PathInput kind="folder" value={dir} placeholder={"C:\\…\\mein-knoten"} onChange={(_, d) => setDir(d.value)} onPick={setDir} /></Field>
			<Field label={t("run.appKey")} hint={t("run.appKeyHint")}><SecretInput value={appKey} onChange={(_, d) => setAppKey(d.value)} /></Field>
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
			<Field label={t("run.path")}><PathInput kind="open" filter={NODE_JSON} value={path} placeholder={"C:\\…\\node.json"} onChange={(_, d) => setPath(d.value)} onPick={setPath} /></Field>
			<RadioGroup layout="horizontal" value={engine} onChange={(_, d) => setEngine(d.value as Engine)}>
				<Radio value="rust" label="Rust" />
				<Radio value="node" label="Node.js" />
				<Radio value="go" label="Go" />
			</RadioGroup>
			<Caption1 className={styles.hint}>{t(`run.engine.${engine}`)}</Caption1>
			{fields.program ? (
				<Field label={t("run.program")} hint={t(`run.programHint.${engine}`)}><PathInput kind="open" value={program} placeholder={t("signing.optional")} onChange={(_, d) => setProgram(d.value)} onPick={setProgram} /></Field>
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
	const load = async (p: string, quiet = false) => {
		const s = await run.readConfig(p, quiet)
		setText(s)
		setLoaded(s)
		setIssues(undefined)
	}
	// a path chosen elsewhere (list, new node) is loaded right away
	useEffect(() => {
		setPath(configPath)
		// quietly: a remembered file that is gone (folder deleted) is simply forgotten
		if (configPath) void load(configPath, true).catch(() => {
			setLoaded(undefined)
			if (run.configPath.get() === configPath) run.configPath.set("")
		})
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
				<PathInput kind="open" filter={NODE_JSON} className={styles.grow} value={path} placeholder={"C:\\…\\node.json"} onChange={(_, d) => setPath(d.value)}
					onPick={(p) => { setPath(p); run.configPath.set(p) }}
					onKeyDown={(e) => { if (e.key === "Enter" && path.trim()) run.configPath.set(path.trim()) }} />
				<Button disabled={!path.trim()} onClick={() => {
					if (path.trim() === configPath) void load(path.trim()).catch(() => {})
					else run.configPath.set(path.trim())
				}}>{t("run.load")}</Button>
			</div>
			{loaded === undefined ? <Caption1 className={styles.hint}>{t("run.editorHint")}</Caption1> : <>
				<div style={{ flex: "1 1 auto", minHeight: 240, display: "flex", flexDirection: "column" }}>
					{schema === undefined ? null : (
						<CodeEditor language="json" value={text} onChange={setText} height="100%" label="node.json" schema={schema} uri="inmemory://alligator/node.json" secrets={["appKey"]} />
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
	const mask = useIdMask()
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
				: <pre ref={box} className={styles.pre} style={{ flex: "1 1 auto", minHeight: 0 }}>{mask(lines.join("\n"))}</pre>}
		</div>
	)
}

/** Panel "App": start at login, and signed updates (SPEC 11.5). */
export function AppPanel() {
	const hideIds = useHideIds()
	const styles = useViewStyles()
	const t = useText()
	const run = useService(RunServiceIdentity)
	const action = useAction()
	const [autostart, setAutostart] = useState<AppAutostart | undefined>()
	const [info, setInfo] = useState<UpdateInfo | undefined>()
	const [url, setUrl] = useState("")
	const [trust, setTrust] = useState("")
	const [found, setFound] = useState<FoundUpdate | null | undefined>()
	const own = useOwnPeers()
	const reload = async () => {
		const i = await run.updateInfo()
		setInfo(i)
		setUrl(i.url ?? "")
	}
	useEffect(() => {
		void run.appAutostart().then(setAutostart, () => {})
		void reload().catch(() => {})
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [run])
	return (
		<div className={styles.root}>
			<div className={styles.section}>
				<Text weight="semibold">{t("system.startTitle")}</Text>
				<Switch checked={autostart?.on ?? false} disabled={autostart === undefined || action.busy} label={t("system.autostart")}
					onChange={(_, d) => void action.run(d.checked ? "system.autostartOn" : "system.autostartOff", async () => {
						await run.setAppAutostart(d.checked)
						setAutostart(await run.appAutostart())
					})} />
				<Caption1 className={styles.hint}>{t("system.autostartHint")}</Caption1>
			</div>
			{own ? (
				<div className={styles.section}>
					<Text weight="semibold">{t("system.identityTitle")}</Text>
					<Caption1 className={styles.hint}>{t("system.identityHint")}</Caption1>
					{([["pq", own.pq], ["classic", own.classic]] as const).map(([profile, peer]) => (
						<div key={profile} className={styles.row} style={{ flexWrap: "nowrap" }}>
							<Caption1 style={{ width: 52 }}>{profile}</Caption1>
							<span className={styles.grow} data-peer={profile}><IdText id={peer} keep={16} peer /></span>
						</div>
					))}
				</div>
			) : null}
			<div className={styles.section}>
				<Text weight="semibold">{t("system.updatesTitle")}</Text>
				{info ? <Caption1 className={styles.hint}>{t("system.version", { version: info.version, target: info.target })}</Caption1> : null}
				{info?.root ? (
					<Tooltip content={hideIds ? MASK : info.root} relationship="description">
						<Caption1 className={styles.hint}>{t(`system.source.${info.source}`, { root: hideIds ? MASK : shortId(info.root, 10) })}</Caption1>
					</Tooltip>
				) : <Caption1 className={styles.hint}>{t("system.notConfigured")}</Caption1>}
				<Field label={t("system.url")} hint={t("system.urlHint")}><Input value={url} placeholder="http://updates.example/alligator/update.cbor" onChange={(_, d) => setUrl(d.value)} /></Field>
				<Field label={t("system.trust")} hint={t("system.trustHint")}><Input value={trust} placeholder={info?.root ? t("system.trustKeep") : "update-trust.json"} onChange={(_, d) => setTrust(d.value)} /></Field>
				<div className={styles.row}>
					<Button icon={<SaveRegular />} disabled={!url.trim() || action.busy || (!info?.root && !trust.trim())}
						onClick={() => void action.run("system.configured", async () => {
							await run.configureUpdates(url.trim(), trust.trim() || undefined)
							setTrust("")
							setFound(undefined)
							await reload()
						})}>
						{t("system.configure")}
					</Button>
					<Button icon={<ArrowSyncRegular />} disabled={!info?.root || action.busy}
						onClick={() => void action.run("system.checked", async () => setFound(await run.checkUpdate()))}>
						{t("system.check")}
					</Button>
				</div>
				{found === null ? <Caption1 className={styles.hint}>{t("system.upToDate")}</Caption1> : null}
				{found ? (
					<div className={styles.item} style={{ flexDirection: "column", alignItems: "stretch" }}>
						<Text weight="semibold">{t("system.found", { version: found.version })}</Text>
						<Caption1 className={styles.hint}>
							{timeText(found.date * 1000)}{found.size ? ` · ${(found.size / 1048576).toFixed(1)} MB` : ""}
						</Caption1>
						{found.notes ? <Caption1 style={{ whiteSpace: "pre-wrap" }}>{found.notes}</Caption1> : null}
						<ConfirmButton icon={<ArrowDownloadRegular />} disabled={action.busy}
							onConfirm={() => void action.run("system.installing", () => run.installUpdate())}>
							{t("system.install")}
						</ConfirmButton>
						<Caption1 className={styles.hint}>{t("system.installHint")}</Caption1>
					</div>
				) : null}
			</div>
		</div>
	)
}

/** Registers the workspace "Run" and its panels. */
export function addRun(shell: IShellService): IDisposable {
	const parts = [
		shell.addWorkspace({ key: "run", title: "workspace.run", icon: ServerPlayRegular, order: 5, description: "workspace.run.desc" }),
		shell.addPanel({ key: "started", title: "run.title", icon: ServerPlayRegular, content: RunPanel, defaultDock: "left", order: -10, workspaces: ["run"] }),
		shell.addPanel({ key: "output", title: "run.outputTitle", icon: TextBulletListSquareRegular, content: OutputPanel, defaultDock: "bottom", order: 0, workspaces: ["run"] }),
		shell.addPanel({ key: "app", title: "system.title", icon: AppsRegular, content: AppPanel, defaultDock: "right", order: 10, workspaces: ["run"] }),
	]
	return { dispose: () => parts.forEach((p) => p.dispose()) }
}

/** Extension "Run": start nodes, their output and node.json in their own workspace. */
export const runExtension = defineService({
	friendlyName: "run",
	consumes: [ShellServiceIdentity],
	factory: (shell) => addRun(shell),
})
