import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent } from "react"
import {
	Button, makeStyles, Menu, MenuDivider, MenuItem, MenuList, MenuPopover, MenuTrigger, mergeClasses,
	Subtitle2, tokens, ToggleButton, Tooltip,
} from "@fluentui/react-components"
import {
	ArrowDownRegular, ArrowLeftRegular, ArrowRightRegular, ArrowUpRegular, EyeRegular,
	PanelBottomContractRegular, PanelLeftContractRegular, PanelRightContractRegular, PanelTopContractRegular,
} from "@fluentui/react-icons"
import { DOCK_IDS, I18nServiceIdentity, type DockId, type IShellService, type PanelDefinition, type ToolbarItemDefinition, type WorkspaceDefinition } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { activePanel, visiblePanels } from "./layout.ts"
import { useOptionalService, useStore } from "./use-store.ts"
import { useDockResize } from "./use-resize.ts"

const PANEL_MIME = "application/x-alligator-panel"
const DEFAULT_SIZE: Record<DockId, number> = { left: 320, right: 360, top: 220, bottom: 280 }
const SIZE_VAR: Record<DockId, string> = { left: "--is2-left-size", right: "--is2-right-size", top: "--is2-top-size", bottom: "--is2-bottom-size" }
const DOCK_ICON: Record<DockId, typeof ArrowLeftRegular> = { left: ArrowLeftRegular, right: ArrowRightRegular, top: ArrowUpRegular, bottom: ArrowDownRegular }
const COLLAPSE_ICON: Record<DockId, typeof ArrowLeftRegular> = { left: PanelLeftContractRegular, right: PanelRightContractRegular, top: PanelTopContractRegular, bottom: PanelBottomContractRegular }
/** Text of `key` in the current language (re-renders when it changes); the key without the I18n service. */
export function useText(): (key: string, params?: Record<string, string | number>) => string {
	const i18n = useOptionalService(I18nServiceIdentity)
	const lang = useStore(i18n?.lang ?? NO_LANG)
	void lang
	return (key, params) => i18n ? i18n.t(key, params) : key
}
const NO_LANG = createStore("en")

/** Resizing grows the panel area away from the dock's outer edge. */
const GROW_DIRECTION = { left: "end", right: "start", top: "down", bottom: "up" } as const
const TOOLTIP_POSITION = { left: "after", right: "before", top: "below", bottom: "above" } as const

const ALWAYS = createStore(true)

