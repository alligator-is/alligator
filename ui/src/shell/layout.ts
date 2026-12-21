// Shell pattern of the app (PLANUNG 9.3b).
import { DOCK_IDS, type DockId, type DockState, type LayoutState, type PanelDefinition } from "../core/identities.ts"

/**
 * Pure layout functions (no React, no side effects): which panel is in which dock, in which order,
 * which one is active, collapsed docks and sizes. The layout keeps keys of panels that aren't registered
 * right now, so a panel an extension adds again returns to the dock the user moved it to.
 */

export const emptyLayout = (): LayoutState => ({
	docks: {
		left: { panels: [], collapsed: false },
		right: { panels: [], collapsed: false },
		top: { panels: [], collapsed: false },
		bottom: { panels: [], collapsed: false },
	},
})

const withDock = (layout: LayoutState, dock: DockId, update: (state: DockState) => DockState): LayoutState =>
	({ docks: { ...layout.docks, [dock]: update(layout.docks[dock]) } })

export const dockOf = (layout: LayoutState, key: string): DockId | undefined =>
	DOCK_IDS.find((dock) => layout.docks[dock].panels.includes(key))

/** Registered panels of `dock`, in tab order. */
export const visiblePanels = (layout: LayoutState, dock: DockId, panels: PanelDefinition[]): PanelDefinition[] => {
	const byKey = new Map(panels.map((panel) => [panel.key, panel]))
	return layout.docks[dock].panels.flatMap((key) => byKey.get(key) ?? [])
}

/** The active panel of `dock`: the stored one when registered, else the first registered one. */
export const activePanel = (layout: LayoutState, dock: DockId, panels: PanelDefinition[]): string | undefined => {
	const visible = visiblePanels(layout, dock, panels)
	const active = layout.docks[dock].active
	return visible.some((panel) => panel.key === active) ? active : visible[0]?.key
}

/** Parses persisted layout defensively: anything malformed falls back to the empty layout's parts. */
export const sanitizeLayout = (value: unknown): LayoutState => {
	const layout = emptyLayout()
	const docks = (value as { docks?: Record<string, Partial<DockState>> } | undefined)?.docks
	if (!docks || typeof docks !== "object") return layout
	const seen = new Set<string>()
	for (const dock of DOCK_IDS) {
		const stored = docks[dock]
		if (!stored || typeof stored !== "object") continue
		const panels: string[] = []
		for (const key of Array.isArray(stored.panels) ? stored.panels : []) {
			if (typeof key !== "string" || seen.has(key)) continue
			seen.add(key)
			panels.push(key)
		}
		layout.docks[dock] = {
			panels,
			active: typeof stored.active === "string" ? stored.active : undefined,
			collapsed: stored.collapsed === true,
			size: typeof stored.size === "number" && stored.size > 0 ? stored.size : undefined,
		}
	}
	return layout
}

/** Places every registered panel that isn't in any dock yet into its default dock, by `order`. */
export const reconcileLayout = (layout: LayoutState, panels: PanelDefinition[]): LayoutState => {
	const orderOf = new Map(panels.map((panel) => [panel.key, panel.order ?? 0]))
	let next = layout
	for (const panel of panels) {
		if (dockOf(next, panel.key)) continue
		next = withDock(next, panel.defaultDock, (state) => {
			const order = panel.order ?? 0
			const index = state.panels.findIndex((key) => orderOf.has(key) && orderOf.get(key)! > order)
			const keys = [...state.panels]
			keys.splice(index < 0 ? keys.length : index, 0, panel.key)
			return { ...state, panels: keys }
		})
	}
	return next
}

/** Moves a panel to `dock` at `index` (among all keys of that dock; default: the end) and activates it there. */
export const movePanel = (layout: LayoutState, key: string, dock: DockId, index?: number): LayoutState => {
	const from = dockOf(layout, key)
	let next = layout
	let target = index
	if (from) {
		const fromIndex = layout.docks[from].panels.indexOf(key)
		// moving right within the same dock: the removal shifts the target
		if (from === dock && target !== undefined && fromIndex < target) target--
		next = withDock(next, from, (state) => ({
			...state,
			panels: state.panels.filter((item) => item !== key),
			active: state.active === key ? undefined : state.active,
		}))
	}
	return withDock(next, dock, (state) => {
		const keys = [...state.panels]
		keys.splice(target === undefined ? keys.length : Math.max(0, Math.min(target, keys.length)), 0, key)
		return { ...state, panels: keys, active: key, collapsed: false }
	})
}

export const selectPanel = (layout: LayoutState, key: string): LayoutState => {
	const dock = dockOf(layout, key)
	if (!dock) return layout
	return withDock(layout, dock, (state) => ({ ...state, active: key, collapsed: false }))
}

/** Tab click: the active tab of an expanded dock collapses it, any other tab is selected (and expands). */
export const activatePanel = (layout: LayoutState, key: string, panels: PanelDefinition[]): LayoutState => {
	const dock = dockOf(layout, key)
	if (!dock) return layout
	const state = layout.docks[dock]
	if (!state.collapsed && activePanel(layout, dock, panels) === key) return withDock(layout, dock, (s) => ({ ...s, collapsed: true }))
	return selectPanel(layout, key)
}

export const setDockCollapsed = (layout: LayoutState, dock: DockId, collapsed: boolean): LayoutState =>
	layout.docks[dock].collapsed === collapsed ? layout : withDock(layout, dock, (state) => ({ ...state, collapsed }))

export const setDockSize = (layout: LayoutState, dock: DockId, size: number): LayoutState =>
	layout.docks[dock].size === size ? layout : withDock(layout, dock, (state) => ({ ...state, size }))
