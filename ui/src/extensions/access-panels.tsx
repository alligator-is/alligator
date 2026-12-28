/**
 * Workspace "Access" (PLANUNG 61, step 5.2): who may do what on the selected node – roots, groups,
 * tokens the node presents, revocations. Files, root IDs and tokens are read in the Rust part
 * (`admin` command); the UI only passes texts and paths.
 */
import { useState } from "react"
import { Button, Caption1, Checkbox, Field, Input, Text, Tooltip } from "@fluentui/react-components"
import { AddRegular, ArrowClockwiseRegular, DeleteRegular, LocationRegular, ShieldDismissRegular, ShieldKeyholeRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import { NotificationServiceIdentity, ShellServiceIdentity, type IShellService } from "../core/identities.ts"
import { daysValid, rootInfos, scopeForm, scopeLine, scopeText, words, type RootInfo, type ScopeForm } from "../services/admin-forms.ts"
import { useOptionalService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { ConfirmButton, NoNode, useNodeData, useSelectedNode, useViewStyles, IdText, LoadError } from "./node-view.tsx"
import { PathInput } from "./path-input.tsx"
import { ZonesDialog } from "./zones-dialog.tsx"

/** Runs an action and tells the user it worked; errors are already reported by the network service. */
export function useAction() {
	const t = useText()
	const notifications = useOptionalService(NotificationServiceIdentity)
	const [busy, setBusy] = useState(false)
	const run = async (doneKey: string, f: () => Promise<unknown>, after?: () => unknown): Promise<boolean> => {
		setBusy(true)
		try {
			await f()
			notifications?.notify({ intent: "success", title: t(doneKey) })
			await after?.()
			return true
		} catch {
			return false
		} finally {
			setBusy(false)
		}
	}
	return { busy, run }
}

function Reload({ onClick, busy }: { onClick: () => void, busy: boolean }) {
	const t = useText()
	return (
		<Tooltip content={t("view.reload")} relationship="label">
			<Button size="small" appearance="subtle" icon={<ArrowClockwiseRegular />} disabled={busy} onClick={onClick} />
		</Tooltip>
	)
}

/** Inputs of a scope (PLANUNG BR11): unrestricted, or two lists of words and the days (MD1). */
function ScopeFields({ form, set }: { form: ScopeForm, set: (f: ScopeForm) => void }) {
	const t = useText()
	const wrongDays = daysValid(form.maxDays) ? {} : { validationState: "error" as const, validationMessage: t("roots.maxDaysWrong") }
	return (
		<>
			<Checkbox label={t("roots.all")} checked={form.all} onChange={(_, d) => set({ ...form, all: d.checked === true })} />
			{form.all ? null : (
				<>
					<Field label={t("roots.prefixes")} hint={t("roots.prefixesHint")}><Input value={form.prefixes} onChange={(_, d) => set({ ...form, prefixes: d.value })} /></Field>
					<Field label={t("roots.groups")} hint={t("roots.groupsHint")}><Input value={form.groups} onChange={(_, d) => set({ ...form, groups: d.value })} /></Field>
					<Field label={t("roots.maxDays")} hint={t("roots.maxDaysHint")} {...wrongDays}><Input value={form.maxDays} onChange={(_, d) => set({ ...form, maxDays: d.value })} /></Field>
				</>
			)}
		</>
	)
}
/** Whether a scope as typed can be sent. */
const ready = (f: ScopeForm) => f.all || daysValid(f.maxDays)

/** The scope column of a root: "all" or the prefixes and groups. */
export function ScopeText({ root }: { root: RootInfo }) {
	const t = useText()
	const styles = useViewStyles()
	if (!root.scope) return <Caption1 className={styles.hint}>{t("roots.scopeAll")}</Caption1>
	const [p, g] = scopeLine(root.scope)
	const days = root.scope.maxDays === undefined ? "" : ` · ${t("roots.scopeDays", { days: String(root.scope.maxDays) })}`
	return <div className={styles.mono}>{t("roots.scopeLine", { prefixes: p, groups: g })}{days}</div>
}

/** Panel "Roots": the roots whose tokens the node accepts, each with its scope (`admin.roots.*`). */
export function RootsPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id, network } = useSelectedNode()
	const roots = useNodeData(id, async (n) => rootInfos(await network.admin(n, "roots.info", [], true)))
	const action = useAction()
	const [root, setRoot] = useState("")
	const [pqKey, setPqKey] = useState("")
	const [scope, setScope] = useState(scopeForm())
	const [editing, setEditing] = useState<string | undefined>(undefined)
	const [edited, setEdited] = useState(scopeForm())
	if (id === undefined) return <NoNode />
	const edit = (r: RootInfo) => {
		setEditing(r.id)
		setEdited(scopeForm(r.scope))
	}
	return (
		<div className={styles.root}>
			<div className={styles.row}>
				<Caption1 className={`${styles.hint} ${styles.grow}`}>{t("roots.hint")}</Caption1>
				<Reload busy={roots.busy} onClick={() => void roots.reload()} />
			</div>
			<LoadError error={roots.error} />
			{roots.data?.length === 0 ? <Caption1 className={styles.hint}>{t("roots.none")}</Caption1> : null}
			{(roots.data ?? []).map((r) => (
				<div key={r.id} className={styles.item} style={{ cursor: "pointer" }} onClick={() => edit(r)}>
					<div className={styles.grow}>
						<IdText id={r.id} keep={16} />
						<ScopeText root={r} />
					</div>
					<ConfirmButton size="small" appearance="subtle" icon={<DeleteRegular />} disabled={action.busy}
						onConfirm={() => void action.run("roots.removed", () => network.admin(id, "roots.remove", [r.id]), roots.reload)}>
						{t("view.remove")}
					</ConfirmButton>
				</div>
			))}
			{editing === undefined ? null : (
				<div className={styles.section}>
					<Text weight="semibold">{t("roots.scopeOf")} <IdText id={editing} keep={16} /></Text>
					<ScopeFields form={edited} set={setEdited} />
					<div className={styles.row}>
						<Button appearance="primary" disabled={action.busy || !ready(edited)}
							onClick={() => void action.run("roots.scopeSaved", () => network.admin(id, "roots.scope", [editing, scopeText(edited)]), () => {
								setEditing(undefined)
								return roots.reload()
							})}>
							{t("roots.scopeSave")}
						</Button>
						<Button appearance="subtle" onClick={() => setEditing(undefined)}>{t("wizard.cancel")}</Button>
					</div>
				</div>
			)}
			<div className={styles.section}>
				<Field label={t("roots.add")} hint={t("roots.addHint")}>
					<Input value={root} onChange={(_, d) => setRoot(d.value)} />
				</Field>
				<Field label={t("roots.pqKey")} hint={t("roots.pqKeyHint")}>
					<Input value={pqKey} onChange={(_, d) => setPqKey(d.value)} />
				</Field>
				<ScopeFields form={scope} set={setScope} />
				{root.trim() && scope.all ? <Caption1 className={styles.hint}>{t("roots.allWarning")}</Caption1> : null}
				<Button appearance="primary" icon={<AddRegular />} disabled={!root.trim() || action.busy || !ready(scope)}
					onClick={() => void action.run("roots.added", () => network.admin(id, "roots.add", scope.all ? (pqKey.trim() ? [root, pqKey] : [root]) : [root, pqKey, scopeText(scope)]), () => {
						setRoot("")
						setPqKey("")
						setScope(scopeForm())
						return roots.reload()
					})}>
					{t("roots.addButton")}
				</Button>
			</div>
		</div>
	)
}