const useStyles = makeStyles({
	frame: {
		display: "flex", flexDirection: "column", width: "100%", height: "100%", overflow: "hidden", position: "relative",
		backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1,
	},
	// the workspace bar (like Blender's): one tab per workspace
	workspaces: {
		display: "flex", alignItems: "center", gap: "2px", padding: "3px 6px", flexShrink: 0,
		backgroundColor: tokens.colorNeutralBackground3, borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
	},
	workspaceTab: { minWidth: 0, fontWeight: tokens.fontWeightRegular },
	workspaceActive: { fontWeight: tokens.fontWeightSemibold },
	root: {
		flexGrow: 1,
		minHeight: 0,
		display: "grid",
		gridTemplateColumns: "auto minmax(0px, 1fr) auto",
		gridTemplateRows: "auto minmax(0px, 1fr) auto",
		gridTemplateAreas: `"left top right" "left center right" "left bottom right"`,
		width: "100%",
		overflow: "hidden",
		position: "relative",
	},
	fullscreen: { position: "absolute", inset: 0, zIndex: 1000, pointerEvents: "none", "> *": { pointerEvents: "auto" } },
	resizing: { userSelect: "none" },
	// isolation: z-indexes inside the central area stay below docks and fullscreen layers
	center: { gridArea: "center", position: "relative", overflow: "hidden", minWidth: 0, minHeight: 0, isolation: "isolate" },
	// pages in the middle are as high as they need; overlays lie over the whole area and scroll by themselves
	centerScroll: { height: "100%", overflowX: "hidden", overflowY: "auto" },
	centerHeadless: { gridArea: "1 / 1 / -1 / -1" },
	// the way back from the hidden UI: quiet until hovered or focused
	restore: {
		position: "absolute", top: "8px", left: "50%", transform: "translateX(-50%)", zIndex: 900, opacity: 0.35,
		boxShadow: tokens.shadow4, transitionProperty: "opacity", transitionDuration: tokens.durationFaster,
		":hover": { opacity: 1 }, ":focus-visible": { opacity: 1 },
	},
	overlays: { position: "absolute", inset: 0, pointerEvents: "none", overflow: "hidden" },
	// the status bar at the bottom edge: short facts, each a small item of an extension
	statusBar: {
		display: "flex", alignItems: "center", gap: "12px", padding: "0 8px", height: "26px", flexShrink: 0, overflow: "hidden",
		backgroundColor: tokens.colorNeutralBackground3, borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
		fontSize: tokens.fontSizeBase200, color: tokens.colorNeutralForeground2,
	},
	statusSpacer: { flexGrow: 1 },

	dock: { display: "flex", minWidth: 0, minHeight: 0, overflow: "hidden", position: "relative", backgroundColor: tokens.colorNeutralBackground2 },
	dockLeft: { gridArea: "left", flexDirection: "row", borderRight: `1px solid ${tokens.colorNeutralStroke2}` },
	dockRight: { gridArea: "right", flexDirection: "row-reverse", borderLeft: `1px solid ${tokens.colorNeutralStroke2}` },
	dockTop: { gridArea: "top", flexDirection: "column", borderBottom: `1px solid ${tokens.colorNeutralStroke2}` },
	dockBottom: { gridArea: "bottom", flexDirection: "column", borderTop: `1px solid ${tokens.colorNeutralStroke2}` },

	strip: {
		display: "flex", gap: "2px", padding: "4px", flexShrink: 0, position: "relative",
		backgroundColor: tokens.colorNeutralBackground3,
	},
	stripVertical: { flexDirection: "column", width: "40px", boxSizing: "border-box", alignItems: "center" },
	stripHorizontal: { flexDirection: "row", height: "40px", boxSizing: "border-box", alignItems: "center" },
	stripDropTarget: { outline: `2px dashed ${tokens.colorBrandStroke1}`, outlineOffset: "-3px" },
	stripEnd: { display: "flex", gap: "2px", marginTop: "auto" },
	stripEndHorizontal: { marginTop: 0, marginLeft: "auto" },
	stripEndVertical: { flexDirection: "column", alignItems: "center" },
	tab: { minWidth: "32px", maxWidth: "32px", height: "32px", padding: 0 },
	tabDragging: { opacity: 0.4 },
	dropMarker: { backgroundColor: tokens.colorBrandBackground, flexShrink: 0, borderRadius: "1px" },
	dropMarkerVertical: { height: "3px", width: "28px" },
	dropMarkerHorizontal: { width: "3px", height: "28px" },

	area: { display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0, position: "relative", overflow: "hidden", backgroundColor: tokens.colorNeutralBackground1 },
	areaLeft: { width: `var(${SIZE_VAR.left})`, maxWidth: "60vw" },
	areaRight: { width: `var(${SIZE_VAR.right})`, maxWidth: "60vw" },
	areaTop: { height: `var(${SIZE_VAR.top})`, maxHeight: "70vh" },
	areaBottom: { height: `var(${SIZE_VAR.bottom})`, maxHeight: "70vh" },
	header: {
		display: "flex", alignItems: "center", gap: "4px", minHeight: "36px", padding: "0 4px 0 10px", flexShrink: 0,
		borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, overflow: "hidden",
	},
	title: { flexGrow: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
	toolbar: { display: "flex", alignItems: "center", gap: "4px", flexShrink: 0 },
	body: { flexGrow: 1, minHeight: 0, overflow: "auto", position: "relative" },
	hidden: { display: "none" },

	// A light track in the tab strips' tone with a rounded grip in the middle: always visible, but quiet;
	// hover/drag highlight both in the brand colour. The transparent ::before widens the grab area.
	handle: {
		position: "absolute", zIndex: 10, outline: "none",
		backgroundColor: tokens.colorNeutralBackground3,
		transitionProperty: "background-color", transitionDuration: tokens.durationFaster,
		"::before": { content: '""', position: "absolute", inset: "-3px" },
		"::after": {
			content: '""', position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)",
			borderRadius: tokens.borderRadiusCircular, backgroundColor: tokens.colorNeutralStroke1,
			transitionProperty: "background-color", transitionDuration: tokens.durationFaster,
		},
		":hover": { backgroundColor: tokens.colorBrandBackground2, "::after": { backgroundColor: tokens.colorBrandBackground } },
		":focus-visible": { backgroundColor: tokens.colorBrandBackground2, "::after": { backgroundColor: tokens.colorBrandBackground } },
	},
	handleLeft: { top: 0, bottom: 0, right: 0, width: "6px", cursor: "ew-resize", borderLeft: `1px solid ${tokens.colorNeutralStroke2}`, "::after": { width: "3px", height: "36px" } },
	handleRight: { top: 0, bottom: 0, left: 0, width: "6px", cursor: "ew-resize", borderRight: `1px solid ${tokens.colorNeutralStroke2}`, "::after": { width: "3px", height: "36px" } },
	// top/bottom: the handle spans the whole dock at its edge to the central area (the bottom one above the tab strip)
	handleTop: { left: 0, right: 0, bottom: 0, height: "6px", cursor: "ns-resize", borderTop: `1px solid ${tokens.colorNeutralStroke2}`, "::after": { width: "36px", height: "3px" } },
	handleBottom: { left: 0, right: 0, top: 0, height: "6px", cursor: "ns-resize", borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, "::after": { width: "36px", height: "3px" } },
	handleActive: {
		backgroundColor: tokens.colorBrandBackground2, "::after": { backgroundColor: tokens.colorBrandBackgroundPressed },
		":hover": { backgroundColor: tokens.colorBrandBackground2, "::after": { backgroundColor: tokens.colorBrandBackgroundPressed } },
	},
	// room for the handle, so it doesn't lie over the panel's scrollbar or the tab icons
	areaHandleLeft: { paddingRight: "6px", boxSizing: "border-box" },
	areaHandleRight: { paddingLeft: "6px", boxSizing: "border-box" },
	dockHandleTop: { paddingBottom: "6px" },
	dockHandleBottom: { paddingTop: "6px" },
})

