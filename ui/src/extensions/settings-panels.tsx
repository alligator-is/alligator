/**
 * Configuration and privacy of the selected node (PLANUNG 61, step 5.2), in the workspace "Access":
 * `admin.config.get|set` with lines `key=value` like `alligator node config set`, and export or
 * deletion of what the node keeps about a peer (`admin.privacy.*`, SPEC 14.4).
 */
import { useState } from "react"
import { Button, Caption1, Field, Input, Textarea, tokens, Tooltip } from "@fluentui/react-components"
import { ArrowClockwiseRegular, DeleteRegular, LockClosedRegular, SaveRegular, SettingsRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import { NotificationServiceIdentity, ShellServiceIdentity, type IShellService } from "../core/identities.ts"
import { configArgs, flatten } from "../services/admin-forms.ts"
import { useOptionalService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { ConfirmButton, IdInput, NoNode, useIdMask, useNodeData, useSelectedNode, useViewStyles, LoadError } from "./node-view.tsx"

/** Panel "Configuration": the node's settings, and changes as `key=value` lines. */
export function ConfigPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id, network } = useSelectedNode()
	const notifications = useOptionalService(NotificationServiceIdentity)
	const config = useNodeData(id, (n) => network.call(n, "admin.config.get", []))
	const [changes, setChanges] = useState("")
	const [busy, setBusy] = useState(false)
	if (id === undefined) return <NoNode />
	const parsed = configArgs(changes)
	const save = async () => {
		if (!parsed || Object.keys(parsed).length === 0) return
		setBusy(true)
		try {
			await network.call(id, "admin.config.set", [parsed])
			notifications?.notify({ intent: "success", title: t("config.saved") })
			setChanges("")
			await config.reload()
		} catch {
			// reported by the network service
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className={styles.root}>
			<div className={styles.row}>
				<Caption1 className={`${styles.hint} ${styles.grow}`}>{t("config.hint")}</Caption1>
				<Tooltip content={t("view.reload")} relationship="label">
					<Button size="small" appearance="subtle" icon={<ArrowClockwiseRegular />} disabled={config.busy} onClick={() => void config.reload()} />
				</Tooltip>
			</div>
			<LoadError error={config.error} />
			<table className={styles.table}>
				<tbody>
					{config.data !== undefined ? flatten(config.data).map(([k, v]) => (
						<tr key={k} style={{ cursor: "pointer" }} onClick={() => setChanges((c) => (c.trim() ? c.trimEnd() + "\n" : "") + `${k}=${v}`)}>
							<td className={styles.td} style={{ color: tokens.colorNeutralForeground3 }}>{k}</td>
							<td className={styles.tdWrap}>{v}</td>
						</tr>
					)) : null}
				</tbody>
			</table>
			<div className={styles.section}>
				<Field label={t("config.changes")} hint={t("config.changesHint")} validationMessage={parsed ? undefined : t("config.invalid")}>
					<Textarea value={changes} resize="vertical" placeholder={"mode=open\nlimits.admissionS=5"} onChange={(_, d) => setChanges(d.value)}
						textarea={{ style: { fontFamily: tokens.fontFamilyMonospace } }} />
				</Field>
				<Button appearance="primary" icon={<SaveRegular />} disabled={!parsed || Object.keys(parsed).length === 0 || busy} onClick={() => void save()}>
					{t("config.save")}
				</Button>
			</div>
		</div>
	)
}

/** Panel "Privacy": what the node keeps about a peer – export, or delete (SPEC 14.4). */
export function PrivacyPanel() {
	const mask = useIdMask()
	const styles = useViewStyles()
	const t = useText()
	const { id, network } = useSelectedNode()
	const notifications = useOptionalService(NotificationServiceIdentity)
	const [peer, setPeer] = useState("")
	const [result, setResult] = useState<string | undefined>()
	const [busy, setBusy] = useState(false)
	if (id === undefined) return <NoNode />
	const run = async (op: "privacy.export" | "privacy.delete") => {
		setBusy(true)
		try {
			const r = await network.admin(id, op, [peer])
			setResult(JSON.stringify(r, null, 2))
			if (op === "privacy.delete") notifications?.notify({ intent: "success", title: t("privacy.deleted") })
		} catch {
			setResult(undefined)
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className={styles.root}>
			<Caption1 className={styles.hint}>{t("privacy.hint")}</Caption1>
			<Field label={t("privacy.peer")}><IdInput value={peer} onChange={(_, d) => { setPeer(d.value); setResult(undefined) }} /></Field>
			<div className={styles.row}>
				<Button disabled={!peer.trim() || busy} onClick={() => void run("privacy.export")}>{t("privacy.export")}</Button>
				<ConfirmButton icon={<DeleteRegular />} disabled={!peer.trim() || busy} onConfirm={() => void run("privacy.delete")}>{t("privacy.delete")}</ConfirmButton>
			</div>
			{result !== undefined ? <pre className={styles.pre}>{mask(result)}</pre> : null}
		</div>
	)
}

/** Registers the panels in the bottom dock of the workspace "Access". */
export function addSettings(shell: IShellService): IDisposable {
	const parts = [
		shell.addPanel({ key: "config", title: "config.title", icon: SettingsRegular, content: ConfigPanel, defaultDock: "bottom", order: 30, workspaces: ["network"], expert: true }),
		shell.addPanel({ key: "privacy", title: "privacy.title", icon: LockClosedRegular, content: PrivacyPanel, defaultDock: "bottom", order: 40, workspaces: ["network"], expert: true }),
	]
	return { dispose: () => parts.forEach((p) => p.dispose()) }
}

/** Extension "Settings": configuration and privacy of the node. */
export const settingsExtension = defineService({
	friendlyName: "settings",
	consumes: [ShellServiceIdentity],
	factory: (shell) => addSettings(shell),
})
