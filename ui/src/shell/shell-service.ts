// Shell pattern of the app (PLANUNG 9.3b).
import { ServerMultipleRegular } from "@fluentui/react-icons"
import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import {
	SettingsServiceIdentity, ShellServiceIdentity,
	type ContentDefinition, type IShellService, type ISettingsService, type LayoutState, type PanelDefinition, type StatusItemDefinition, type ToolbarItemDefinition,
	type WorkspaceDefinition,
} from "../core/identities.ts"
import * as Layout from "./layout.ts"

/** The default layout workspace: what the app shows without other workspaces. */
export const DEFAULT_WORKSPACE = "network"
const WORKSPACE_KEY = "workspace"
// "layout2": the arrangement since the app has three areas (older ones are left alone)
const layoutKey = (workspace: string) => "layout2:" + workspace
const EXPERT_KEY = "expert"

const isTool = (workspace: WorkspaceDefinition | undefined) => workspace?.kind === "tool"

/** Keyed, order-sorted list of registrations. */
const createRegistry = <T extends { key: string, order?: number }>(kind: string) => {
	const items = createStore<T[]>([])
	return {
		items,
		add(item: T) {
			if (items.get().some((existing) => existing.key === item.key)) throw new Error(`${kind} "${item.key}" is already registered`)
			items.set((current) => [...current, item].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)))
			return { dispose: () => items.set((current) => current.filter((existing) => existing !== item)) }
		},
	}
}

/**
 * Registry of everything the shell shows (panels, toolbar items, central content, overlays, workspaces) plus
 * the dock layout of each layout workspace. It renders nothing itself - `Shell.tsx` does - so extensions can
 * register panels headless too. `panels` and `layout` are those of the current layout workspace (the active
 * one, or the one a tool workspace was entered from).
 */