type Styles = ReturnType<typeof useStyles>

function PanelTab({ panel, dock, active, shell, styles, dragging }: {
	panel: PanelDefinition, dock: DockId, active: boolean, shell: IShellService, styles: Styles, dragging: boolean
}) {
	const Icon = panel.icon
	const t = useText()
	const onDragStart = (event: DragEvent) => {
		event.dataTransfer.setData(PANEL_MIME, panel.key)
		event.dataTransfer.effectAllowed = "move"
		// set after the browser took its drag image
		setTimeout(() => shell.dragging.set(panel.key))
	}
	return (
		<Menu openOnContext>
			<MenuTrigger disableButtonEnhancement>
				<Tooltip content={t(panel.title)} relationship="label" positioning={TOOLTIP_POSITION[dock]} withArrow>
					<ToggleButton
						role="tab" aria-selected={active} data-panel-tab={panel.key}
						className={mergeClasses(styles.tab, dragging && styles.tabDragging)}
						appearance={active ? "primary" : "subtle"} checked={active} icon={<Icon />}
						draggable onDragStart={onDragStart} onDragEnd={() => shell.dragging.set(undefined)}
						onClick={() => shell.activatePanel(panel.key)}
					/>
				</Tooltip>
			</MenuTrigger>
			<MenuPopover>
				<MenuList>
					{DOCK_IDS.filter((target) => target !== dock).map((target) => {
						const TargetIcon = DOCK_ICON[target]
						return <MenuItem key={target} icon={<TargetIcon />} onClick={() => shell.movePanel(panel.key, target)}>{t("shell.moveTo." + target)}</MenuItem>
					})}
					<MenuDivider />
					<MenuItem onClick={() => shell.setDockCollapsed(dock, true)}>{t("shell.collapseDock")}</MenuItem>
					<MenuItem onClick={() => shell.resetLayout()}>{t("shell.resetLayout")}</MenuItem>
				</MenuList>
			</MenuPopover>
		</Menu>
	)
}

