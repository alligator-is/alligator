/**
 * Building blocks of the views of one node (PLANUNG 61, step 5.2): the selected node, data loaded from
 * it, a live list, buttons that ask before something is removed, IDs and secrets with an eye to show
 * them and a button to copy them, and the common styles.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import {
	Button, Caption1, Field, Input, makeStyles, Popover, PopoverSurface, PopoverTrigger, Text, Textarea, tokens, Tooltip, type ButtonProps, type InputProps,
} from "@fluentui/react-components"
import { CopyRegular, EditRegular, EyeOffRegular, EyeRegular, SparkleRegular } from "@fluentui/react-icons"
import {
	AppearanceServiceIdentity, ConnectionServiceIdentity, I18nServiceIdentity, NetworkServiceIdentity, NicknameServiceIdentity, NotificationServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity,
	type INetworkService, type NodeEntry,
} from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { isAppError } from "../services/connection-service.ts"
import { errorText } from "../services/network-service.ts"
import { openLive, type LiveState, type Reducer } from "../services/live.ts"
import { MASK, maskIds, maskSecret } from "../services/privacy.ts"
import { nodeName } from "../services/run-forms.ts"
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

/** Shown when no node is selected; with no connection at all, the way to the overview (and its wizard). */
export function NoNode() {
	const styles = useViewStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const shell = useOptionalService(ShellServiceIdentity)
	const nodes = useStore(network.nodes)
	return (
		<div className={styles.root} data-empty="node">
			<Caption1 className={styles.hint}>{t(nodes.length ? "view.noNode" : "view.noConnection")}</Caption1>
			{!nodes.length && shell ? <div><Button size="small" onClick={() => shell.selectWorkspace("overview")}>{t("view.toOverview")}</Button></div> : null}
		</div>
	)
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
	return <Caption1 role="alert" style={{ color: tokens.colorPaletteRedForeground1 }}><MessageText text={text} /></Caption1>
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

const SHOWN = createStore(false)

/** Whether IDs are hidden on the screen (setting "IDs verdecken"). */
export function useHideIds(): boolean {
	const appearance = useOptionalService(AppearanceServiceIdentity)
	return useStore(appearance?.hideIds ?? SHOWN)
}

/** A text for display with its IDs hidden when the setting says so. */
export function useIdMask(): (text: string) => string {
	const hidden = useHideIds()
	return hidden ? maskIds : (text) => text
}

/** A message with its IDs hidden when the setting says so, also one that is already on the screen. */
export function MessageText({ text }: { text: string }) {
	return useIdMask()(text)
}

/** An ID for a short label (notification, palette, graph): its nickname, else short, or dots when hidden. */
export function idLabel(id: string, hidden: boolean, names: Record<string, string> = {}, keep = 6): string {
	return names[id] ?? (hidden ? MASK : shortId(id, keep))
}

/** A node's name: its nickname, else the folder of `node.json`, else the shortened peer ID. */
export function useNodeName(): (n: NodeEntry) => string {
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	const hidden = useHideIds()
	return (n) => names[n.peer] ?? (n.kind === "local" ? nodeName(n.to) : idLabel(n.peer, hidden, names))
}

/** Shortened ID for lists (full one in the tooltip). */
export function shortId(id: string, keep = 10): string {
	return id.length > 2 * keep + 1 ? `${id.slice(0, keep)}…${id.slice(-keep)}` : id
}

/**
 * Copies a text (ID, token, ticket) to the clipboard; the click goes no further (list rows). A `secret`
 * (passphrase, app key) is cleared from it again after a minute where the system allows (PLANUNG RA9).
 */
export function CopyButton({ text, disabled, secret, onCopied }: { text: string, disabled?: boolean, secret?: boolean, onCopied?: () => void }) {
	const t = useText()
	const connection = useOptionalService(ConnectionServiceIdentity)
	const copy = async () => {
		if (secret && await connection?.copySecret(text).catch(() => false)) return "signing.copiedSecret"
		await navigator.clipboard.writeText(text)
		return "signing.copied"
	}
	const notifications = useOptionalService(NotificationServiceIdentity)
	return (
		<Tooltip content={t("signing.copy")} relationship="label">
			<Button size="small" appearance="subtle" icon={<CopyRegular />} disabled={disabled} onClick={(e) => {
				e.stopPropagation()
				void copy().then(
					(done) => { notifications?.notify({ intent: "success", title: t(done) }); onCopied?.() },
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

/** A small hash of a text (FNV-1a, 32 bit): the same ID gives the same symbol everywhere. */
export function idHash(text: string): number {
	let h = 0x811c9dc5
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i)
		h = Math.imul(h, 0x01000193) >>> 0
	}
	return h >>> 0
}

/** Cells (x, y) of the 5×5 symbol of an ID, mirrored at the middle column; and its hue (0–359). */
export function symbolCells(id: string): { cells: [number, number][], hue: number } {
	const h = idHash(id)
	const cells: [number, number][] = []
	for (let i = 0; i < 15; i++) {
		if (!((h >>> i) & 1)) continue
		const x = Math.floor(i / 5), y = i % 5
		cells.push([x, y])
		if (x < 2) cells.push([4 - x, y])
	}
	return { cells, hue: idHash(id + "/hue") % 360 }
}

/** A peer's symbol: a small mirrored pattern in a color from its ID, to tell peers apart at a glance. */
export function PeerSymbol({ id, size = 16 }: { id: string, size?: number }) {
	const { cells, hue } = symbolCells(id)
	return (
		<svg width={size} height={size} viewBox="0 0 5 5" aria-hidden="true" style={{ flexShrink: 0, borderRadius: 3, background: `hsl(${hue} 45% 88%)` }}>
			{cells.map(([x, y]) => <rect key={`${x}.${y}`} x={x} y={y} width="1" height="1" fill={`hsl(${hue} 60% 38%)`} />)}
		</svg>
	)
}

const NO_NAMES = createStore<Record<string, string>>({})
/** The own name of an ID, if the user gave one. */
export function useNickname(id: string | undefined): string | undefined {
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const names = useStore(nicknames?.names ?? NO_NAMES)
	return id ? names[id] : undefined
}

/** The pencil: gives a peer an own name (only in this app). */
export function NicknameButton({ id }: { id: string }) {
	const t = useText()
	const nicknames = useOptionalService(NicknameServiceIdentity)
	const name = useNickname(id)
	const [open, setOpen] = useState(false)
	const [text, setText] = useState("")
	if (!nicknames) return null
	const save = () => {
		nicknames.set(id, text)
		setOpen(false)
	}
	return (
		<Popover open={open} onOpenChange={(_, d) => { setOpen(d.open); if (d.open) setText(name ?? "") }} trapFocus>
			<PopoverTrigger disableButtonEnhancement>
				<Tooltip content={t("nickname.edit")} relationship="label">
					<Button size="small" appearance="subtle" icon={<EditRegular />} onClick={(e) => e.stopPropagation()} />
				</Tooltip>
			</PopoverTrigger>
			<PopoverSurface onClick={(e) => e.stopPropagation()}>
				<Field label={t("nickname.label")} hint={t("nickname.hint")}>
					<Input autoFocus value={text} onChange={(_, d) => setText(d.value)} onKeyDown={(e) => { if (e.key === "Enter") save() }} />
				</Field>
				<div style={{ display: "flex", gap: 6, marginTop: 8 }}>
					<Button size="small" appearance="primary" onClick={save}>{t("nickname.save")}</Button>
					{name ? <Button size="small" onClick={() => { nicknames.set(id, ""); setOpen(false) }}>{t("nickname.remove")}</Button> : null}
				</div>
			</PopoverSurface>
		</Popover>
	)
}

/**
 * An ID (peer, root, revocation, token ref): shortened; the eye shows it whole, the button copies it.
 * `peer`: with the peer's symbol, its own name (if given) and the pencil to name it.
 */
export function IdText({ id, keep = 10, size = 200, peer }: { id: string, keep?: number, size?: 100 | 200 | 300, peer?: boolean }) {
	const [all, setAll] = useState(false)
	const name = useNickname(id)
	const hidden = useHideIds()
	const short = hidden ? MASK : shortId(id, keep)
	return (
		<span data-id={id} style={{ display: "inline-flex", alignItems: "center", gap: 0, minWidth: 0, maxWidth: "100%", verticalAlign: "middle" }}>
			{peer ? <span style={{ marginRight: 4, display: "inline-flex" }}><PeerSymbol id={id} size={size === 100 ? 14 : 16} /></span> : null}
			{name ? <Text size={size} weight="semibold" style={{ marginRight: 6, whiteSpace: "nowrap" }}>{name}</Text> : null}
			<Text size={size} style={{
				fontFamily: tokens.fontFamilyMonospace, wordBreak: "break-all", whiteSpace: all ? "normal" : "nowrap", minWidth: 0,
				color: name && !all ? tokens.colorNeutralForeground3 : undefined,
			}} data-masked={hidden && !all ? "" : undefined}>{all ? id : name ? (hidden ? MASK : shortId(id, 4)) : short}</Text>
			{short !== id || name ? <EyeButton open={all} onToggle={setAll} /> : null}
			<CopyButton text={id} />
			{peer ? <NicknameButton id={id} /> : null}
		</span>
	)
}

/** A long secret (token, ticket): hidden at first; the eye shows it whole, the button copies it. */
export function LongText({ text, label }: { text: string, label: string }) {
	const styles = useViewStyles()
	const [all, setAll] = useState(false)
	return (
		<Field label={label}>
			<div className={styles.row} style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
				<Text className={`${styles.mono} ${styles.grow}`} style={{ maxHeight: all ? 160 : undefined, overflow: "auto" }} data-long={text}>
					{all ? text : maskSecret(text)}
				</Text>
				<EyeButton open={all} onToggle={setAll} secret />
				<CopyButton text={text} />
			</div>
		</Field>
	)
}

/** A short secret (app key) as text: dots until the eye shows it; the button copies it. */
export function SecretText({ text, onCopied }: { text: string, onCopied?: () => void }) {
	const styles = useViewStyles()
	const [open, setOpen] = useState(false)
	return (
		<span style={{ display: "inline-flex", alignItems: "center", minWidth: 0, maxWidth: "100%" }}>
			<Text className={styles.mono} data-secret={open ? undefined : ""}>{open ? text : maskSecret(text)}</Text>
			<EyeButton open={open} onToggle={setOpen} secret />
			<CopyButton text={text} secret onCopied={onCopied} />
		</span>
	)
}

/** A field for an ID: shown as dots while IDs are hidden (the eye shows it); the value stays the same. */
export function IdInput(props: Omit<InputProps, "contentAfter"> & { value: string }) {
	const hidden = useHideIds()
	const [open, setOpen] = useState(false)
	const masked = hidden && !open
	return (
		<Input {...props} autoComplete="off" spellCheck={false} input={{ style: masked ? { WebkitTextSecurity: "disc" } as React.CSSProperties : undefined }}
			contentAfter={hidden ? <EyeButton open={open} onToggle={setOpen} /> : undefined} />
	)
}

/** A field for secrets over several lines (tokens): dots until the eye shows them. */
export function SecretArea({ value, onChange, label, placeholder, rows }: { value: string, onChange: (v: string) => void, label?: string, placeholder?: string, rows?: number }) {
	const [open, setOpen] = useState(false)
	return (
		<div style={{ display: "flex", gap: 4, alignItems: "flex-start" }}>
			<Textarea value={value} resize="vertical" aria-label={label} placeholder={placeholder} rows={rows} spellCheck={false} style={{ flexGrow: 1 }}
				textarea={{ style: open ? undefined : { WebkitTextSecurity: "disc" } as React.CSSProperties }} onChange={(_, d) => onChange(d.value)} />
			<EyeButton open={open} onToggle={setOpen} secret />
		</div>
	)
}

/** A passphrase field: hidden; the eye shows it in clear text, the button copies it. */
export function SecretInput({ onGenerate, generateLabel, revealed, ...props }: Omit<InputProps, "type" | "contentAfter"> & {
	value: string
	/** Shows a button that fills in a generated value (the field then shows it in clear text). */
	onGenerate?: () => void
	/** Tooltip of the generate button; default "Generate passphrase". */
	generateLabel?: string
	/** Shown in clear text from the start. */
	revealed?: boolean
}) {
	const t = useText()
	const [open, setOpen] = useState(!!revealed)
	return (
		<Input {...props} type={open ? "text" : "password"} autoComplete="off" spellCheck={false}
			input={{ style: open ? { fontFamily: tokens.fontFamilyMonospace } : undefined }}
			contentAfter={<>
				{onGenerate ? (
					<Tooltip content={generateLabel ?? t("passphrase.generate")} relationship="label">
						<Button size="small" appearance="transparent" icon={<SparkleRegular />} disabled={props.disabled} data-generate=""
							onClick={() => { onGenerate(); setOpen(true) }} />
					</Tooltip>
				) : null}
				<EyeButton open={open} onToggle={setOpen} secret />
				<CopyButton text={props.value} secret disabled={!props.value} />
			</>} />
	)
}