export function createShellService(settings: ISettingsService | undefined, { headless = false }: { headless?: boolean } = {}): IShellService {
	const panelRegistry = createRegistry<PanelDefinition>("panel")
	const toolbarRegistry = createRegistry<ToolbarItemDefinition>("toolbar item")
	const centralRegistry = createRegistry<ContentDefinition>("central content")
	const overlayRegistry = createRegistry<ContentDefinition>("overlay")
	const fullscreenRegistry = createRegistry<ContentDefinition>("fullscreen content")
	const statusRegistry = createRegistry<StatusItemDefinition>("status item")
	const workspaceRegistry = createRegistry<WorkspaceDefinition>("workspace")
	const headlessStore = createStore(headless)
	const dragging = createStore<string | undefined>(undefined)
	const activeWorkspace = createStore(DEFAULT_WORKSPACE)
	const expert = createStore<boolean>(settings?.get<boolean>(EXPERT_KEY, false) ?? false)
	/** The layout workspace whose docks are shown (or hidden behind a tool). */
	let layoutWorkspace = DEFAULT_WORKSPACE
	/** What the active workspace's `activate` returned. */
	let activated: IDisposable | void = undefined
	/** The workspace the active one was entered from (where leaving it goes back to). */
	let enteredFrom = DEFAULT_WORKSPACE
	const savedWorkspace = settings?.get<string | undefined>(WORKSPACE_KEY, undefined)

	const layouts = new Map<string, LayoutState>()
	const layoutOf = (workspace: string) => {
		if (!layouts.has(workspace)) layouts.set(workspace, Layout.sanitizeLayout(settings?.get(layoutKey(workspace), undefined)))
		return layouts.get(workspace)!
	}
	const workspaceOf = (key: string) => workspaceRegistry.items.get().find((workspace) => workspace.key === key)
	const panelsFor = (key: string) => {
		const workspace = workspaceOf(key)
		return panelRegistry.items.get().filter((panel) => (!panel.expert || expert.get()) && (!panel.workspaces || panel.workspaces.includes(key))
			&& (!workspace?.panels || (typeof workspace.panels === "function" ? workspace.panels(panel) : workspace.panels.includes(panel.key))))
	}
	const panels = createStore<PanelDefinition[]>([])
	const layout = createStore<LayoutState>(layoutOf(DEFAULT_WORKSPACE))

	const store = (workspace: string, next: LayoutState) => {
		if (layouts.get(workspace) === next) return
		layouts.set(workspace, next)
		settings?.set(layoutKey(workspace), next)
		if (workspace === layoutWorkspace) layout.set(next)
	}
	/** Shows the panels of the current layout workspace and places new ones in their default docks. */
	const refresh = () => {
		const visible = panelsFor(layoutWorkspace)
		panels.set(visible)
		store(layoutWorkspace, Layout.reconcileLayout(layoutOf(layoutWorkspace), visible))
		layout.set(layoutOf(layoutWorkspace))
	}
	const update = (change: (current: LayoutState) => LayoutState) => store(layoutWorkspace, change(layoutOf(layoutWorkspace)))

	const available = (workspace: WorkspaceDefinition | undefined) => !!workspace && workspace.available?.get() !== false
	const deactivate = () => {
		const current = activated
		activated = undefined
		current?.dispose()
	}
	const select = (key: string) => {
		const workspace = workspaceOf(key)
		if (!workspace || key === activeWorkspace.get() || !available(workspace)) return
		deactivate()
		enteredFrom = activeWorkspace.get()
		activeWorkspace.set(key)
		if (!isTool(workspace)) {
			layoutWorkspace = key
			// remembered for the next start, unless it needs activating
			if (!workspace.activate) settings?.set(WORKSPACE_KEY, key)
			refresh()
		}
		activated = workspace.activate?.()
	}
	/** Back to the workspace the active one was entered from, else the default. */
	const leave = () => {
		const current = activeWorkspace.get()
		const back = enteredFrom !== current && available(workspaceOf(enteredFrom)) ? enteredFrom : DEFAULT_WORKSPACE
		if (back !== current) select(back)
	}

	const service: IShellService = {
		panels, layout, dragging,
		toolbarItems: toolbarRegistry.items,
		centralContent: centralRegistry.items,
		overlays: overlayRegistry.items,
		fullscreen: fullscreenRegistry.items,
		statusItems: statusRegistry.items,
		headless: headlessStore,
		workspaces: workspaceRegistry.items,
		activeWorkspace,
		expert,
		addPanel(panel) {
			const registration = panelRegistry.add(panel)
			refresh()
			return {
				key: panel.key,
				select: () => service.selectPanel(panel.key),
				moveTo: (dock, index) => service.movePanel(panel.key, dock, index),
				dispose: () => {
					registration.dispose()
					panels.set(panelsFor(layoutWorkspace))
				},
			}
		},
		addToolbarItem: toolbarRegistry.add,
		addCentralContent: centralRegistry.add,
		addOverlay: overlayRegistry.add,
		addFullscreen: fullscreenRegistry.add,
		addStatusItem: statusRegistry.add,
		addWorkspace(workspace) {
			const registration = workspaceRegistry.add(workspace)
			// an active workspace that becomes unavailable is left
			const offAvailable = workspace.available?.subscribe(() => {
				if (activeWorkspace.get() === workspace.key && !available(workspace)) leave()
			})
			// back to the layout workspace used last time, once it is registered
			if (workspace.key === savedWorkspace && !isTool(workspace)) select(workspace.key)
			else if (workspace.key === layoutWorkspace) refresh()
			return {
				dispose() {
					offAvailable?.()
					if (activeWorkspace.get() === workspace.key) leave()
					if (layoutWorkspace === workspace.key) layoutWorkspace = DEFAULT_WORKSPACE
					registration.dispose()
				},
			}
		},
		selectWorkspace: select,
		dockOf: (key) => panels.get().some((panel) => panel.key === key) ? Layout.dockOf(layout.get(), key) : undefined,
		selectPanel: (key) => update((current) => Layout.selectPanel(current, key)),
		movePanel: (key, dock, index) => update((current) => Layout.movePanel(current, key, dock, index)),
		activatePanel: (key) => update((current) => Layout.activatePanel(current, key, panels.get())),
		setDockCollapsed: (dock, collapsed) => update((current) => Layout.setDockCollapsed(current, dock, collapsed)),
		setDockSize: (dock, size) => update((current) => Layout.setDockSize(current, dock, Math.round(size))),
		resetLayout() {
			settings?.remove(layoutKey(layoutWorkspace))
			layouts.delete(layoutWorkspace)
			store(layoutWorkspace, Layout.reconcileLayout(Layout.emptyLayout(), panels.get()))
		},
	}
	expert.subscribe(() => {
		settings?.set(EXPERT_KEY, expert.get())
		refresh()
	})
	service.addWorkspace({ key: DEFAULT_WORKSPACE, title: "workspace.network", icon: ServerMultipleRegular, order: 0, description: "workspace.network.desc" })
	return service
}

/** The shell service (layout registry); `headless`: only central content and overlays are rendered. */
export const shellServiceDefinition = (options?: { headless?: boolean }) => defineService({
	friendlyName: "Shell",
	produces: [ShellServiceIdentity],
	optional: [SettingsServiceIdentity],
	factory: (settings) => createShellService(settings, options),
})