function ToolbarItems({ items }: { items: ToolbarItemDefinition[] }) {
	return <>{items.map(({ key, component: Component }) => <Component key={key} />)}</>
}

function DockArea({ dock, shell, styles, onResizing }: { dock: DockId, shell: IShellService, styles: Styles, onResizing: (active: boolean) => void }) {
	const layout = useStore(shell.layout)
	const panels = useStore(shell.panels)
	const toolbarItems = useStore(shell.toolbarItems)
	const draggingKey = useStore(shell.dragging)
	const t = useText()
	const visible = useMemo(() => visiblePanels(layout, dock, panels), [layout, dock, panels])
	const active = activePanel(layout, dock, panels)
	const { collapsed, size } = layout.docks[dock]
	/** left/right: vertical tab strip; top/bottom: horizontal */
	const vertical = dock === "left" || dock === "right"
	const [dropIndex, setDropIndex] = useState<number | undefined>()
	const [resizing, setResizing] = useState(false)
	const stripRef = useRef<HTMLDivElement>(null)

	const persistTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	useEffect(() => () => clearTimeout(persistTimer.current), [])
	const onChange = useCallback((_: unknown, data: { value: number }) => {
		clearTimeout(persistTimer.current)
		persistTimer.current = setTimeout(() => shell.setDockSize(dock, data.value), 250)
	}, [shell, dock])
	const { wrapperRef, elementRef, handleRef } = useDockResize({
		variableName: SIZE_VAR[dock],
		growDirection: GROW_DIRECTION[dock],
		minValue: vertical ? 200 : 120,
		onChange,
		onDragStart: () => { setResizing(true); onResizing(true) },
		onDragEnd: () => { setResizing(false); onResizing(false) },
	})

	// --- drag & drop of panel tabs --------------------------------------------------------------------
	const indexAt = (event: DragEvent) => {
		const tabs = [...(stripRef.current?.querySelectorAll<HTMLElement>("[data-panel-tab]") ?? [])]
		const position = vertical ? event.clientY : event.clientX
		const index = tabs.findIndex((tab) => {
			const rect = tab.getBoundingClientRect()
			return position < (vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2)
		})
		return index < 0 ? tabs.length : index
	}
	const onDragOver = (event: DragEvent) => {
		if (!event.dataTransfer.types.includes(PANEL_MIME)) return
		event.preventDefault()
		event.dataTransfer.dropEffect = "move"
		setDropIndex(indexAt(event))
	}
	const onDrop = (event: DragEvent) => {
		const key = event.dataTransfer.getData(PANEL_MIME)
		const index = dropIndex ?? visible.length
		setDropIndex(undefined)
		shell.dragging.set(undefined)
		if (!key) return
		event.preventDefault()
		// visible index -> index among all keys of this dock (which may include unregistered ones)
		const keys = layout.docks[dock].panels
		const before = visible[index]?.key
		shell.movePanel(key, dock, before ? keys.indexOf(before) : keys.length)
	}
	const dropHandlers = { onDragOver, onDrop, onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropIndex(undefined) } }

	// an empty dock only exists while a tab is dragged (as drop target)
	if (visible.length === 0 && !draggingKey) return null

	const activeDefinition = visible.find((panel) => panel.key === active)
	const itemsFor = (placement: "top" | "bottom") => toolbarItems.filter((item) =>
		item.dock === dock && item.placement === placement && (!item.panelKey || item.panelKey === active))
	const PanelToolbar = activeDefinition?.toolbar
	const CollapseIcon = COLLAPSE_ICON[dock]
	const marker = <div className={mergeClasses(styles.dropMarker, vertical ? styles.dropMarkerVertical : styles.dropMarkerHorizontal)} />
	const dockClass = { left: styles.dockLeft, right: styles.dockRight, top: styles.dockTop, bottom: styles.dockBottom }[dock]
	const areaClass = {
		left: mergeClasses(styles.areaLeft, styles.areaHandleLeft), right: mergeClasses(styles.areaRight, styles.areaHandleRight),
		top: styles.areaTop, bottom: styles.areaBottom,
	}[dock]
	const handleClass = { left: styles.handleLeft, right: styles.handleRight, top: styles.handleTop, bottom: styles.handleBottom }[dock]
	// left/right: the handle is part of the panel area; top/bottom: it spans the dock (below/above the tab strip)
	const dockHandleClass = { left: undefined, right: undefined, top: styles.dockHandleTop, bottom: styles.dockHandleBottom }[dock]
	const style = { [SIZE_VAR[dock]]: `${size ?? DEFAULT_SIZE[dock]}px` } as CSSProperties
	const expanded = !collapsed && !!activeDefinition
	const handle = <div ref={handleRef} data-resize-handle={dock} role="separator" tabIndex={0} aria-label={t("shell.resize")} aria-orientation={vertical ? "vertical" : "horizontal"}
		className={mergeClasses(styles.handle, handleClass, resizing && styles.handleActive)} />

	return (
		<div ref={wrapperRef} className={mergeClasses(styles.dock, dockClass, expanded && dockHandleClass)} style={style} data-dock={dock}>
			{!vertical && expanded ? handle : null}
			<div ref={stripRef} role="tablist" aria-orientation={vertical ? "vertical" : "horizontal"} aria-label={t("shell.dock." + dock)}
				className={mergeClasses(styles.strip, vertical ? styles.stripVertical : styles.stripHorizontal, dropIndex !== undefined && styles.stripDropTarget)}
				{...dropHandlers}>
				{visible.map((panel, index) => <span key={panel.key} style={{ display: "contents" }}>
					{dropIndex === index ? marker : null}
					<PanelTab panel={panel} dock={dock} active={panel.key === active && !collapsed} shell={shell} styles={styles} dragging={draggingKey === panel.key} />
				</span>)}
				{dropIndex === visible.length ? marker : null}
				<div className={mergeClasses(styles.stripEnd, vertical ? styles.stripEndVertical : styles.stripEndHorizontal)}>
					<ToolbarItems items={itemsFor("bottom")} />
				</div>
			</div>
			{expanded ? (
				<div ref={elementRef} className={mergeClasses(styles.area, areaClass)} {...dropHandlers}>
					<div className={styles.header}>
						<Subtitle2 className={styles.title} title={t(activeDefinition.title)}>{t(activeDefinition.title)}</Subtitle2>
						<div className={styles.toolbar}>
							{PanelToolbar ? <PanelToolbar /> : null}
							<ToolbarItems items={itemsFor("top")} />
							<Tooltip content={t("shell.collapse")} relationship="label">
								<Button appearance="subtle" size="small" icon={<CollapseIcon />} onClick={() => shell.setDockCollapsed(dock, true)} />
							</Tooltip>
						</div>
					</div>
					{visible.map((panel) => {
						const isActive = panel.key === active
						if (!isActive && !panel.keepMounted) return null
						const Content = panel.content
						return <div key={panel.key} role="tabpanel" className={mergeClasses(styles.body, !isActive && styles.hidden)}><Content /></div>
					})}
					{vertical ? handle : null}
				</div>
			) : null}
		</div>
	)
}

