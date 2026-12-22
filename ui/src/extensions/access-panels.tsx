/**
 * Workspace "Access" (PLANUNG 61, step 5.2): who may do what on the selected node – roots, groups,
 * tokens the node presents, revocations. Files, root IDs and tokens are read in the Rust part
 * (`admin` command); the UI only passes texts and paths.
 */
import { useState } from "react"
import { Button, Caption1, Checkbox, Field, Input, Text, Tooltip } from "@fluentui/react-components"
import { AddRegular, ArrowClockwiseRegular, DeleteRegular, KeyRegular, PeopleTeamRegular, ShieldDismissRegular, ShieldKeyholeRegular, TicketDiagonalRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import { NotificationServiceIdentity, ShellServiceIdentity, type IShellService } from "../core/identities.ts"
import { groups as readGroups, rootInfos, scopeLine, scopeText, words, type RootInfo } from "../services/admin-forms.ts"
import { useOptionalService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { ConfirmButton, NoNode, useNodeData, useSelectedNode, useViewStyles, IdText, LoadError } from "./node-view.tsx"
import { PathInput } from "./path-input.tsx"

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

/** Inputs of a scope (PLANUNG BR11): unrestricted, or two lists of words. */
function ScopeFields({ all, setAll, prefixes, setPrefixes, groups, setGroups }: {
	all: boolean, setAll: (v: boolean) => void, prefixes: string, setPrefixes: (v: string) => void, groups: string, setGroups: (v: string) => void,
}) {
	const t = useText()
	return (
		<>
			<Checkbox label={t("roots.all")} checked={all} onChange={(_, d) => setAll(d.checked === true)} />
			{all ? null : (
				<>
					<Field label={t("roots.prefixes")} hint={t("roots.prefixesHint")}><Input value={prefixes} onChange={(_, d) => setPrefixes(d.value)} /></Field>
					<Field label={t("roots.groups")} hint={t("roots.groupsHint")}><Input value={groups} onChange={(_, d) => setGroups(d.value)} /></Field>
				</>
			)}
		</>
	)
}

/** The scope column of a root: "all" or the prefixes and groups. */
export function ScopeText({ root }: { root: RootInfo }) {
	const t = useText()
	const styles = useViewStyles()
	if (!root.scope) return <Caption1 className={styles.hint}>{t("roots.scopeAll")}</Caption1>
	const [p, g] = scopeLine(root.scope)
	return <div className={styles.mono}>{t("roots.scopeLine", { prefixes: p, groups: g })}</div>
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
	const [all, setAll] = useState(true)
	const [prefixes, setPrefixes] = useState("")
	const [groups, setGroups] = useState("")
	const [editing, setEditing] = useState<string | undefined>(undefined)
	const [eAll, setEAll] = useState(true)
	const [ePrefixes, setEPrefixes] = useState("")
	const [eGroups, setEGroups] = useState("")
	if (id === undefined) return <NoNode />
	const edit = (r: RootInfo) => {
		setEditing(r.id)
		setEAll(!r.scope)
		setEPrefixes((r.scope?.prefixes ?? []).map((p) => (p === "" ? '""' : p)).join(" "))
		setEGroups((r.scope?.groups ?? []).join(" "))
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
					<ScopeFields all={eAll} setAll={setEAll} prefixes={ePrefixes} setPrefixes={setEPrefixes} groups={eGroups} setGroups={setEGroups} />
					<div className={styles.row}>
						<Button appearance="primary" disabled={action.busy}
							onClick={() => void action.run("roots.scopeSaved", () => network.admin(id, "roots.scope", [editing, scopeText(eAll, ePrefixes, eGroups)]), () => {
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
				<ScopeFields all={all} setAll={setAll} prefixes={prefixes} setPrefixes={setPrefixes} groups={groups} setGroups={setGroups} />
				{root.trim() && all ? <Caption1 className={styles.hint}>{t("roots.allWarning")}</Caption1> : null}
				<Button appearance="primary" icon={<AddRegular />} disabled={!root.trim() || action.busy}
					onClick={() => void action.run("roots.added", () => network.admin(id, "roots.add", all ? (pqKey.trim() ? [root, pqKey] : [root]) : [root, pqKey, scopeText(false, prefixes, groups)]), () => {
						setRoot("")
						setPqKey("")
						setAll(true)
						setPrefixes("")
						setGroups("")
						return roots.reload()
					})}>
					{t("roots.addButton")}
				</Button>
			</div>
		</div>
	)
}

/** Panel "Groups": named sets of rights and prefixes for `group(...)` in tokens (`admin.groups.*`). */
export function GroupsPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id, network } = useSelectedNode()
	const list = useNodeData(id, async (n) => readGroups(await network.call(n, "admin.groups.ls", [])))
	const action = useAction()
	const [name, setName] = useState("")
	const [rights, setRights] = useState("")
	const [prefixes, setPrefixes] = useState("")
	if (id === undefined) return <NoNode />
	const edit = (g: { name: string, rights: string[], prefixes: string[] }) => {
		setName(g.name)
		setRights(g.rights.join(" "))
		setPrefixes(g.prefixes.join(" "))
	}
	return (
		<div className={styles.root}>
			<div className={styles.row}>
				<Caption1 className={`${styles.hint} ${styles.grow}`}>{t("groups.hint")}</Caption1>
				<Reload busy={list.busy} onClick={() => void list.reload()} />
			</div>
			<LoadError error={list.error} />
			{list.data?.length === 0 ? <Caption1 className={styles.hint}>{t("groups.none")}</Caption1> : null}
			{(list.data ?? []).map((g) => (
				<div key={g.name} className={styles.item} style={{ cursor: "pointer" }} onClick={() => edit(g)}>
					<div className={styles.grow}>
						<Text weight="semibold">{g.name}</Text>
						<div className={styles.mono}>{[...g.rights, ...g.prefixes.map((p) => p + "*")].join(" ")}</div>
					</div>
					<ConfirmButton size="small" appearance="subtle" icon={<DeleteRegular />} disabled={action.busy}
						onConfirm={() => void action.run("groups.removed", () => network.call(id, "admin.groups.remove", [g.name]), list.reload)}>
						{t("view.remove")}
					</ConfirmButton>
				</div>
			))}
			<div className={styles.section}>
				<Field label={t("groups.name")}><Input value={name} onChange={(_, d) => setName(d.value)} /></Field>
				<Field label={t("groups.rights")} hint={t("groups.rightsHint")}><Input value={rights} onChange={(_, d) => setRights(d.value)} /></Field>
				<Field label={t("groups.prefixes")} hint={t("groups.prefixesHint")}><Input value={prefixes} onChange={(_, d) => setPrefixes(d.value)} /></Field>
				<Button appearance="primary" disabled={!name.trim() || action.busy}
					onClick={() => void action.run("groups.saved", () => network.call(id, "admin.groups.set", [name.trim(), words(rights), words(prefixes)]), list.reload)}>
					{t("groups.save")}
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
			</div>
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

/** Registers the workspace "Access" and its panels (right dock); the nodes panel is in every workspace. */
export function addAccess(shell: IShellService): IDisposable {
	const parts = [
		shell.addWorkspace({ key: "access", title: "workspace.access", icon: ShieldKeyholeRegular, order: 10, description: "workspace.access.desc" }),
		shell.addPanel({ key: "roots", title: "roots.title", icon: KeyRegular, content: RootsPanel, defaultDock: "right", order: 0, workspaces: ["access"] }),
		shell.addPanel({ key: "groups", title: "groups.title", icon: PeopleTeamRegular, content: GroupsPanel, defaultDock: "right", order: 10, workspaces: ["access"] }),
		shell.addPanel({ key: "tokens", title: "tokens.title", icon: TicketDiagonalRegular, content: TokensPanel, defaultDock: "right", order: 20, workspaces: ["access"] }),
		shell.addPanel({ key: "revocations", title: "revocations.title", icon: ShieldDismissRegular, content: RevocationsPanel, defaultDock: "right", order: 30, workspaces: ["access"] }),
	]
	return { dispose: () => parts.forEach((p) => p.dispose()) }
}

/** Extension "Access": roots, groups, tokens and revocations in their own workspace. */
export const accessExtension = defineService({
	friendlyName: "access",
	consumes: [ShellServiceIdentity],
	factory: (shell) => addAccess(shell),
})
