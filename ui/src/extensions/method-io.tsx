/**
 * Bytes and files when running methods (PLANUNG 61, step 5.7): a file as a bytes argument, bytes of a
 * result saved to a file, and streams with input (a file in pieces or items) and output (items, or byte
 * items into a file). A single value is at most ~64 KB (SPEC 5): bigger files only go as a stream; the
 * Rust part reads and writes them, so they never pass through the UI.
 */
import { useEffect, useRef, useState } from "react"
import { Button, Caption1, Field, Input, makeStyles, Radio, RadioGroup, Switch, Text, Textarea, tokens } from "@fluentui/react-components"
import { ArrowDownloadRegular, DocumentArrowUpRegular, PlayRegular, SaveRegular, StopRegular } from "@fluentui/react-icons"
import {
	CHUNK_MAX, ConnectionServiceIdentity, I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity,
	type MethodInfo, type StreamEvent, type StreamOptions,
} from "../core/identities.ts"
import type { IDisposable } from "../core/service-container.ts"
import { bytesIn, bytesPreview, bytesToHex, isBytes, shortenBytes, sizeText } from "../services/bytes.ts"
import { maskIdsIn } from "../services/privacy.ts"
import { acceptOf, checkMedia, draftOf, editKind, mediaOf, valueOf, type Draft, type Schema } from "../services/value-form.ts"
import { hexToBytes } from "../services/bytes.ts"
import { ValueEditor } from "./value-editor.tsx"
import { MessageText, useHideIds } from "./node-view.tsx"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { LiveBadge } from "./peers-panel.tsx"
import { PathInput } from "./path-input.tsx"

const useStyles = makeStyles({
	readable: { padding: "8px", backgroundColor: tokens.colorNeutralBackground3, borderRadius: tokens.borderRadiusMedium, maxHeight: "360px", overflow: "auto" },
	table: {
		borderCollapse: "collapse", fontSize: tokens.fontSizeBase300,
		"& th, & td": { textAlign: "left", verticalAlign: "top", padding: "3px 10px 3px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}` },
		"& th": { fontWeight: tokens.fontWeightSemibold, color: tokens.colorNeutralForeground2, whiteSpace: "nowrap" },
	},
	ul: { margin: 0, paddingLeft: "18px" },
	code: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, wordBreak: "break-all" },
	box: { display: "flex", flexDirection: "column", gap: "6px" },
	row: { display: "flex", gap: "6px", alignItems: "flex-end", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: "140px" },
	hint: { color: tokens.colorNeutralForeground3 },
	pre: {
		margin: 0, padding: "8px", fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, whiteSpace: "pre-wrap",
		wordBreak: "break-all", backgroundColor: tokens.colorNeutralBackground3, borderRadius: tokens.borderRadiusMedium, maxHeight: "240px", overflow: "auto",
	},
	bytes: { display: "flex", flexDirection: "column", gap: "4px", padding: "8px", borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground3 },
})

/** Picks a file and gives its bytes as `hex:…` (only up to {@link CHUNK_MAX}: one value; only in the formats of `media`). */
export function BytesFileButton({ onLoad, media = [] }: { onLoad: (hex: string, name: string) => void, media?: string[] }) {
	const t = useText()
	const notifications = useOptionalService(NotificationServiceIdentity)
	const input = useRef<HTMLInputElement>(null)
	return <>
		<input ref={input} type="file" hidden accept={acceptOf(media)} onChange={(e) => {
			const file = e.target.files?.[0]
			e.target.value = ""
			if (!file) return
			if (file.size > CHUNK_MAX) {
				notifications?.notify({ intent: "warning", title: t("bytes.tooBig", { size: sizeText(file.size), max: sizeText(CHUNK_MAX) }), body: t("bytes.tooBigHint") })
				return
			}
			void file.arrayBuffer().then((b) => {
				const bytes = new Uint8Array(b)
				const check = checkMedia(media, { name: file.name, head: bytes.subarray(0, 16), type: file.type })
				if (!check.ok) {
					notifications?.notify({ intent: "warning", title: t("bytes.wrongFormat", { name: file.name }), body: t("bytes.wrongFormatBody", { want: media.join(", "), found: check.found ?? t("bytes.unknownFormat") }) })
					return
				}
				onLoad(bytesToHex(bytes), file.name)
			})
		}} />
		<Button size="small" icon={<DocumentArrowUpRegular />} onClick={() => input.current?.click()}>{t("bytes.pickFile")}</Button>
	</>
}

