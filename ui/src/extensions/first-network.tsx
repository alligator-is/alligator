/**
 * Wizard "First network" (PLANUNG 61, step 5.7): from nothing to a running node in one go. A root file, a
 * node in its own folder that trusts the root, started in the app and connected over the local transport.
 * The passphrase goes to the Rust part once, like in the panel "Keys".
 */
import { useEffect, useState } from "react"
import {
	Body1, Button, Caption1, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field,
	makeStyles, Radio, RadioGroup, Spinner, Switch, Text, tokens,
} from "@fluentui/react-components"
import { ArrowUndoRegular, CheckmarkCircleFilled, CheckmarkCircleRegular, ChevronDownRegular, ChevronRightRegular, CircleRegular, DismissCircleRegular, PrintRegular, SaveRegular, TicketDiagonalRegular } from "@fluentui/react-icons"
import { generatePassphrase, PASSPHRASE_MIN } from "../services/passphrase.ts"
import { printSheet } from "../services/emergency-sheet.ts"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	CommandServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, RunServiceIdentity, SettingsServiceIdentity, ShellServiceIdentity, SigningServiceIdentity,
	type ICommandService, type IShellService,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { randomAppKey } from "../services/app-key.ts"
import { firstNetworkPlan, joinPath } from "../services/first-network.ts"
import { LAST_ROOT_KEY } from "../services/signing-forms.ts"
import { withLan } from "../services/lan.ts"
import { errorText } from "../services/network-service.ts"
import { I18nServiceIdentity } from "../core/identities.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { IdText, MessageText, SecretInput, SecretText } from "./node-view.tsx"
import { PathInput } from "./path-input.tsx"
import { joinOpen } from "./invites-view.tsx"

const open = createStore(false)

const useStyles = makeStyles({
	surface: { maxWidth: "520px" },
	form: { display: "flex", flexDirection: "column", gap: "14px" },
	steps: { display: "flex", flexDirection: "column", gap: "10px", padding: "8px 0" },
	step: { display: "flex", alignItems: "center", gap: "10px" },
	hint: { color: tokens.colorNeutralForeground3 },
	error: { color: tokens.colorPaletteRedForeground1, wordBreak: "break-word" },
	more: { alignSelf: "flex-start", paddingLeft: 0, minWidth: 0 },
	advanced: {
		display: "flex", flexDirection: "column", gap: "8px", padding: "10px 12px",
		borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground2,
	},
	done: { display: "flex", alignItems: "center", gap: "8px" },
	card: {
		display: "flex", flexDirection: "column", gap: "6px", padding: "10px 12px",
		borderRadius: tokens.borderRadiusMedium, border: `1px solid ${tokens.colorNeutralStroke2}`,
	},
})

type StepState = "todo" | "busy" | "done" | "failed"
const STEPS = ["root", "node", "start", "connect"] as const
const RESTORE_STEPS = ["copy", "start", "connect"] as const

/** Last part of a path. */
const baseName = (p: string) => p.trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? ""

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