function WorkspaceTab({ shell, workspace, active, styles }: { shell: IShellService, workspace: WorkspaceDefinition, active: boolean, styles: Styles }) {
	const available = useStore(workspace.available ?? ALWAYS)
	const t = useText()
	const Icon = workspace.icon
	const title = t(workspace.title)
	return (
		<Tooltip content={available ? t(workspace.description ?? workspace.title) : t("shell.unavailable", { title })} relationship="description">
			<ToggleButton size="small" appearance={active ? "primary" : "subtle"} checked={active} disabled={!available}
				className={mergeClasses(styles.workspaceTab, active && styles.workspaceActive)} icon={Icon ? <Icon /> : undefined}
				onClick={() => shell.selectWorkspace(workspace.key)}>
				{title}
			</ToggleButton>
		</Tooltip>
	)
}

/** How many workspaces can be selected right now (their `available` stores change, e.g. with the loaded scene). */
function useSelectableCount(workspaces: WorkspaceDefinition[]) {
	const subscribe = useCallback((listener: () => void) => {
		const offs = workspaces.map((workspace) => workspace.available?.subscribe(listener))
		return () => offs.forEach((off) => off?.())
	}, [workspaces])
	const count = () => workspaces.filter((workspace) => workspace.available?.get() !== false).length
	return useSyncExternalStore(subscribe, count, count)
}

