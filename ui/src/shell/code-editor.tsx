/**
 * Code editor with Monaco (SPEC A.3), for Datalog, JSON and `node.json` (PLANUNG 61, step 5.3).
 * Monaco is big, so it is loaded only when the first editor opens; its files come with the app, never
 * from the network. Light or dark follows the app.
 */
import { useEffect, useRef, useState } from "react"
import { Button, Caption1, tokens, Tooltip } from "@fluentui/react-components"
import { EyeOffRegular, EyeRegular } from "@fluentui/react-icons"
import { secretRanges } from "../services/privacy.ts"
import type * as Monaco from "./monaco.ts"
import { AppearanceServiceIdentity } from "../core/identities.ts"
import { useOptionalService, useStore } from "./use-store.ts"
import { createStore } from "../core/store.ts"
import { useText } from "./Shell.tsx"

type MonacoApi = typeof Monaco

/** Datalog of Biscuit tokens (SPEC 8.3): rules, checks, policies, facts, variables, strings. */
function registerDatalog(monaco: MonacoApi) {
	monaco.languages.register({ id: "datalog" })
	monaco.languages.setMonarchTokensProvider("datalog", {
		keywords: ["check", "if", "all", "allow", "deny", "trusting", "authority", "previous", "true", "false", "or"],
		tokenizer: {
			root: [
				[/\/\/.*$/, "comment"],
				[/\$[a-zA-Z_][\w]*/, "variable"],
				[/"([^"\\]|\\.)*"/, "string"],
				[/hex:[0-9a-fA-F]*/, "number.hex"],
				[/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/, "number"],
				[/-?\d+/, "number"],
				[/[a-zA-Z_][\w.]*(?=\s*\()/, "type.identifier"],
				[/[a-zA-Z_][\w]*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
				[/<-|==|!=|<=|>=|&&|\|\||[<>+\-*/!]/, "operator"],
				[/[;,.(){}[\]]/, "delimiter"],
			],
		},
	})
}

let loading: Promise<MonacoApi> | undefined

/** Loads Monaco once, with its workers from the app's own files. */
export function loadMonaco(): Promise<MonacoApi> {
	loading ??= (async () => {
		const [{ default: EditorWorker }, { default: JsonWorker }] = await Promise.all([
			import("monaco-editor/editor/editor.worker.js?worker"),
			import("monaco-editor/language/json/json.worker.js?worker"),
		])
		;(globalThis as { MonacoEnvironment?: unknown }).MonacoEnvironment = {
			getWorker: (_id: string, label: string) => label === "json" ? new JsonWorker() : new EditorWorker(),
		}
		const monaco = await import("./monaco.ts")
		registerDatalog(monaco)
		return monaco
	})()
	return loading
}

/** JSON schemas by model URI; Monaco gets all at once (one setting for the whole JSON language). */
const schemas = new Map<string, unknown>()

function useSchema(monaco: MonacoApi, uri: string, schema: unknown) {
	schemas.set(uri, schema)
	monaco.jsonDefaults.setDiagnosticsOptions({
		validate: true, allowComments: false, enableSchemaRequest: false,
		schemas: [...schemas].map(([u, s]) => ({ uri: `${u}#schema`, fileMatch: [u], schema: s as never })),
	})
}

/** Whether Monaco failed to load (then a plain text area is used). */
const failed = createStore(false)
/** Without an appearance service (tests, own containers): dark and IDs shown, like the app by default. */
const darkDefault = createStore(true)
const shownDefault = createStore(false)

export type CodeEditorProps = {
	value: string
	onChange?: (value: string) => void
	language: "datalog" | "json" | "plaintext"
	readOnly?: boolean
	/** Height in px or as CSS (e.g. "100%"); default 160. */
	height?: number | string
	/** Accessible name. */
	label?: string
	/** JSON Schema for `json` (completion, hover, findings); needs `uri`. */
	schema?: unknown
	/** Model URI, unique per editor with a schema, e.g. `inmemory://alligator/node.json`. */
	uri?: string
	/** JSON keys whose string values are secret (e.g. `appKey`): covered until the eye shows them. */
	secrets?: string[]
}

/** Covers secret ranges (a bar instead of the letters; the text itself stays as it is). */
let maskStyle = false
function addMaskStyle() {
	if (maskStyle || typeof document === "undefined") return
	maskStyle = true
	const s = document.createElement("style")
	s.textContent = ".alg-secret { color: transparent !important; background-color: var(--colorNeutralForeground3); border-radius: 3px; }"
	document.head.appendChild(s)
}

/** A Monaco editor; a plain text area while it loads or if it cannot load. */
export function CodeEditor({ value, onChange, language, readOnly, height = 160, label, schema, uri, secrets }: CodeEditorProps) {
	const t = useText()
	const host = useRef<HTMLDivElement>(null)
	const editor = useRef<Monaco.editor.IStandaloneCodeEditor | undefined>(undefined)
	const onChangeRef = useRef(onChange)
	onChangeRef.current = onChange
	const appearance = useOptionalService(AppearanceServiceIdentity)
	const dark = useStore(appearance?.dark ?? darkDefault)
	const broken = useStore(failed)
	const [ready, setReady] = useState(false)
	const hideIds = useStore(appearance?.hideIds ?? shownDefault)
	const [shown, setShown] = useState(false)
	const [text, setText] = useState(value)
	const ranges = shown ? [] : secretRanges(text, secrets ?? [], hideIds)
	const decorations = useRef<Monaco.editor.IEditorDecorationsCollection | undefined>(undefined)

	useEffect(() => {
		let disposed = false
		loadMonaco().then((monaco) => {
			if (disposed || !host.current) return
			if (schema !== undefined && uri) useSchema(monaco, uri, schema)
			const model = uri ? monaco.editor.getModel(monaco.Uri.parse(uri)) ?? monaco.editor.createModel(value, language, monaco.Uri.parse(uri)) : undefined
			const e = monaco.editor.create(host.current, {
				...(model ? { model } : { value, language }), readOnly, automaticLayout: true, minimap: { enabled: false }, scrollBeyondLastLine: false,
				fontSize: 12, lineNumbers: readOnly ? "off" : "on", wordWrap: "on", tabSize: 2, ariaLabel: label,
				theme: dark ? "vs-dark" : "vs", renderLineHighlight: readOnly ? "none" : "line",
			})
			e.onDidChangeModelContent(() => {
				setText(e.getValue())
				onChangeRef.current?.(e.getValue())
			})
			setText(e.getValue())
			decorations.current = e.createDecorationsCollection()
			editor.current = e
			setReady(true)
		}, () => failed.set(true))
		return () => {
			disposed = true
			editor.current?.getModel()?.dispose()
			editor.current?.dispose()
			editor.current = undefined
		}
		// created once per mounted editor; value, theme and options follow below
	}, [language])

	useEffect(() => {
		const e = editor.current
		if (e && e.getValue() !== value) e.setValue(value)
	}, [value, ready])
	useEffect(() => {
		if (ready) void loadMonaco().then((m) => m.editor.setTheme(dark ? "vs-dark" : "vs"))
	}, [dark, ready])
	useEffect(() => {
		editor.current?.updateOptions({ readOnly })
	}, [readOnly, ready])
	const rangeKey = JSON.stringify(ranges)
	useEffect(() => {
		const model = editor.current?.getModel()
		if (!model || !decorations.current) return
		if (ranges.length) addMaskStyle()
		decorations.current.set(ranges.map((r) => {
			const a = model.getPositionAt(r.start), b = model.getPositionAt(r.end)
			return { range: { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column }, options: { inlineClassName: "alg-secret" } }
		}))
	}, [rangeKey, ready])
	const maskable = (secrets?.length ?? 0) > 0 || hideIds
	const eyeLabel = t(shown ? "editor.hideSecrets" : "editor.showSecrets")

	if (broken) {
		return (
			<textarea aria-label={label} value={value} readOnly={readOnly} onChange={(e) => onChange?.(e.target.value)}
				style={{ height, fontFamily: tokens.fontFamilyMonospace, width: "100%", boxSizing: "border-box" }} />
		)
	}
	return (
		<div style={{ position: "relative", height, border: `1px solid ${tokens.colorNeutralStroke1}`, borderRadius: tokens.borderRadiusMedium, overflow: "hidden" }}>
			<div ref={host} style={{ position: "absolute", inset: 0 }} />
			{ready ? null : <Caption1 style={{ position: "absolute", left: 8, top: 6, color: tokens.colorNeutralForeground3 }}>{t("editor.loading")}</Caption1>}
			{ready && maskable && (shown || ranges.length > 0) ? (
				<Tooltip content={eyeLabel} relationship="label">
					<Button size="small" appearance="subtle" aria-pressed={shown} icon={shown ? <EyeOffRegular /> : <EyeRegular />} data-editor-eye=""
						style={{ position: "absolute", right: 16, top: 2, zIndex: 1, minWidth: 28 }} onClick={() => setShown(!shown)} />
				</Tooltip>
			) : null}
		</div>
	)
}
