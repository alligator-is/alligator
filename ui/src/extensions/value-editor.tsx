/**
 * The form for a value from its schema (step 5.7): simple fields by type, lists and maps as entries to
 * add and remove, structs with optional fields to switch on, and for a union the form chosen first.
 * Bytes as hex or from a file, only in the formats of `media`. The model is in services/value-form.ts.
 */
import { useState } from "react"
import {
	Button, Caption1, Checkbox, Field, Input, Label, makeStyles, Select, Switch, Textarea, tokens, Tooltip,
} from "@fluentui/react-components"
import { AddRegular, DeleteRegular } from "@fluentui/react-icons"
import { draftOf, editKind, errorsAt, mediaOf, type Draft, type FormError, type Path, type Schema } from "../services/value-form.ts"
import { useText } from "../shell/Shell.tsx"
import { BytesFileButton } from "./method-io.tsx"
import { sizeText } from "../services/bytes.ts"

const useStyles = makeStyles({
	group: {
		display: "flex", flexDirection: "column", gap: "6px", paddingLeft: "10px", marginLeft: "2px",
		borderLeft: `2px solid ${tokens.colorNeutralStroke2}`,
	},
	entry: { display: "flex", gap: "6px", alignItems: "flex-start" },
	grow: { flexGrow: 1, minWidth: 0 },
	index: { color: tokens.colorNeutralForeground3, minWidth: "18px", paddingTop: "6px", fontFamily: tokens.fontFamilyMonospace },
	hint: { color: tokens.colorNeutralForeground3 },
	row: { display: "flex", gap: "6px", alignItems: "center" },
	box: { display: "flex", flexDirection: "column", gap: "4px" },
	error: { color: tokens.colorPaletteRedForeground1 },
})

/** Type of a schema for the label: `uint`, `array of str`, `bytes (image/*)`. */
function typeText(s: Schema, t: (k: string, p?: Record<string, string | number>) => string): string {
	const media = mediaOf(s)
	if (s.t === "bytes" && media.length) return `bytes · ${media.join(", ")}`
	if (s.t === "array" && s.items?.t) return t("form.listOf", { type: s.items.t })
	return s.t ?? "?"
}

/** Hint under a field: optional, limits, how to enter it. */
function hintText(s: Schema, kind: string, t: (k: string, p?: Record<string, string | number>) => string): string | undefined {
	const list = kind === "list" || kind === "map"
	return [
		s.opt ? t("form.optional") : "",
		s.min !== undefined ? t(list ? "form.minItemsHint" : "form.minHint", { min: s.min }) : "",
		s.max !== undefined ? t(list ? "form.maxItemsHint" : "form.maxHint", { max: s.max }) : "",
		kind === "bytes" ? t("form.bytesHint") : kind === "json" ? t("form.jsonHint") : "",
	].filter(Boolean).join(" · ") || undefined
}

export type ValueEditorProps = {
	schema: Schema
	draft: Draft
	onChange: (d: Draft) => void
	errors: FormError[]
	path: Path
	/** Label of the field (else the schema's `desc`). */
	label?: string
	/** `data-arg` for the top level of the arguments. */
	arg?: number
	/** Whether the mistakes are shown yet (after the first try). */
	touched: boolean
}