/** Bytes as size, preview and "save as". */
function BytesValue({ label, hex }: { label: string, hex: string }) {
	const styles = useStyles()
	const t = useText()
	const connection = useService(ConnectionServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const [path, setPath] = useState("")
	const p = bytesPreview(hex)
	const save = async () => {
		try {
			const n = await connection.saveBytes(path.trim(), hex)
			notifications?.notify({ intent: "success", title: t("bytes.saved", { size: sizeText(n), path: path.trim() }) })
		} catch (e) {
			notifications?.notify({ intent: "error", title: t("bytes.saveFailed"), body: errorText(e, i18n) })
		}
	}
	return (
		<div className={styles.bytes} data-bytes={label || "result"}>
			<Text weight="semibold">{label ? `${label}: ` : ""}{t("bytes.size", { size: sizeText(p.size) })}</Text>
			{p.text !== undefined ? <pre className={styles.pre}>{p.text}</pre> : <Caption1 style={{ fontFamily: tokens.fontFamilyMonospace }}>{p.hex}</Caption1>}
			<div className={styles.row}>
				<Field className={styles.grow} label={t("bytes.saveAs")}><PathInput kind="save" size="small" value={path} placeholder={"C:\\…\\file.bin"} onChange={(_, d) => setPath(d.value)} onPick={setPath} /></Field>
				<Button size="small" icon={<SaveRegular />} disabled={!path.trim()} onClick={() => void save()}>{t("bytes.save")}</Button>
			</div>
		</div>
	)
}

/** A call's result: as JSON (long bytes shortened), and each bytes value with "save as". */
export function ResultView({ value }: { value: unknown }) {
	const styles = useStyles()
	const t = useText()
	const bytes = bytesIn(value)
	const hidden = useHideIds()
	const [json, setJson] = useState(false)
	const shown = (v: unknown) => hidden ? maskIdsIn(shortenBytes(v)) : shortenBytes(v)
	return (
		<Field label={t("methods.result")}>
			<div className={styles.box}>
				{bytes.length === 0 || !isBytes(value)
					? json ? <pre className={styles.pre} data-result="json">{JSON.stringify(shown(value), null, 2)}</pre>
						: <div className={styles.readable} data-result="readable"><Readable value={shown(value)} depth={0} /></div>
					: null}
				{bytes.map((b) => <BytesValue key={b.key} label={b.key} hex={b.hex} />)}
				{bytes.length === 0 || !isBytes(value) ? <Switch checked={json} label={t("methods.asJsonResult")} onChange={(_, d) => setJson(d.checked)} /> : null}
			</div>
		</Field>
	)
}

/** A value for people: text and numbers as they are, yes/no, lists as lists, records as a table. */
function Readable({ value, depth }: { value: unknown, depth: number }) {
	const styles = useStyles()
	const t = useText()
	if (value === null || value === undefined) return <Caption1 className={styles.hint}>{t("methods.nothing")}</Caption1>
	if (typeof value === "boolean") return <Text>{t(value ? "methods.yes" : "methods.no")}</Text>
	if (typeof value !== "object") return <Text style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{String(value)}</Text>
	if (depth > 3) return <code className={styles.code}>{JSON.stringify(value)}</code>
	if (Array.isArray(value)) {
		if (value.length === 0) return <Caption1 className={styles.hint}>{t("methods.emptyList")}</Caption1>
		const rows = value.slice(0, 200)
		const records = rows.every((r) => r !== null && typeof r === "object" && !Array.isArray(r))
		if (records) {
			const keys = [...new Set(rows.flatMap((r) => Object.keys(r as object)))].slice(0, 8)
			return (
				<table className={styles.table}>
					<thead><tr>{keys.map((k) => <th key={k}>{k}</th>)}</tr></thead>
					<tbody>{rows.map((r, i) => <tr key={i}>{keys.map((k) => <td key={k}><Readable value={(r as Record<string, unknown>)[k]} depth={depth + 1} /></td>)}</tr>)}</tbody>
				</table>
			)
		}
		return <ul className={styles.ul}>{rows.map((r, i) => <li key={i}><Readable value={r} depth={depth + 1} /></li>)}</ul>
	}
	const entries = Object.entries(value as Record<string, unknown>)
	if (entries.length === 0) return <Caption1 className={styles.hint}>{t("methods.nothing")}</Caption1>
	return (
		<table className={styles.table}>
			<tbody>{entries.map(([k, v]) => <tr key={k}><th>{k}</th><td><Readable value={v} depth={depth + 1} /></td></tr>)}</tbody>
		</table>
	)
}

type Progress = { sent?: number, written?: number, items: unknown[], status: "idle" | "live" | "ended" | "error", end?: unknown, error?: string }
const MAX_ITEMS = 500

/**
 * Runs a stream: kind 1 sends, kind 2 receives, kind 3 both. Input from a file (in pieces) or items (one
 * JSON value per line); output as items or, byte items, into a file.
 */
export function StreamRunner({ id, method, args, onTry }: { id: number, method: MethodInfo, args: unknown[] | undefined, onTry: () => void }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const connection = useService(ConnectionServiceIdentity)
	const kind = method.kind as 1 | 2 | 3
	const hasInput = kind === 1 || kind === 3
	const hasOutput = kind === 2 || kind === 3
	// the items of the input by their schema (SPEC 7.2 `input`): bytes from a file, else entries in a form
	const inputSchema = method.input as Schema | undefined
	const bytesIn = inputSchema?.t === "bytes" || (inputSchema?.t === "union" && (inputSchema.elems ?? []).some((e) => e.t === "bytes"))
	const bytesSchema = inputSchema?.t === "bytes" ? inputSchema : inputSchema?.elems?.find((e) => e.t === "bytes")
	const media = mediaOf(bytesSchema)
	const formItems = inputSchema !== undefined && editKind(inputSchema) !== "json"
	const listSchema: Schema = { t: "array", items: inputSchema ?? { t: "any" } }
	const [listDraft, setListDraft] = useState<Draft>(() => draftOf(listSchema))
	const [touched, setTouched] = useState(false)
	const [source, setSource] = useState<"file" | "items">(inputSchema === undefined || bytesIn ? "file" : "items")
	const [inFile, setInFile] = useState("")
	const [chunkKb, setChunkKb] = useState("32")
	const [itemsText, setItemsText] = useState("")
	const [outFile, setOutFile] = useState("")
	const [progress, setProgress] = useState<Progress>({ items: [], status: "idle" })
	const hidden = useHideIds()
	const stream = useRef<IDisposable | undefined>(undefined)
	useEffect(() => () => stream.current?.dispose(), [])
	const fromForm = formItems ? valueOf(listSchema, listDraft) : undefined
	const items = fromForm ? (fromForm.errors.length ? undefined : fromForm.value as unknown[]) : (() => {
		const out: unknown[] = []
		for (const line of itemsText.split("\n")) {
			if (!line.trim()) continue
			try {
				out.push(JSON.parse(line))
			} catch {
				return undefined
			}
		}
		return out
	})()
	const chunk = Math.round(Number(chunkKb) * 1024)
	const chunkOk = Number.isFinite(chunk) && chunk >= 1024 && chunk <= CHUNK_MAX
	const inputOk = !hasInput || (source === "file" ? inFile.trim() !== "" && chunkOk : items !== undefined)
	const running = progress.status === "live"
	const start = async () => {
		onTry()
		setTouched(true)
		if (!args || !inputOk) return
		// the file's format before it goes out (`media`, SPEC 0.62)
		if (hasInput && source === "file" && media.length) {
			try {
				const h = await connection.fileHead(inFile.trim())
				const check = checkMedia(media, { name: inFile.trim(), head: hexToBytes(h.head) })
				if (!check.ok) {
					setProgress({ items: [], status: "error", error: t("bytes.wrongFormatBody", { want: media.join(", "), found: check.found ?? t("bytes.unknownFormat") }) })
					return
				}
			} catch (e) {
				setProgress({ items: [], status: "error", error: errorText(e, i18n) })
				return
			}
		}
		const options: StreamOptions = { kind }
		if (hasInput && source === "file") Object.assign(options, { inFile: inFile.trim(), chunk })
		if (hasInput && source === "items") options.inItems = items
		if (hasOutput && outFile.trim()) options.outFile = outFile.trim()
		setProgress({ items: [], status: "live" })
		const onEvent = (e: StreamEvent) => setProgress((p) => {
			if ("item" in e) return { ...p, items: [...p.items, e.item].slice(-MAX_ITEMS) }
			if ("sent" in e) return { ...p, sent: e.sent }
			if ("written" in e) return { ...p, written: e.written }
			if ("end" in e) return { ...p, status: "ended", end: e.end }
			return { ...p, status: "error", error: errorText(e.error, i18n) }
		})
		try {
			stream.current = await network.openStream(id, method.name, args, onEvent, options)
		} catch (e) {
			setProgress((p) => ({ ...p, status: "error", error: errorText(e, i18n) }))
		}
	}
	const stop = () => {
		stream.current?.dispose()
		stream.current = undefined
		setProgress((p) => ({ ...p, status: p.status === "live" ? "ended" : p.status }))
	}
	return (
		<div className={styles.box} data-stream={method.name}>
			{hasInput ? <>
				<Text weight="semibold">{t("stream.input")}</Text>
				<RadioGroup layout="horizontal" value={source} disabled={running} onChange={(_, d) => setSource(d.value as "file" | "items")}>
					<Radio value="file" label={t("stream.fromFile")} />
					<Radio value="items" label={t("stream.fromItems")} />
				</RadioGroup>
				{source === "file" ? (
					<div className={styles.row}>
						<Field className={styles.grow} label={t("stream.inFile")} hint={media.length ? `${t("stream.inFileHint")} ${t("stream.formats", { media: media.join(", ") })}` : t("stream.inFileHint")}>
							<PathInput kind="open" value={inFile} disabled={running} placeholder={"C:\\…\\file.bin"} onChange={(_, d) => setInFile(d.value)} onPick={setInFile} />
						</Field>
						<Field label={t("stream.chunk")} validationMessage={chunkOk ? undefined : t("stream.chunkInvalid", { max: CHUNK_MAX / 1024 })} style={{ width: 110 }}>
							<Input value={chunkKb} disabled={running} onChange={(_, d) => setChunkKb(d.value)} contentAfter={<Caption1>KB</Caption1>} />
						</Field>
					</div>
				) : formItems ? (
					<ValueEditor schema={{ ...listSchema, desc: t("stream.entries") }} draft={listDraft} onChange={setListDraft} errors={fromForm?.errors ?? []} path={[]} touched={touched} />
				) : (
					<Field label={t("stream.items")} hint={t("stream.itemsHint")} validationMessage={items === undefined ? t("stream.itemsInvalid") : undefined}>
						<Textarea value={itemsText} disabled={running} resize="vertical" style={{ fontFamily: tokens.fontFamilyMonospace }} onChange={(_, d) => setItemsText(d.value)} />
					</Field>
				)}
			</> : null}
			{hasOutput ? (
				<Field label={t("stream.outFile")} hint={t("stream.outFileHint")}>
					<Input value={outFile} disabled={running} placeholder={t("stream.outFilePlaceholder")} onChange={(_, d) => setOutFile(d.value)} />
				</Field>
			) : null}
			<div className={styles.row}>
				{running
					? <Button icon={<StopRegular />} onClick={stop}>{t("methods.stop")}</Button>
					: <Button appearance="primary" icon={kind === 2 ? <ArrowDownloadRegular /> : <PlayRegular />} disabled={!inputOk} onClick={() => void start()}>{t("methods.start")}</Button>}
				{progress.status !== "idle" ? <LiveBadge status={progress.status === "live" ? "live" : progress.status} /> : null}
				{progress.sent !== undefined ? <Caption1 data-progress="sent">{t(source === "file" ? "stream.sentBytes" : "stream.sentItems", { n: source === "file" ? sizeText(progress.sent) : progress.sent })}</Caption1> : null}
				{progress.written !== undefined ? <Caption1 data-progress="written">{t("stream.written", { n: sizeText(progress.written) })}</Caption1> : null}
				{hasOutput && progress.items.length ? <Caption1 className={styles.hint}>{t("methods.items", { n: progress.items.length })}</Caption1> : null}
			</div>
			{progress.error ? <Caption1 role="alert" style={{ color: tokens.colorPaletteRedForeground1 }}><MessageText text={progress.error} /></Caption1> : null}
			{progress.items.length ? <pre className={styles.pre} data-items="stream">{progress.items.map((x) => JSON.stringify(hidden ? maskIdsIn(shortenBytes(x)) : shortenBytes(x))).join("\n")}</pre> : null}
			{progress.status === "ended" && progress.end !== undefined ? <ResultView value={progress.end} /> : null}
		</div>
	)
}
