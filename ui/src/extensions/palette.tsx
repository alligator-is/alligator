/**
 * Command palette (PLANUNG 61, step 5.7): Ctrl+K anywhere, type a few letters, Enter. Workspaces, the
 * panels of the current workspace, connected nodes and every command with a title.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { Caption1, Dialog, DialogSurface, Input, makeStyles, mergeClasses, Text, tokens } from "@fluentui/react-components"
import { SearchRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import {
	AppearanceServiceIdentity, CommandServiceIdentity, I18nServiceIdentity, NetworkServiceIdentity, NicknameServiceIdentity, SelectionServiceIdentity,
	ShellServiceIdentity, type IAppearanceService, type ICommandService, type II18nService, type IShellService,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { findEntries } from "../services/palette.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { PeerSymbol, idLabel, useHideIds } from "./node-view.tsx"

const open = createStore(false)
const NO_NAMES = createStore<Record<string, string>>({})

type Entry = { key: string, label: string, group: string, peer?: string, run: () => void }

const useStyles = makeStyles({
	surface: { width: "560px", maxWidth: "90vw", padding: "12px", alignSelf: "flex-start", marginTop: "12vh" },
	list: { display: "flex", flexDirection: "column", marginTop: "8px", maxHeight: "50vh", overflow: "auto" },
	entry: { display: "flex", alignItems: "center", gap: "8px", padding: "6px 8px", borderRadius: tokens.borderRadiusMedium, cursor: "pointer" },
	active: { backgroundColor: tokens.colorNeutralBackground1Selected },
	group: { color: tokens.colorNeutralForeground3, marginLeft: "auto", flexShrink: 0 },
	hint: { color: tokens.colorNeutralForeground3, padding: "6px 8px" },
})

function Palette() {
	const styles = useStyles()
	const t = useText()
	const shown = useStore(open)
	const shell = useService(ShellServiceIdentity)
	const commands = useService(CommandServiceIdentity)
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const workspaces = useStore(shell.workspaces)
	const panels = useStore(shell.panels)
	const list = useStore(commands.commands)
	const nodes = useStore(network.nodes)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	const [query, setQuery] = useState("")
	const [index, setIndex] = useState(0)
	const listRef = useRef<HTMLDivElement>(null)
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
				e.preventDefault()
				open.set(!open.get())
			}
		}
		const onOpen = () => open.set(true)
		window.addEventListener("keydown", onKey, true)
		window.addEventListener("alligator:palette", onOpen)
		return () => {
			window.removeEventListener("keydown", onKey, true)
			window.removeEventListener("alligator:palette", onOpen)
		}
	}, [])
	useEffect(() => {
		if (shown) {
			setQuery("")
			setIndex(0)
		}
	}, [shown])
	const entries = useMemo<Entry[]>(() => [
		...workspaces.map((w) => ({ key: "w:" + w.key, label: t("palette.goTo", { name: t(w.title) }), group: t("palette.workspace"), run: () => shell.selectWorkspace(w.key) })),
		...panels.map((p) => ({
			key: "p:" + p.key, label: t("palette.panel", { name: t(p.title) }), group: t("palette.panels"),
			run: () => {
				shell.selectPanel(p.key)
				const dock = shell.dockOf(p.key)
				if (dock) shell.setDockCollapsed(dock, false)
			},
		})),
		...nodes.map((n) => ({
			key: "n:" + n.id, label: t("palette.node", { name: idLabel(n.peer, hidden, names), kind: t("nodes.kind." + n.kind) }), group: t("palette.nodes"), peer: n.peer,
			run: () => {
				selection.node.set(n.id)
				shell.selectWorkspace("network")
			},
		})),
		...list.filter((c) => c.title && !(c.args ?? []).some((a) => a.required)).map((c) => ({
			key: "c:" + c.id, label: t(c.title!), group: t("palette.commands"), run: () => void commands.execute(c.id).catch(() => {}),
		})),
	], [workspaces, panels, nodes, list, names, shell, selection, commands, t])
	const found = findEntries(entries, query)
	const pick = (e: Entry | undefined) => {
		if (!e) return
		open.set(false)
		e.run()
	}
	useEffect(() => {
		listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" })
	}, [index])
	return (
		<Dialog open={shown} onOpenChange={(_, d) => open.set(d.open)}>
			<DialogSurface className={styles.surface} aria-label={t("palette.title")}>
				<Input autoFocus style={{ width: "100%" }} contentBefore={<SearchRegular />} placeholder={t("palette.placeholder")} value={query}
					aria-label={t("palette.title")} aria-controls="palette-list"
					onChange={(_, d) => { setQuery(d.value); setIndex(0) }}
					onKeyDown={(e) => {
						if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(found.length - 1, i + 1)) }
						else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)) }
						else if (e.key === "Enter") { e.preventDefault(); pick(found[index]) }
					}} />
				<div id="palette-list" ref={listRef} className={styles.list} role="listbox" aria-label={t("palette.title")}>
					{found.length === 0 ? <Caption1 className={styles.hint}>{t("palette.none")}</Caption1> : null}
					{found.map((e, i) => (
						<div key={e.key} data-index={i} role="option" aria-selected={i === index} className={mergeClasses(styles.entry, i === index && styles.active)}
							onMouseMove={() => setIndex(i)} onClick={() => pick(e)}>
							{e.peer ? <PeerSymbol id={e.peer} /> : null}
							<Text>{e.label}</Text>
							<Caption1 className={styles.group}>{e.group}</Caption1>
						</div>
					))}
				</div>
			</DialogSurface>
		</Dialog>
	)
}

/** Commands of the shell itself, offered in the palette. */
function shellCommands(commands: ICommandService, shell: IShellService, appearance: IAppearanceService | undefined, i18n: II18nService | undefined): IDisposable[] {
	return [
		commands.addCommand({ id: "ui.palette", description: "open the command palette", execute: () => open.set(true) }),
		commands.addCommand({ id: "ui.resetLayout", title: "shell.resetLayout", description: "reset the layout of the current workspace", execute: () => shell.resetLayout() }),
		...(appearance ? [commands.addCommand({
			id: "ui.toggleIds", title: "palette.toggleIds", description: "hide or show IDs", execute: () => appearance.hideIds.set(!appearance.hideIds.get()),
		}),
		commands.addCommand({
			id: "ui.toggleDark", title: "palette.toggleDark", description: "switch between light and dark", execute: () => appearance.dark.set(!appearance.dark.get()),
		})] : []),
		...(i18n ? [commands.addCommand({
			id: "ui.toggleLanguage", title: "palette.toggleLanguage", description: "switch between German and English", execute: () => i18n.lang.set(i18n.lang.get() !== "en" ? "en" : i18n.system !== "en" ? i18n.system : "de"),
		})] : []),
	]
}

/** Extension "Palette": Ctrl+K and the commands of the shell. */
export const paletteExtension = defineService({
	friendlyName: "palette",
	consumes: [ShellServiceIdentity, CommandServiceIdentity],
	optional: [AppearanceServiceIdentity, I18nServiceIdentity],
	factory: (shell: IShellService, commands: ICommandService, appearance, i18n): IDisposable => {
		const list = [shell.addFullscreen({ key: "palette", component: Palette }), ...shellCommands(commands, shell, appearance, i18n)]
		return { dispose: () => list.forEach((d) => d.dispose()) }
	},
})