/** One value: a field, or a group of fields for lists, maps, structs, tuples and unions. */
export function ValueEditor({ schema, draft, onChange, errors, path, label, arg, touched }: ValueEditorProps) {
	const styles = useStyles()
	const t = useText()
	const kind = editKind(schema)
	const title = `${label ?? schema.desc ?? t("form.value")} (${typeText(schema, t)})`
	const own = touched ? errorsAt(errors, path) : []
	const message = own.length ? own.map((e) => t(e.key, e.params)).join(" · ") : undefined
	const field = (input: React.ReactNode) => (
		<Field label={title} hint={hintText(schema, kind, t)} required={!schema.opt && kind !== "bool" && kind !== "null"}
			validationMessage={message} validationState={message ? "error" : "none"} data-arg={arg}>
			{input}
		</Field>
	)
	// lists, maps, structs, tuples and unions: a heading of their own, not a Field (the fields inside are
	// fields of their own, with their own labels and IDs)
	const group = (inner: React.ReactNode) => (
		<div className={styles.box} data-arg={arg} role="group" aria-label={title}>
			<Label required={!schema.opt}>{title}</Label>
			{inner}
			{hintText(schema, kind, t) ? <Caption1 className={styles.hint}>{hintText(schema, kind, t)}</Caption1> : null}
			{message ? <Caption1 role="alert" className={styles.error}>{message}</Caption1> : null}
		</div>
	)
	const child = (s: Schema, d: Draft, p: Path, set: (d: Draft) => void, l?: string) => (
		<ValueEditor schema={s} draft={d} onChange={set} errors={errors} path={p} label={l} touched={touched} />
	)
	switch (draft.k) {
		case "bool": return field(<Switch checked={draft.on} onChange={(_, d) => onChange({ k: "bool", on: d.checked })} />)
		case "null": return field(<Caption1>null</Caption1>)
		case "choice": return field(
			<Select value={String(draft.index)} onChange={(_, d) => onChange({ k: "choice", index: Number(d.value) })}>
				<option value="-1">{t("form.choose")}</option>
				{(schema.enum ?? []).map((c, i) => <option key={i} value={String(i)}>{typeof c === "string" ? c : JSON.stringify(c)}</option>)}
			</Select>,
		)
		case "text": {
			if (kind === "bytes") return field(<BytesInput schema={schema} text={draft.text} onChange={(text) => onChange({ k: "text", text })} />)
			if (kind === "json") return field(<Textarea resize="vertical" value={draft.text} onChange={(_, d) => onChange({ k: "text", text: d.value })} style={{ fontFamily: tokens.fontFamilyMonospace }} />)
			return field(<Input value={draft.text} inputMode={kind === "int" || kind === "float" ? "decimal" : undefined} onChange={(_, d) => onChange({ k: "text", text: d.value })} />)
		}
		case "list": {
			const items = schema.items ?? { t: "any" }
			const full = schema.max !== undefined && draft.items.length >= schema.max
			return group(
				<div className={styles.group} data-list="">
					{draft.items.length === 0 ? <Caption1 className={styles.hint}>{t("form.noEntries")}</Caption1> : null}
					{draft.items.map((x, i) => (
						<div key={i} className={styles.entry} data-entry={i}>
							<span className={styles.index}>{i + 1}</span>
							<div className={styles.grow}>{child(items, x, [...path, i], (d) => onChange({ k: "list", items: draft.items.map((y, j) => j === i ? d : y) }), t("form.entry", { n: i + 1 }))}</div>
							<RemoveButton onClick={() => onChange({ k: "list", items: draft.items.filter((_, j) => j !== i) })} />
						</div>
					))}
					<div><Button size="small" icon={<AddRegular />} disabled={full} onClick={() => onChange({ k: "list", items: [...draft.items, draftOf(items)] })}>{t("form.addEntry")}</Button></div>
				</div>,
			)
		}
		case "map": {
			const values = schema.values ?? { t: "any" }
			const full = schema.max !== undefined && draft.entries.length >= schema.max
			const set = (i: number, e: { key: string, value: Draft }) => onChange({ k: "map", entries: draft.entries.map((y, j) => j === i ? e : y) })
			return group(
				<div className={styles.group} data-map="">
					{draft.entries.length === 0 ? <Caption1 className={styles.hint}>{t("form.noEntries")}</Caption1> : null}
					{draft.entries.map((e, i) => {
						const keyErr = touched ? errorsAt(errors, [...path, `#${i}`, "key"]) : []
						return (
							<div key={i} className={styles.entry} data-entry={i}>
								<div className={styles.grow} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
									<Field label={t("form.key")} required validationMessage={keyErr.length ? t(keyErr[0]!.key) : undefined} validationState={keyErr.length ? "error" : "none"}>
										<Input size="small" value={e.key} onChange={(_, d) => set(i, { ...e, key: d.value })} />
									</Field>
									{child(values, e.value, [...path, `#${i}`], (d) => set(i, { ...e, value: d }), t("form.entryValue"))}
								</div>
								<RemoveButton onClick={() => onChange({ k: "map", entries: draft.entries.filter((_, j) => j !== i) })} />
							</div>
						)
					})}
					<div><Button size="small" icon={<AddRegular />} disabled={full} onClick={() => onChange({ k: "map", entries: [...draft.entries, { key: "", value: draftOf(values) }] })}>{t("form.addEntry")}</Button></div>
				</div>,
			)
		}
		case "struct": return group(
			<div className={styles.group} data-struct="">
				{Object.entries(schema.fields ?? {}).map(([name, fs]) => {
					const on = draft.on[name] ?? !fs.opt
					const inner = child(fs, draft.fields[name] ?? draftOf(fs), [...path, name], (d) => onChange({ ...draft, fields: { ...draft.fields, [name]: d } }), fs.desc ? `${name}: ${fs.desc}` : name)
					return fs.opt ? (
						<div key={name}>
							<Checkbox checked={on} label={t("form.include", { name })} onChange={(_, d) => onChange({ ...draft, on: { ...draft.on, [name]: d.checked === true } })} />
							{on ? inner : null}
						</div>
					) : <div key={name}>{inner}</div>
				})}
			</div>,
		)
		case "tuple": return group(
			<div className={styles.group} data-tuple="">
				{(schema.elems ?? []).map((es, i) => (
					<div key={i}>{child(es, draft.elems[i] ?? draftOf(es), [...path, i], (d) => onChange({ k: "tuple", elems: (schema.elems ?? []).map((e, j) => j === i ? d : draft.elems[j] ?? draftOf(e)) }), es.desc ?? t("form.arg", { n: i + 1 }))}</div>
				))}
			</div>,
		)
		case "union": {
			const forms = schema.elems ?? []
			const current = forms[draft.form]
			return group(
				<div className={styles.group} data-union="">
					<Field label={t("form.variant")}>
						<Select value={String(draft.form)} onChange={(_, d) => onChange({ ...draft, form: Number(d.value) })}>
							{forms.map((f, i) => <option key={i} value={String(i)}>{f.desc ? `${f.desc} (${typeText(f, t)})` : typeText(f, t)}</option>)}
						</Select>
					</Field>
					{current ? child({ ...current, opt: undefined }, draft.forms[draft.form] ?? draftOf(current), path, (d) => onChange({ ...draft, forms: draft.forms.map((x, i) => i === draft.form ? d : x) }), current.desc ?? t("form.value")) : null}
				</div>,
			)
		}
	}
}

