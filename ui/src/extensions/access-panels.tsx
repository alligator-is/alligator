/**
 * Workspace "Access" (PLANUNG 61, step 5.2): who may do what on the selected node – roots, groups,
 * tokens the node presents, revocations. Files, root IDs and tokens are read in the Rust part
 * (`admin` command); the UI only passes texts and paths.
 */
import { useState } from "react"
import { Button, Caption1, Field, Input, Text, Tooltip } from "@fluentui/react-components"
import { AddRegular, ArrowClockwiseRegular, DeleteRegular, KeyRegular, PeopleTeamRegular, ShieldDismissRegular, ShieldKeyholeRegular, TicketDiagonalRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import { NotificationServiceIdentity, ShellServiceIdentity, type IShellService } from "../core/identities.ts"
import { groups as readGroups, words } from "../services/admin-forms.ts"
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

/** Panel "Roots": the roots whose tokens the node accepts (`admin.roots.*`). */
export function RootsPanel() {
	const styles = useViewStyles()
	const t = useText()
	const { id, network } = useSelectedNode()
	const roots = useNodeData(id, (n) => network.admin(n, "roots.ls", [], true) as Promise<string[]>)
	const action = useAction()
	const [root, setRoot] = useState("")
	const [pqKey, setPqKey] = useState("")
	if (id === undefined) return <NoNode />
	return (
		<div className={styles.root}>
			<div className={styles.row}>
				<Caption1 className={`${styles.hint} ${styles.grow}`}>{t("roots.hint")}</Caption1>
				<Reload busy={roots.busy} onClick={() => void roots.reload()} />
			</div>
			<LoadError error={roots.error} />
			{roots.data?.length === 0 ? <Caption1 className={styles.hint}>{t("roots.none")}</Caption1> : null}
			{(roots.data ?? []).map((r) => (
				<div key={r} className={styles.item}>
					<span className={styles.grow}><IdText id={r} keep={16} /></span>
					<ConfirmButton size="small" appearance="subtle" icon={<DeleteRegular />} disabled={action.busy}
						onConfirm={() => void action.run("roots.removed", () => network.admin(id, "roots.remove", [r]), roots.reload)}>
						{t("view.remove")}
					</ConfirmButton>
				</div>
			))}
			<div className={styles.section}>
				<Field label={t("roots.add")} hint={t("roots.addHint")}>
					<Input value={root} onChange={(_, d) => setRoot(d.value)} />
				</Field>
				<Field label={t("roots.pqKey")} hint={t("roots.pqKeyHint")}>
					<Input value={pqKey} onChange={(_, d) => setPqKey(d.value)} />
				</Field>
				<Button appearance="primary" icon={<AddRegular />} disabled={!root.trim() || action.busy}
					onClick={() => void action.run("roots.added", () => network.admin(id, "roots.add", pqKey.trim() ? [root, pqKey] : [root]), () => {
						setRoot("")
						setPqKey("")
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
		shell.addWorkspace({ key: "access", title: "workspace.access", icon: ShieldKeyholeRegular, order: 20, description: "workspace.access.desc" }),
		shell.addPanel({ key: "roots", title: "roots.title", icon: KeyRegular, content: RootsPanel, defaultDock: "right", order: 20, workspaces: ["access"], expert: true }),
		shell.addPanel({ key: "groups", title: "groups.title", icon: PeopleTeamRegular, content: GroupsPanel, defaultDock: "right", order: 10, workspaces: ["access"], expert: true }),
		shell.addPanel({ key: "tokens", title: "tokens.title", icon: TicketDiagonalRegular, content: TokensPanel, defaultDock: "right", order: 30, workspaces: ["access"], expert: true }),
		shell.addPanel({ key: "revocations", title: "revocations.title", icon: ShieldDismissRegular, content: RevocationsPanel, defaultDock: "right", order: 40, workspaces: ["access"], expert: true }),
	]
	return { dispose: () => parts.forEach((p) => p.dispose()) }
}

/** Extension "Access": roots, groups, tokens and revocations in their own workspace. */
export const accessExtension = defineService({
	friendlyName: "access",
	consumes: [ShellServiceIdentity],
	factory: (shell) => addAccess(shell),
})
