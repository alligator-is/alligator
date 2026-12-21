/**
 * Building blocks of the views of one node (PLANUNG 61, step 5.2): the selected node, data loaded from
 * it, a live list, buttons that ask before something is removed, IDs and secrets with an eye to show
 * them and a button to copy them, and the common styles.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Button, Caption1, Field, Input, makeStyles, Text, tokens, Tooltip, type ButtonProps, type InputProps } from "@fluentui/react-components"
import { CopyRegular, EyeOffRegular, EyeRegular } from "@fluentui/react-icons"
import {
	I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, SelectionServiceIdentity, type INetworkService, type NodeEntry,
} from "../core/identities.ts"
import { isAppError } from "../services/connection-service.ts"
import { errorText } from "../services/network-service.ts"
import { openLive, type LiveState, type Reducer } from "../services/live.ts"
import { useOptionalService, useService, useStore } from "../shell/use-store.ts"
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
	const [error, setError] = useState<unknown>()
	const [busy, setBusy] = useState(false)
	const loadRef = useRef(load)
	loadRef.current = load
	const reload = useCallback(async () => {
		if (id === undefined) return
		setBusy(true)
		try {
			setData(await loadRef.current(id))
			setError(undefined)
		} catch (e) {
			setData(undefined)
			setError(e)
		} finally {
			setBusy(false)
		}
	}, [id])
	useEffect(() => {
		setData(undefined)
		setError(undefined)
		void reload()
	}, [reload])
	return { data, error, busy, reload }
}

/** Why a view could not load its data, in the view itself (no notification for every switch). */
export function LoadError({ error }: { error: unknown }) {
	const t = useText()
	const i18n = useOptionalService(I18nServiceIdentity)
	const { node } = useSelectedNode()
	if (error === undefined) return null
	const forbidden = isAppError(error) && String(error.params?.code) === "403"
	const text = forbidden
		? t(node?.kind === "network" ? "view.forbiddenRemote" : "view.forbidden")
		: errorText(error, i18n)
	return <Caption1 role="alert" style={{ color: tokens.colorPaletteRedForeground1 }}>{text}</Caption1>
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

/** Copies a text (ID, token, ticket, passphrase) to the clipboard; the click goes no further (list rows). */
export function CopyButton({ text, disabled }: { text: string, disabled?: boolean }) {
	const t = useText()
	const notifications = useOptionalService(NotificationServiceIdentity)
	return (
		<Tooltip content={t("signing.copy")} relationship="label">
			<Button size="small" appearance="subtle" icon={<CopyRegular />} disabled={disabled} onClick={(e) => {
				e.stopPropagation()
				void navigator.clipboard.writeText(text).then(
					() => notifications?.notify({ intent: "success", title: t("signing.copied") }),
					() => notifications?.notify({ intent: "error", title: t("signing.copyFailed") }),
				)
			}} />
		</Tooltip>
	)
}

/** The eye: shows a value whole (or in clear text) and back. */
export function EyeButton({ open, onToggle, secret }: { open: boolean, onToggle: (open: boolean) => void, secret?: boolean }) {
	const t = useText()
	const label = t(open ? (secret ? "view.hideSecret" : "view.shorten") : (secret ? "view.showSecret" : "view.showAll"))
	return (
		<Tooltip content={label} relationship="label">
			<Button size="small" appearance="subtle" icon={open ? <EyeOffRegular /> : <EyeRegular />} aria-pressed={open}
				onClick={(e) => { e.stopPropagation(); onToggle(!open) }} />
		</Tooltip>
	)
}

/** An ID (peer, root, revocation, token ref): shortened; the eye shows it whole, the button copies it. */
export function IdText({ id, keep = 10, size = 200 }: { id: string, keep?: number, size?: 100 | 200 | 300 }) {
	const [all, setAll] = useState(false)
	const short = shortId(id, keep)
	return (
		<span data-id={id} style={{ display: "inline-flex", alignItems: "center", gap: 0, minWidth: 0, maxWidth: "100%", verticalAlign: "middle" }}>
			<Text size={size} style={{ fontFamily: tokens.fontFamilyMonospace, wordBreak: "break-all", whiteSpace: all ? "normal" : "nowrap", minWidth: 0 }}>{all ? id : short}</Text>
			{short !== id ? <EyeButton open={all} onToggle={setAll} /> : null}
			<CopyButton text={id} />
		</span>
	)
}

/** A long value (token, ticket): shortened at first; the eye shows it whole, the button copies it. */
export function LongText({ text, label }: { text: string, label: string }) {
	const styles = useViewStyles()
	const [all, setAll] = useState(false)
	return (
		<Field label={label}>
			<div className={styles.row} style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
				<Text className={`${styles.mono} ${styles.grow}`} style={{ maxHeight: all ? 160 : undefined, overflow: "auto" }} data-long={text}>
					{all ? text : shortId(text, 24)}
				</Text>
				<EyeButton open={all} onToggle={setAll} />
				<CopyButton text={text} />
			</div>
		</Field>
	)
}

/** A passphrase field: hidden; the eye shows it in clear text, the button copies it. */
export function SecretInput(props: Omit<InputProps, "type" | "contentAfter"> & { value: string }) {
	const [open, setOpen] = useState(false)
	return (
		<Input {...props} type={open ? "text" : "password"} autoComplete="off" spellCheck={false}
			contentAfter={<>
				<EyeButton open={open} onToggle={setOpen} secret />
				<CopyButton text={props.value} disabled={!props.value} />
			</>} />
	)
}