/** Renders the shell: the workspace bar (with more than one selectable workspace), central content + overlays, and (unless
 *  headless or a tool workspace is active) the four docks with their tab strips and toolbars. Everything shown
 *  comes from the ShellService registrations. Shell pattern of the app (PLANUNG 9.3b). */
export default function Shell({ shell, className, style }: { shell: IShellService, className?: string, style?: CSSProperties }) {
	const styles = useStyles()
	const headless = useStore(shell.headless)
	const central = useStore(shell.centralContent)
	const overlays = useStore(shell.overlays)
	const fullscreen = useStore(shell.fullscreen)
	const statusItems = useStore(shell.statusItems)
	const workspaces = useStore(shell.workspaces)
	const activeWorkspace = useStore(shell.activeWorkspace)
	// the bar only when there is something to switch to
	const showWorkspaceBar = useSelectableCount(workspaces) > 1 || activeWorkspace !== workspaces[0]?.key
	const [resizing, setResizing] = useState(false)
	const t = useText()
	// a tool workspace takes the area: no docks, like headless, but the workspace bar stays
	const noDocks = headless || workspaces.find(({ key }) => key === activeWorkspace)?.kind === "tool"
	return (
		<div className={mergeClasses(styles.frame, resizing && styles.resizing, className)} style={style}>
			{!headless && showWorkspaceBar ? (
				<div className={styles.workspaces} role="tablist" aria-label={t("shell.workspaces")}>
					{workspaces.map((workspace) => <WorkspaceTab key={workspace.key} shell={shell} workspace={workspace} active={workspace.key === activeWorkspace} styles={styles} />)}
					<span className={styles.statusSpacer} />
					{statusItems.filter((i) => i.side === "bar").map(({ key, component: Component }) => <Component key={key} />)}
				</div>
			) : null}
			<div className={styles.root}>
				{noDocks ? null : <>
					<DockArea dock="left" shell={shell} styles={styles} onResizing={setResizing} />
					<DockArea dock="right" shell={shell} styles={styles} onResizing={setResizing} />
					<DockArea dock="top" shell={shell} styles={styles} onResizing={setResizing} />
					<DockArea dock="bottom" shell={shell} styles={styles} onResizing={setResizing} />
				</>}
				<div className={mergeClasses(styles.center, noDocks && styles.centerHeadless)}>
					{/* key: another workspace starts at the top */}
					<div key={activeWorkspace} className={styles.centerScroll} data-center-scroll="">
						{central.filter((c) => !c.workspaces || c.workspaces.includes(activeWorkspace)).map(({ key, component: Component }) => <Component key={key} />)}
					</div>
					<div className={styles.overlays}>
						{overlays.map(({ key, component: Component }) => <Component key={key} />)}
					</div>
				</div>
			</div>
			{!headless && statusItems.some((i) => i.side !== "bar") ? (
				<div className={styles.statusBar} role="status" aria-label={t("shell.statusBar")}>
					{statusItems.filter((i) => i.side === "start").map(({ key, component: Component }) => <Component key={key} />)}
					<span className={styles.statusSpacer} />
					{statusItems.filter((i) => i.side === "end").map(({ key, component: Component }) => <Component key={key} />)}
				</div>
			) : null}
			{headless ? (
				<Tooltip content={t("shell.showUi")} relationship="label" positioning="after">
					<Button className={styles.restore} size="small" icon={<EyeRegular />} onClick={() => shell.headless.set(false)} />
				</Tooltip>
			) : null}
			{fullscreen.map(({ key, component: Component }) => <div key={key} className={styles.fullscreen}><Component /></div>)}
		</div>
	)
}