function Wizard() {
	const styles = useStyles()
	const t = useText()
	const shown = useStore(open)
	const signing = useService(SigningServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const run = useService(RunServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const shell = useService(ShellServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const [mode, setMode] = useState<"new" | "restore">("new")
	const [dir, setDir] = useState("")
	const [from, setFrom] = useState("")
	// where a backup is restored to: suggested from its name until the user chooses another place
	const [to, setTo] = useState("")
	const [toChosen, setToChosen] = useState(false)
	// the passphrase stays until the dialog closes, only for the emergency sheet; never stored
	const [donePass, setDonePass] = useState("")
	// copied or printed on the done page; until then leaving asks once more
	const [secured, setSecured] = useState(false)
	const [warnLeave, setWarnLeave] = useState<() => void>()
	const [backedUp, setBackedUp] = useState<string>()
	const [profile, setProfile] = useState<"pq" | "classic">("pq")
	// a generated passphrase needs no repetition: it is shown and copied; an own one is typed twice
	const [pass, setPass] = useState("")
	const [own, setOwn] = useState(false)
	const [pass2, setPass2] = useState("")
	const [advanced, setAdvanced] = useState(false)
	const [lan, setLan] = useState(false)
	const [steps, setSteps] = useState<Record<string, StepState>>({})
	const [error, setError] = useState<string>()
	const [result, setResult] = useState<{ rootId?: string, node: string, appKey?: string }>()
	const busy = Object.values(steps).includes("busy")
	// on opening: a folder suggestion and a fresh passphrase
	useEffect(() => {
		if (!shown) return
		setPass(generatePassphrase())
		setOwn(false)
		void run.suggestDir(t("wizard.dirName")).then((d) => { if (d) setDir((cur) => cur || d) })
	}, [shown])
	const close = () => {
		if (busy) return
		open.set(false)
		setSteps({})
		setError(undefined)
		setResult(undefined)
		setPass("")
		setPass2("")
		setBackedUp(undefined)
		setDonePass("")
		setSecured(false)
		setWarnLeave(undefined)
		setMode("new")
		setFrom("")
		setTo("")
		setToChosen(false)
	}
	const short = pass !== "" && [...pass].length < PASSPHRASE_MIN
	const mismatch = own && pass2 !== "" && pass2 !== pass
	// the target follows the backup's name: Documents/Alligator/<name> (or -2 …)
	useEffect(() => {
		if (mode !== "restore" || toChosen) return
		const name = baseName(from)
		if (!name) { setTo(""); return }
		const timer = setTimeout(() => void run.suggestDir(name).then((d) => setTo(d ?? "")), 250)
		return () => clearTimeout(timer)
	}, [from, mode, toChosen])
	const ready = mode === "restore"
		? from.trim() !== "" && to.trim() !== ""
		: dir.trim() !== "" && [...pass].length >= PASSPHRASE_MIN && (!own || pass === pass2)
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
	const startAndConnect = async (path: string) => {
		await step("start", async () => {
			const started = await run.start({ path, engine: "rust" })
			await until(async () => {
				await run.refresh()
				const n = run.nodes.get().find((x) => x.id === started.id)
				if (n?.state === "failed" || n?.state === "ended") throw n.error ?? new Error(n.state)
				return n?.state === "running" ? n : undefined
			}, 20_000)
		})
		await step("connect", () => network.connect({ kind: "local", node: path }))
	}
	const restore = async () => {
		setError(undefined)
		try {
			const copied = await step("copy", async () => {
				const c = await run.copyFolder(from, to)
				const node = c.files.find((f) => f.endsWith("node.json"))
				if (!node) throw { code: "noNodeInBackup" }
				return joinPath(c.dir, node.replaceAll("/", c.dir.includes("\\") ? "\\" : "/"))
			})
			await startAndConnect(copied)
			setResult({ node: copied })
		} catch (e) {
			setError(errorText(e, i18n))
		}
	}
	const backup = async () => {
		const to = await run.pickPath("folder").catch(() => undefined)
		if (!to) return
		const done = await run.copyFolder(dir, joinPath(to, baseName(dir))).catch(() => undefined)
		if (!done) return
		setBackedUp(done.dir)
		notifications?.notify({ intent: "success", title: t("backup.done", { count: done.files.length, dir: done.dir }), body: t("backup.nextNetwork") })
	}
	// leaving a new network before the passphrase was copied or printed asks once more
	const leave = (f: () => void) => {
		if (!result || mode === "restore" || secured || warnLeave) return f()
		setWarnLeave(() => f)
	}
	const sheet = () => printSheet({
		title: t("sheet.title"),
		date: new Date().toLocaleString(i18n?.lang.get()),
		rows: [
			[t("signing.passphrase"), donePass],
			[t("wizard.rootId"), result?.rootId ?? ""],
			[t("wizard.appKey"), result?.appKey ?? ""],
			[t("sheet.folder"), dir],
			...(backedUp ? [[t("sheet.backup"), backedUp] as [string, string]] : []),
		],
		notes: [t("sheet.note1"), t("sheet.note2"), t("sheet.note3")],
	})
	const go = async () => {
		const plan = firstNetworkPlan(dir, profile)
		const appKey = randomAppKey()
		setError(undefined)
		try {
			const root = await step("root", () => signing.createRoot(plan.root, profile, pass))
			settings?.set(LAST_ROOT_KEY, root.path)
			setDonePass(pass)
			setPass("")
			setPass2("")
			const path = await step("node", async () => {
				const p = await run.init({ dir: plan.node, appKey, profile, listen: plan.listen, roots: [root.rootId], accessTemplate: t("run.accessTemplate") })
				// only this computer unless asked for: the local network then reaches it, and mDNS answers there
				const config = JSON.parse(await run.readConfig(p)) as Record<string, unknown>
				await run.writeConfig(p, JSON.stringify(withLan(config, lan), null, "\t") + "\n")
				return p
			})
			await startAndConnect(path)
			setResult({ rootId: root.rootId, node: path, appKey })
		} catch (e) {
			setError(errorText(e, i18n))
		}
	}
	const icon = (s: StepState | undefined) => s === "busy" ? <Spinner size="extra-tiny" /> : s === "done"
		? <CheckmarkCircleRegular style={{ color: tokens.colorPaletteGreenForeground1 }} />
		: s === "failed" ? <DismissCircleRegular style={{ color: tokens.colorPaletteRedForeground1 }} /> : <CircleRegular style={{ color: tokens.colorNeutralForeground3 }} />
	const started = Object.keys(steps).length > 0
	const failed = started && !!error
	const restoreForm = (
		<div className={styles.form}>
			<Body1>{t("wizard.restoreIntro")}</Body1>
			<Field label={t("wizard.restoreFrom")} required>
				<PathInput kind="folder" value={from} placeholder={"E:\\…\\my-network"} onChange={(_, d) => setFrom(d.value)} onPick={setFrom} />
			</Field>
			<Field label={t("wizard.restoreTo")} hint={toChosen ? undefined : t("wizard.restoreToHint")} required>
				<PathInput kind="folder" value={to} placeholder={"C:\\…\\my-network"}
					onChange={(_, d) => { setTo(d.value); setToChosen(d.value.trim() !== "") }}
					onPick={(p) => { setTo(p); setToChosen(true) }} />
			</Field>
			<Button className={styles.more} appearance="transparent" size="small" onClick={() => setMode("new")}>{t("wizard.toNew")}</Button>
		</div>
	)
	const form = mode === "restore" ? restoreForm : (
		<div className={styles.form}>
			<Body1>{t("wizard.intro")}</Body1>
			<Field label={t("wizard.dir")} required>
				<PathInput kind="folder" value={dir} placeholder={"C:\\…\\my-network"} onChange={(_, d) => setDir(d.value)} onPick={setDir} />
			</Field>
			<Field label={t("signing.passphrase")} required
				hint={own ? t("wizard.passOwnHint") : t("wizard.passHint")}
				validationMessage={short ? t("error.passphraseShort") : undefined}>
				<SecretInput key={own ? "own" : "generated"} revealed={!own} value={pass}
					onChange={(_, d) => { setPass(d.value); setOwn(true) }}
					onGenerate={() => { setPass(generatePassphrase()); setOwn(false); setPass2("") }} />
			</Field>
			{own ? (
				<Field label={t("signing.passphraseRepeat")} required validationMessage={mismatch ? t("signing.passphraseMismatch") : undefined}>
					<SecretInput value={pass2} onChange={(_, d) => setPass2(d.value)} />
				</Field>
			) : null}
			<Button className={styles.more} appearance="transparent" size="small"
				icon={advanced ? <ChevronDownRegular /> : <ChevronRightRegular />} onClick={() => setAdvanced(!advanced)}>
				{t("wizard.advanced")}
			</Button>
			{advanced ? (
				<div className={styles.advanced}>
					<Field label={t("wizard.profile")}>
						<RadioGroup value={profile} onChange={(_, d) => setProfile(d.value as "pq" | "classic")}>
							<Radio value="pq" label={t("wizard.profilePq")} />
							<Radio value="classic" label={t("wizard.profileClassic")} />
						</RadioGroup>
					</Field>
					<Switch checked={lan} label={t("lan.label")} onChange={(_, d) => setLan(d.checked)} />
					<Caption1 className={styles.hint}>{t("lan.hint")}</Caption1>
				</div>
			) : null}
			<Button className={styles.more} appearance="transparent" size="small" icon={<ArrowUndoRegular />} onClick={() => setMode("restore")}>{t("wizard.toRestore")}</Button>
			<Button className={styles.more} appearance="transparent" size="small" icon={<TicketDiagonalRegular />} onClick={() => { close(); joinOpen.set({}) }} data-action="join">{t("wizard.join")}</Button>
		</div>
	)
	const progress = (
		<div className={styles.steps} role="list" aria-label={t("wizard.progress")}>
			{(mode === "restore" ? RESTORE_STEPS : STEPS).map((s) => <div key={s} className={styles.step} role="listitem" data-step={s} data-state={steps[s] ?? "todo"}>{icon(steps[s])}<Body1>{t("wizard.step." + s)}</Body1></div>)}
			{error ? <Caption1 role="alert" className={styles.error}><MessageText text={error} /></Caption1> : null}
		</div>
	)
	const done = result ? (
		<div className={styles.form} data-wizard="done">
			<div className={styles.done}>
				<CheckmarkCircleFilled fontSize={24} style={{ color: tokens.colorPaletteGreenForeground1 }} />
				<Text weight="semibold">{t(mode === "restore" ? "wizard.restored" : "wizard.done")}</Text>
			</div>
			{result.rootId ? <Field label={t("wizard.rootId")}><IdText id={result.rootId} keep={14} /></Field> : null}
			{result.appKey ? <Field label={t("wizard.appKey")} hint={t("wizard.appKeyHint")}><SecretText text={result.appKey} /></Field> : null}
			{mode === "new" ? <>
				<div className={styles.card} data-card="passphrase">
					<div className={styles.done}>
						{secured ? <CheckmarkCircleFilled style={{ color: tokens.colorPaletteGreenForeground1 }} /> : null}
						<Text weight="semibold">{t("wizard.passTitle")}</Text>
					</div>
					<Caption1 className={styles.hint}>{t("wizard.passSave")}</Caption1>
					<div className={styles.done}>
						<SecretText text={donePass} onCopied={() => setSecured(true)} />
						<Button icon={<PrintRegular />} onClick={() => { sheet(); setSecured(true) }}>{t("sheet.print")}</Button>
					</div>
				</div>
				<div className={styles.card}>
					<Text weight="semibold">{t("wizard.backupTitle")}</Text>
					<Caption1 className={styles.hint}>{t("wizard.backupHint")}</Caption1>
					<div><Button icon={<SaveRegular />} onClick={() => void backup()}>{t("backup.create")}</Button></div>
					{backedUp ? <Caption1 className={styles.hint}>{t("wizard.backedUp", { dir: backedUp })}</Caption1> : null}
				</div>
				{warnLeave ? (
					<Caption1 role="alert" className={styles.error}>{t("wizard.passNotSaved")}</Caption1>
				) : null}
			</> : <Caption1 className={styles.hint}>{t("wizard.restoredHint")}</Caption1>}
			{mode === "new" ? <Caption1 className={styles.hint}>{t("wizard.next")}</Caption1> : null}
		</div>
	) : null
	return (
		<Dialog open={shown} onOpenChange={(_, d) => { if (!d.open) leave(close) }} modalType={busy ? "alert" : "modal"}>
			<DialogSurface className={styles.surface} aria-label={t("wizard.title")}>
				<DialogBody>
					<DialogTitle>{t(mode === "restore" ? "wizard.toRestore" : "wizard.title")}</DialogTitle>
					<DialogContent>
						{result ? done : started ? progress : form}
					</DialogContent>
					<DialogActions>
						{result && warnLeave ? <>
							<Button appearance="primary" onClick={() => setWarnLeave(undefined)}>{t("wizard.stay")}</Button>
							<Button onClick={() => warnLeave()}>{t("wizard.leaveAnyway")}</Button>
						</> : result ? <>
							<Button appearance="primary" onClick={() => leave(() => { close(); shell.selectWorkspace("overview") })}>{t("wizard.toOverview")}</Button>
							<Button onClick={() => leave(() => { close(); shell.selectWorkspace("access") })}>{t("wizard.toSign")}</Button>
						</> : failed ? <>
							<Button appearance="primary" onClick={() => { setSteps({}); setError(undefined); if (mode === "new") { setPass(generatePassphrase()); setOwn(false) } }}>{t("wizard.back")}</Button>
							<Button onClick={close}>{t("wizard.cancel")}</Button>
						</> : <>
							<Button appearance="primary" disabled={!ready || started} onClick={() => void (mode === "restore" ? restore() : go())}>{t(mode === "restore" ? "wizard.restore" : "wizard.create")}</Button>
							<Button disabled={busy} onClick={close}>{t("wizard.cancel")}</Button>
						</>}
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}

/** Extension "First network": the dialog above the whole app, opened by the command `ui.firstNetwork`. */
export const firstNetworkExtension = defineService({
	friendlyName: "first-network",
	consumes: [ShellServiceIdentity, CommandServiceIdentity],
	factory: (shell: IShellService, commands: ICommandService): IDisposable => {
		const list = [
			shell.addFullscreen({ key: "first-network", component: Wizard }),
			commands.addCommand({ id: "ui.firstNetwork", title: "wizard.open", description: "open the wizard \"first network\"", execute: () => open.set(true) }),
		]
		return { dispose: () => list.forEach((d) => d.dispose()) }
	},
})
