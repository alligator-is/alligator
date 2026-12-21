/**
 * Building blocks of the views of one node (PLANUNG 61, step 5.2): the selected node, data loaded from
 * it, a live list, buttons that ask before something is removed, and the common styles.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Button, Caption1, makeStyles, tokens, type ButtonProps } from "@fluentui/react-components"
import { NetworkServiceIdentity, SelectionServiceIdentity, type INetworkService, type NodeEntry } from "../core/identities.ts"
import { openLive, type LiveState, type Reducer } from "../services/live.ts"
import { useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"

export const useViewStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "8px", padding: "10px", height: "100%", boxSizing: "border-box", overflow: "auto", "& > *": { flexShrink: 0 } },
	row: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: 0 },
	hint: { color: tokens.colorNeutralForeground3 },
	mono: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, wordBreak: "break-all" },
	item: {
		display: "flex", alignItems: "center", gap: "6px", padding: "4px 6px", borderRadius: tokens.borderRadiusMedium,
		":hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
	},
	table: { borderCollapse: "collapse", width: "100%", fontSize: tokens.fontSizeBase200 },
	th: { textAlign: "left", color: tokens.colorNeutralForeground3, fontWeight: tokens.fontWeightRegular, padding: "2px 8px 4px 0", position: "sticky", top: 0, backgroundColor: tokens.colorNeutralBackground1 },
	td: { padding: "2px 8px 2px 0", verticalAlign: "top", fontFamily: tokens.fontFamilyMonospace, whiteSpace: "nowrap" },
	tdWrap: { padding: "2px 8px 2px 0", verticalAlign: "top", fontFamily: tokens.fontFamilyMonospace, wordBreak: "break-all" },
	pre: {
		margin: 0, padding: "8px", fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, whiteSpace: "pre-wrap",
		wordBreak: "break-all", backgroundColor: tokens.colorNeutralBackground3, borderRadius: tokens.borderRadiusMedium, overflow: "auto",
	},
	section: { display: "flex", flexDirection: "column", gap: "6px", paddingTop: "8px", borderTop: `1px solid ${tokens.colorNeutralStroke2}` },
	error: { color: tokens.colorPaletteRedForeground1 },
	dot: { width: "8px", height: "8px", borderRadius: "50%", flexShrink: 0 },
})

/** The selected node, if it is connected. */
export function useSelectedNode(): { id: number | undefined, node: NodeEntry | undefined, network: INetworkService } {
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const nodes = useStore(network.nodes)
	const id = useStore(selection.node)
	const node = nodes.find((n) => n.id === id)
	return { id: node?.id, node, network }
}

/** Shown when no node is selected. */
export function NoNode() {
	const styles = useViewStyles()
	const t = useText()
	return <div className={styles.root}><Caption1 className={styles.hint}>{t("view.noNode")}</Caption1></div>
}

/**
 * Data loaded from the node with `load`, again on `reload()` and when the node changes. Errors are
 * already reported by the network service; the view only shows that nothing is there.
 */
export function useNodeData<T>(id: number | undefined, load: (id: number) => Promise<T>) {
	const [data, setData] = useState<T | undefined>()
	const [busy, setBusy] = useState(false)
	const loadRef = useRef(load)
	loadRef.current = load
	const reload = useCallback(async () => {
		if (id === undefined) return
		setBusy(true)
		try {
			setData(await loadRef.current(id))
		} catch {
			setData(undefined)
		} finally {
			setBusy(false)
		}
	}, [id])
	useEffect(() => {
		setData(undefined)
		void reload()
	}, [reload])
	return { data, busy, reload }
}

/** A live list of the node's stream, open while the view is shown and `on`. */
export function useLive<T>(id: number | undefined, method: string, args: unknown[], reduce: Reducer<T>, on = true): LiveState<T> | undefined {
	const network = useService(NetworkServiceIdentity)
	const [state, setState] = useState<LiveState<T> | undefined>()
	const key = JSON.stringify(args)
	const reduceRef = useRef(reduce)
	reduceRef.current = reduce
	useEffect(() => {
		if (id === undefined || !on) return
		const live = openLive<T>(network, id, method, JSON.parse(key) as unknown[], (items, item) => reduceRef.current(items, item))
		setState(live.state.get())
		const off = live.state.subscribe(() => setState(live.state.get()))
		return () => {
			off()
			live.dispose()
		}
	}, [network, id, method, key, on])
	return on ? state : undefined
}

/** A button that asks once more (second click within 4 s) before it acts, e.g. before removing. */
export function ConfirmButton({ onConfirm, children, size, appearance, icon, disabled }: {
	onConfirm: () => void, children?: ReactNode, size?: ButtonProps["size"], appearance?: ButtonProps["appearance"],
	icon?: ButtonProps["icon"], disabled?: boolean,
}) {
	const t = useText()
	const [asking, setAsking] = useState(false)
	useEffect(() => {
		if (!asking) return
		const timer = setTimeout(() => setAsking(false), 4000)
		return () => clearTimeout(timer)
	}, [asking])
	return (
		<Button size={size} icon={icon} disabled={disabled} appearance={asking ? "primary" : appearance}
			onClick={() => { if (asking) { setAsking(false); onConfirm() } else setAsking(true) }}>
			{asking ? t("view.sure") : children}
		</Button>
	)
}

/** Time in ms as local date and time. */
export function timeText(ms: number): string {
	return ms ? new Date(ms).toLocaleString() : ""
}

/** Shortened ID for lists (full one in the tooltip). */
export function shortId(id: string, keep = 10): string {
	return id.length > 2 * keep + 1 ? `${id.slice(0, keep)}…${id.slice(-keep)}` : id
}
