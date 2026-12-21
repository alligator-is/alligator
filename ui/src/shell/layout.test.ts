/** Layout functions and the shell service (headless). */
import { test } from "node:test"
import assert from "node:assert/strict"
import type { PanelDefinition } from "../core/identities.ts"
import { activatePanel, activePanel, dockOf, emptyLayout, movePanel, reconcileLayout, sanitizeLayout, visiblePanels } from "./layout.ts"
import { createShellService } from "./shell-service.ts"
import { createSettingsService } from "../services/settings-service.ts"

const Nothing = () => null
const panel = (key: string, defaultDock: PanelDefinition["defaultDock"], order = 0): PanelDefinition =>
	({ key, title: key, icon: Nothing, content: Nothing, defaultDock, order })
const panels = [panel("nodes", "left", 0), panel("methods", "right", 0), panel("log", "right", 10)]

test("new panels go into their default dock by order", () => {
	const layout = reconcileLayout(emptyLayout(), panels)
	assert.deepEqual(layout.docks.left.panels, ["nodes"])
	assert.deepEqual(layout.docks.right.panels, ["methods", "log"])
	assert.equal(activePanel(layout, "right", panels), "methods")
})

test("moving, activating, collapsing", () => {
	let layout = reconcileLayout(emptyLayout(), panels)
	layout = movePanel(layout, "log", "bottom")
	assert.equal(dockOf(layout, "log"), "bottom")
	assert.deepEqual(visiblePanels(layout, "right", panels).map((p) => p.key), ["methods"])
	layout = activatePanel(layout, "log", panels)
	assert.equal(layout.docks.bottom.collapsed, true)
	layout = activatePanel(layout, "log", panels)
	assert.equal(layout.docks.bottom.collapsed, false)
})

test("a broken saved layout falls back to the empty one", () => {
	assert.deepEqual(sanitizeLayout("x"), emptyLayout())
	assert.deepEqual(sanitizeLayout({ docks: { left: { panels: ["a", "a", 3], size: -1 } } }).docks.left, { panels: ["a"], active: undefined, collapsed: false, size: undefined })
})

test("the shell keeps the layout per workspace in the settings", () => {
	const settings = createSettingsService({ persist: false })
	const shell = createShellService(settings)
	const handle = shell.addPanel(panels[0]!)
	shell.movePanel("nodes", "right")
	assert.equal(shell.dockOf("nodes"), "right")
	const again = createShellService(settings)
	again.addPanel(panels[0]!)
	assert.equal(again.dockOf("nodes"), "right")
	handle.dispose()
	assert.equal(shell.panels.get().length, 0)
	again.resetLayout()
	assert.equal(again.dockOf("nodes"), "left")
})
