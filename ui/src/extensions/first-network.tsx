/**
 * Wizard "First network" (PLANUNG 61, step 5.7): from nothing to a running node in one go. A root file, a
 * node in its own folder that trusts the root, started in the app and connected over the local transport.
 * The passphrase goes to the Rust part once, like in the panel "Keys".
 */
import { useState } from "react"
import {
	Body1, Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field,
	makeStyles, Radio, RadioGroup, Spinner, tokens,
} from "@fluentui/react-components"
import { CheckmarkCircleRegular, CircleRegular, DismissCircleRegular, KeyMultipleRegular } from "@fluentui/react-icons"
import { generatePassphrase, PASSPHRASE_MIN } from "../services/passphrase.ts"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	CommandServiceIdentity, NetworkServiceIdentity, RunServiceIdentity, ShellServiceIdentity, SigningServiceIdentity,
	type ICommandService, type IShellService,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { firstNetworkPlan, randomAppKey } from "../services/first-network.ts"
import { errorText } from "../services/network-service.ts"
import { I18nServiceIdentity } from "../core/identities.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { IdText, SecretInput, SecretText } from "./node-view.tsx"
import { PathInput } from "./path-input.tsx"

const open = createStore(false)

const useStyles = makeStyles({
	form: { display: "flex", flexDirection: "column", gap: "10px" },
	steps: { display: "flex", flexDirection: "column", gap: "6px", marginTop: "8px" },
	step: { display: "flex", alignItems: "center", gap: "8px" },
	hint: { color: tokens.colorNeutralForeground3 },
	error: { color: tokens.colorPaletteRedForeground1, wordBreak: "break-word" },
})

type StepState = "todo" | "busy" | "done" | "failed"
const STEPS = ["root", "node", "start", "connect"] as const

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
	const run = useService(RunServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const shell = useService(ShellServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const [dir, setDir] = useState("")
	const [profile, setProfile] = useState<"pq" | "classic">("pq")
	const [pass, setPass] = useState("")
	const [pass2, setPass2] = useState("")
	const [mdns, setMdns] = useState(false)
	const [steps, setSteps] = useState<Record<string, StepState>>({})
	const [error, setError] = useState<string>()
	const [result, setResult] = useState<{ rootId: string, node: string, appKey: string }>()
	const busy = Object.values(steps).includes("busy")
	const close = () => {
		if (busy) return
		open.set(false)
		setSteps({})
		setError(undefined)
		setResult(undefined)
		setPass("")
		setPass2("")
	}
	const [generated, setGenerated] = useState(false)
	const short = pass !== "" && [...pass].length < PASSPHRASE_MIN
	const ready = dir.trim() !== "" && [...pass].length >= PASSPHRASE_MIN && pass === pass2
	const go = async () => {
		const plan = firstNetworkPlan(dir, profile)
		const appKey = randomAppKey()
		setError(undefined)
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
		try {
			const root = await step("root", () => signing.createRoot(plan.root, profile, pass))
			setPass("")
			setPass2("")
			const path = await step("node", async () => {
				const p = await run.init({ dir: plan.node, appKey, profile, listen: plan.listen, roots: [root.rootId], accessTemplate: t("run.accessTemplate") })
				// mDNS only when asked for: it answers in the whole local network
				const config = JSON.parse(await run.readConfig(p)) as Record<string, unknown>
				config.mdns = mdns
				await run.writeConfig(p, JSON.stringify(config, null, "\t") + "\n")
				return p
			})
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
			setResult({ rootId: root.rootId, node: path, appKey })
		} catch (e) {
			setError(errorText(e, i18n))
		}
	}
	const icon = (s: StepState | undefined) => s === "busy" ? <Spinner size="extra-tiny" /> : s === "done"
		? <CheckmarkCircleRegular style={{ color: tokens.colorPaletteGreenForeground1 }} />
		: s === "failed" ? <DismissCircleRegular style={{ color: tokens.colorPaletteRedForeground1 }} /> : <CircleRegular style={{ color: tokens.colorNeutralForeground3 }} />
	const started = Object.keys(steps).length > 0
	return (
		<Dialog open={shown} onOpenChange={(_, d) => { if (!d.open) close() }} modalType={busy ? "alert" : "modal"}>
			<DialogSurface aria-label={t("wizard.title")}>
				<DialogBody>
					<DialogTitle>{t("wizard.title")}</DialogTitle>
					<DialogContent>
						<div className={styles.form}>
							<Body1>{t("wizard.intro")}</Body1>
							<Field label={t("wizard.dir")} hint={t("wizard.dirHint")} required>
								<PathInput kind="folder" value={dir} disabled={started} placeholder={"C:\\…\\mein-netz"} onChange={(_, d) => setDir(d.value)} onPick={setDir} />
							</Field>
							<RadioGroup layout="horizontal" value={profile} disabled={started} onChange={(_, d) => setProfile(d.value as "pq" | "classic")}>
								<Radio value="pq" label={t("signing.profilePq")} />
								<Radio value="classic" label={t("signing.profileClassic")} />
							</RadioGroup>
							<Field label={t("signing.passphrase")} hint={t("wizard.passHint")} validationMessage={short ? t("error.passphraseShort") : undefined} required>
								<SecretInput value={pass} disabled={started} onChange={(_, d) => { setPass(d.value); setGenerated(false) }} />
							</Field>
							<Field label={t("signing.passphraseRepeat")} validationMessage={pass2 && pass !== pass2 ? t("signing.passphraseMismatch") : undefined} required>
								<SecretInput value={pass2} disabled={started} onChange={(_, d) => { setPass2(d.value); setGenerated(false) }} />
							</Field>
							<div>
								<Button size="small" icon={<KeyMultipleRegular />} disabled={started} onClick={() => { const p = generatePassphrase(); setPass(p); setPass2(p); setGenerated(true) }}>{t("passphrase.generate")}</Button>
							</div>
							{generated && !started ? <Caption1 className={styles.hint}>{t("passphrase.generated")}</Caption1> : null}
							<Checkbox checked={mdns} disabled={started} label={t("wizard.mdns")} onChange={(_, d) => setMdns(!!d.checked)} />
							{started ? (
								<div className={styles.steps} role="list" aria-label={t("wizard.progress")}>
									{STEPS.map((s) => <div key={s} className={styles.step} role="listitem" data-step={s} data-state={steps[s] ?? "todo"}>{icon(steps[s])}<Body1>{t("wizard.step." + s)}</Body1></div>)}
								</div>
							) : null}
							{error ? <Caption1 role="alert" className={styles.error}>{error}</Caption1> : null}
							{result ? (
								<div className={styles.form} data-wizard="done">
									<Body1>{t("wizard.done")}</Body1>
									<Field label={t("wizard.rootId")}><IdText id={result.rootId} keep={14} /></Field>
									<Field label={t("wizard.appKey")} hint={t("wizard.appKeyHint")}><SecretText text={result.appKey} /></Field>
									<Caption1 className={styles.hint}>{t("wizard.next")}</Caption1>
								</div>
							) : null}
						</div>
					</DialogContent>
					<DialogActions>
						{result ? <>
							<Button appearance="primary" onClick={() => { close(); shell.selectWorkspace("overview") }}>{t("wizard.toOverview")}</Button>
							<Button onClick={() => { close(); shell.selectWorkspace("sign") }}>{t("wizard.toSign")}</Button>
						</> : <>
							<Button appearance="primary" disabled={!ready || busy || (started && !error)} onClick={() => void go()}>{t("wizard.create")}</Button>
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