function RemoveButton({ onClick }: { onClick: () => void }) {
	const t = useText()
	return (
		<Tooltip content={t("form.removeEntry")} relationship="label">
			<Button size="small" appearance="subtle" icon={<DeleteRegular />} onClick={onClick} />
		</Tooltip>
	)
}

/** Bytes: hex to type, or a file (only in the formats of `media`), with the size. */
function BytesInput({ schema, text, onChange }: { schema: Schema, text: string, onChange: (text: string) => void }) {
	const styles = useStyles()
	const t = useText()
	const [file, setFile] = useState<string>()
	const hex = text.replace(/^hex:/, "").replace(/\s+/g, "")
	const size = /^([0-9a-fA-F]{2})*$/.test(hex) ? hex.length / 2 : undefined
	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
			<div className={styles.row}>
				<Input style={{ flexGrow: 1, minWidth: 0 }} value={text} placeholder="00ff…" onChange={(_, d) => { setFile(undefined); onChange(d.value) }} />
				<BytesFileButton media={mediaOf(schema)} onLoad={(h, name) => { setFile(name); onChange(h.replace(/^hex:/, "")) }} />
			</div>
			{size ? <Caption1 className={styles.hint}>{file ? t("form.fromFile", { name: file, size: sizeText(size) }) : sizeText(size)}</Caption1> : null}
		</div>
	)
}