/** Panel "Tokens": tokens the node itself presents to other nodes (`admin.tokens.*`). */
export function TokensPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id, network } = useSelectedNode()
	const list = useNodeData(id, (n) => network.call(n, "admin.tokens.ls", []) as Promise<string[]>)
	const action = useAction()
	const [token, setToken] = useState("")
	const [zones, setZones] = useState(false)
	const node = useStore(network.nodes).find((n) => n.id === id)
	if (id === undefined) return <NoNode />
	return (
		<div className={styles.root}>
			<div className={styles.row}>
				<Caption1 className={`${styles.hint} ${styles.grow}`}>{t("tokens.hint")}</Caption1>
				<Reload busy={list.busy} onClick={() => void list.reload()} />
			</div>
			<LoadError error={list.error} />
			{list.data?.length === 0 ? <Caption1 className={styles.hint}>{t("tokens.none")}</Caption1> : null}
			{(list.data ?? []).map((r) => (
				<div key={r} className={styles.item}>
					<Tooltip content={r.replace(/^hex:/, "")} relationship="description">
						<span className={styles.grow}><IdText id={r.replace(/^hex:/, "")} keep={12} /></span>
					</Tooltip>
					<ConfirmButton size="small" appearance="subtle" icon={<DeleteRegular />} disabled={action.busy}
						onConfirm={() => void action.run("tokens.removed", () => network.call(id, "admin.tokens.remove", [r]), list.reload)}>
						{t("view.remove")}
					</ConfirmButton>
				</div>
			))}
			<div className={styles.section}>
				<Field label={t("tokens.put")} hint={t("tokens.putHint")}><Input value={token} onChange={(_, d) => setToken(d.value)} /></Field>
				<Button appearance="primary" icon={<AddRegular />} disabled={!token.trim() || action.busy}
					onClick={() => void action.run("tokens.added", () => network.admin(id, "tokens.put", [token]), () => {
						setToken("")
						return list.reload()
					})}>
					{t("tokens.putButton")}
				</Button>
				<Button icon={<LocationRegular />} disabled={!node} onClick={() => setZones(true)} data-zones="">{t("zones.button")}</Button>
			</div>
			{zones && node ? <ZonesDialog node={node} onClose={() => setZones(false)} onDone={list.reload} /> : null}
		</div>
	)
}

/** Panel "Revocations": hands a signed revocation (`….rev` from `alligator token revoke`) to the node. */
export function RevocationsPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id, network } = useSelectedNode()
	const action = useAction()
	const [file, setFile] = useState("")
	if (id === undefined) return <NoNode />
	return (
		<div className={styles.root}>
			<Caption1 className={styles.hint}>{t("revocations.hint")}</Caption1>
			<Field label={t("revocations.file")}><PathInput kind="open" filter={["Widerruf / revocation", ["rev"]]} value={file} placeholder={"C:\\…\\token.rev"} onChange={(_, d) => setFile(d.value)} onPick={setFile} /></Field>
			<Button appearance="primary" icon={<ShieldDismissRegular />} disabled={!file.trim() || action.busy}
				onClick={() => void action.run("revocations.added", () => network.admin(id, "revocations.put", [file]), () => setFile(""))}>
				{t("revocations.put")}
			</Button>
		</div>
	)
}

/** Registers the workspace "Access"; its middle is access-view.tsx, the node panels below sit in the node view. */
export function addAccess(shell: IShellService): IDisposable {
	const parts = [
		shell.addWorkspace({ key: "access", title: "workspace.access", icon: ShieldKeyholeRegular, order: 20, description: "workspace.access.desc" }),
	]
	return { dispose: () => parts.forEach((p) => p.dispose()) }
}

/** Extension "Access": the workspace. */
export const accessExtension = defineService({
	friendlyName: "access",
	consumes: [ShellServiceIdentity],
	factory: (shell) => addAccess(shell),
})
