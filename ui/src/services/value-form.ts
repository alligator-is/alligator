/**
 * Forms from schemas of `$describe` (SPEC 7.2, step 5.7): arguments, items of input streams, any
 * value. Recursive: lists and maps as entries to add and remove, structs as fields (optional ones
 * switched on or off), tuples, and for a `union` the form chosen first. A draft is what the form
 * holds; `valueOf` turns it into the value the app sends (bytes as `hex:…`), with every mistake and
 * where it is. `media` on bytes says which file formats fit (checked when a file is chosen).
 */

/** A schema as `$describe` delivers it (SPEC 7.2). */
export type Schema = {
	t?: string, opt?: boolean, min?: number, max?: number, items?: Schema, fields?: Record<string, Schema>, values?: Schema,
	elems?: Schema[], enum?: unknown[], desc?: string, media?: string | string[],
}

/** How a value is entered. */
export type EditKind = "text" | "int" | "float" | "bool" | "choice" | "bytes" | "null" | "json" | "list" | "map" | "struct" | "tuple" | "union"

/** What the form holds for a value. */
export type Draft =
	| { k: "text", text: string }
	| { k: "bool", on: boolean }
	| { k: "choice", index: number }
	| { k: "null" }
	| { k: "list", items: Draft[] }
	| { k: "map", entries: { key: string, value: Draft }[] }
	| { k: "struct", fields: Record<string, Draft>, on: Record<string, boolean> }
	| { k: "tuple", elems: Draft[] }
	| { k: "union", form: number, forms: Draft[] }

export type Path = (string | number)[]
/** A mistake in the form: where, and the text key with its values. */
export type FormError = { path: Path, key: string, params?: Record<string, string | number> }

const ANY: Schema = { t: "any" }

export function editKind(s: Schema): EditKind {
	if (s.t === "union" && s.elems?.length) return "union"
	if (Array.isArray(s.enum) && s.enum.length > 0) return "choice"
	switch (s.t) {
		case "str": case "peer-id": return "text"
		case "int": case "uint": return "int"
		case "float": return "float"
		case "bool": return "bool"
		case "bytes": return "bytes"
		case "null": return "null"
		case "array": return "list"
		case "map": return "map"
		case "struct": return "struct"
		case "tuple": return "tuple"
		default: return "json"
	}
}

/** The empty draft of a schema. */
export function draftOf(s: Schema): Draft {
	switch (editKind(s)) {
		case "bool": return { k: "bool", on: false }
		case "choice": return { k: "choice", index: -1 }
		case "null": return { k: "null" }
		case "list": return { k: "list", items: Array.from({ length: Math.max(0, s.min ?? 0) }, () => draftOf(s.items ?? ANY)) }
		case "map": return { k: "map", entries: [] }
		case "struct": {
			const f = s.fields ?? {}
			return { k: "struct", fields: Object.fromEntries(Object.entries(f).map(([n, x]) => [n, draftOf(x)])), on: Object.fromEntries(Object.entries(f).map(([n, x]) => [n, x.opt !== true])) }
		}
		case "tuple": return { k: "tuple", elems: (s.elems ?? []).map(draftOf) }
		case "union": return { k: "union", form: 0, forms: (s.elems ?? []).map(draftOf) }
		default: return { k: "text", text: "" }
	}
}

/** Whether a draft holds nothing yet (an optional element at the end of a tuple is then left out; empty lists and maps too). */
export function isEmptyDraft(d: Draft): boolean {
	switch (d.k) {
		case "text": return d.text.trim() === ""
		case "choice": return d.index < 0
		case "list": return d.items.length === 0
		case "map": return d.entries.length === 0
		case "struct": return Object.entries(d.fields).every(([n, x]) => !d.on[n] || isEmptyDraft(x))
		case "tuple": return d.elems.every(isEmptyDraft)
		case "union": return d.forms[d.form] === undefined || isEmptyDraft(d.forms[d.form]!)
		default: return false
	}
}

const err = (path: Path, key: string, params?: Record<string, string | number>): FormError => ({ path, key, params })

/** One simple value from its text, or the mistake. */
function scalar(s: Schema, kind: EditKind, text: string, path: Path): { value?: unknown, errors: FormError[] } {
	if (text.trim() === "") return { errors: [err(path, "form.required")] }
	switch (kind) {
		case "text": {
			const n = new TextEncoder().encode(text).length
			if (s.min !== undefined && n < s.min) return { errors: [err(path, "form.tooShort", { min: s.min })] }
			if (s.max !== undefined && n > s.max) return { errors: [err(path, "form.tooLong", { max: s.max })] }
			return { value: text, errors: [] }
		}
		case "int": case "float": {
			const n = Number(text.trim())
			if (!Number.isFinite(n)) return { errors: [err(path, "form.number")] }
			if (kind === "int" && !Number.isInteger(n)) return { errors: [err(path, "form.integer")] }
			if (s.t === "uint" && n < 0) return { errors: [err(path, "form.min", { min: 0 })] }
			if (s.min !== undefined && n < s.min) return { errors: [err(path, "form.min", { min: s.min })] }
			if (s.max !== undefined && n > s.max) return { errors: [err(path, "form.max", { max: s.max })] }
			return { value: n, errors: [] }
		}
		case "bytes": {
			const hex = text.trim().replace(/^hex:/, "").replace(/\s+/g, "")
			if (!/^([0-9a-fA-F]{2})*$/.test(hex)) return { errors: [err(path, "form.hex")] }
			const n = hex.length / 2
			if (s.min !== undefined && n < s.min) return { errors: [err(path, "form.tooShort", { min: s.min })] }
			if (s.max !== undefined && n > s.max) return { errors: [err(path, "form.tooLong", { max: s.max })] }
			return { value: "hex:" + hex.toLowerCase(), errors: [] }
		}
		default:
			try {
				return { value: JSON.parse(text), errors: [] }
			} catch {
				return { errors: [err(path, "form.json")] }
			}
	}
}

function count(s: Schema, n: number, path: Path): FormError[] {
	if (s.min !== undefined && n < s.min) return [err(path, "form.minItems", { min: s.min })]
	if (s.max !== undefined && n > s.max) return [err(path, "form.maxItems", { max: s.max })]
	return []
}

/** The value of a draft, with all mistakes (paths as in the draft: list index, map `#i`, field name). */
export function valueOf(s: Schema, d: Draft, path: Path = []): { value?: unknown, errors: FormError[] } {
	const kind = editKind(s)
	switch (d.k) {
		case "text": return scalar(s, kind, d.text, path)
		case "bool": return { value: d.on, errors: [] }
		case "null": return { value: null, errors: [] }
		case "choice": {
			const list = s.enum ?? []
			return d.index >= 0 && d.index < list.length ? { value: list[d.index], errors: [] } : { errors: [err(path, "form.choose")] }
		}
		case "list": {
			const out = d.items.map((x, i) => valueOf(s.items ?? ANY, x, [...path, i]))
			return { value: out.map((r) => r.value), errors: [...count(s, d.items.length, path), ...out.flatMap((r) => r.errors)] }
		}
		case "map": {
			const errors: FormError[] = [...count(s, d.entries.length, path)]
			const value: Record<string, unknown> = {}
			d.entries.forEach((e, i) => {
				const key = e.key.trim()
				if (!key) errors.push(err([...path, `#${i}`, "key"], "form.required"))
				else if (key in value) errors.push(err([...path, `#${i}`, "key"], "form.duplicate"))
				const r = valueOf(s.values ?? ANY, e.value, [...path, `#${i}`])
				errors.push(...r.errors)
				if (key) value[key] = r.value
			})
			return { value, errors }
		}
		case "struct": {
			const errors: FormError[] = []
			const value: Record<string, unknown> = {}
			for (const [name, fs] of Object.entries(s.fields ?? {})) {
				if (!d.on[name]) continue
				const r = valueOf(fs, d.fields[name] ?? draftOf(fs), [...path, name])
				errors.push(...r.errors)
				value[name] = r.value
			}
			return { value, errors }
		}
		case "tuple": {
			const elems = s.elems ?? []
			let last = elems.length
			while (last > 0 && elems[last - 1]!.opt && isEmptyDraft(d.elems[last - 1] ?? draftOf(elems[last - 1]!))) last--
			const out = elems.slice(0, last).map((e, i) => valueOf(e, d.elems[i] ?? draftOf(e), [...path, i]))
			return { value: out.map((r) => r.value), errors: out.flatMap((r) => r.errors) }
		}
		case "union": {
			const form = (s.elems ?? [])[d.form]
			if (!form) return { errors: [err(path, "form.choose")] }
			return valueOf(form, d.forms[d.form] ?? draftOf(form), path)
		}
	}
}

/** Roughly whether a value has the type of a schema (to pick the form of a union). */
export function fits(s: Schema, v: unknown): boolean {
	if (Array.isArray(s.enum) && s.enum.length) return s.enum.some((x) => JSON.stringify(x) === JSON.stringify(v))
	switch (s.t) {
		case "str": case "peer-id": return typeof v === "string" && !/^hex:/.test(v)
		case "bytes": return typeof v === "string" && /^hex:([0-9a-f]{2})*$/i.test(v)
		case "int": case "uint": return typeof v === "number" && Number.isInteger(v) && (s.t === "int" || v >= 0)
		case "float": return typeof v === "number"
		case "bool": return typeof v === "boolean"
		case "null": return v === null
		case "array": case "tuple": return Array.isArray(v)
		case "map": case "struct": return v !== null && typeof v === "object" && !Array.isArray(v)
		case "union": return (s.elems ?? []).some((e) => fits(e, v))
		case "any": return true
		default: return false
	}
}

/** A draft from a value (JSON view to form, a remembered value); what doesn't fit stays empty. */
export function draftFrom(s: Schema, v: unknown): Draft {
	const kind = editKind(s)
	if (v === undefined) return draftOf(s)
	switch (kind) {
		case "text": return { k: "text", text: typeof v === "string" ? v : "" }
		case "int": case "float": return { k: "text", text: typeof v === "number" ? String(v) : "" }
		case "bytes": return { k: "text", text: typeof v === "string" ? v.replace(/^hex:/, "") : "" }
		case "json": return { k: "text", text: JSON.stringify(v) }
		case "bool": return { k: "bool", on: v === true }
		case "null": return { k: "null" }
		case "choice": return { k: "choice", index: (s.enum ?? []).findIndex((x) => JSON.stringify(x) === JSON.stringify(v)) }
		case "list": return Array.isArray(v) ? { k: "list", items: v.map((x) => draftFrom(s.items ?? ANY, x)) } : draftOf(s)
		case "map": return v && typeof v === "object" && !Array.isArray(v)
			? { k: "map", entries: Object.entries(v).map(([key, x]) => ({ key, value: draftFrom(s.values ?? ANY, x) })) }
			: draftOf(s)
		case "struct": {
			const o = v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}
			const f = s.fields ?? {}
			return {
				k: "struct",
				fields: Object.fromEntries(Object.entries(f).map(([n, x]) => [n, draftFrom(x, o[n])])),
				on: Object.fromEntries(Object.entries(f).map(([n, x]) => [n, n in o || x.opt !== true])),
			}
		}
		case "tuple": {
			const a = Array.isArray(v) ? v : []
			return { k: "tuple", elems: (s.elems ?? []).map((e, i) => draftFrom(e, a[i])) }
		}
		case "union": {
			const elems = s.elems ?? []
			const form = Math.max(0, elems.findIndex((e) => fits(e, v)))
			return { k: "union", form, forms: elems.map((e, i) => i === form ? draftFrom(e, v) : draftOf(e)) }
		}
	}
}

/** Changes the draft at a path (index into lists and tuples, `#i` into maps, field names); a union is changed as a whole. */
export function setAt(d: Draft, path: Path, f: (d: Draft) => Draft): Draft {
	if (path.length === 0) return f(d)
	const [head, ...rest] = path
	switch (d.k) {
		case "list": return { ...d, items: d.items.map((x, i) => i === head ? setAt(x, rest, f) : x) }
		case "tuple": return { ...d, elems: d.elems.map((x, i) => i === head ? setAt(x, rest, f) : x) }
		case "map": {
			const i = Number(String(head).slice(1))
			return { ...d, entries: d.entries.map((e, j) => j === i ? { ...e, value: setAt(e.value, rest, f) } : e) }
		}
		case "struct": return { ...d, fields: { ...d.fields, [head!]: setAt(d.fields[head as string]!, rest, f) } }
		default: return d
	}
}

/** Mistakes exactly at a path (shown at that field). */
export function errorsAt(errors: FormError[], path: Path): FormError[] {
	const p = JSON.stringify(path)
	return errors.filter((e) => JSON.stringify(e.path) === p)
}

// ---------------------------------------------------------------------------------------------
// File formats (`media`, SPEC 0.62)

/** The media types a bytes schema accepts; empty: any. */
export function mediaOf(s: Schema | undefined): string[] {
	const m = s?.media
	return m === undefined ? [] : typeof m === "string" ? [m] : m
}

const EXT: Record<string, string> = {
	png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
	pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", json: "application/json", wasm: "application/wasm",
	txt: "text/plain", csv: "text/csv", md: "text/markdown", html: "text/html",
	mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", mp4: "video/mp4", webm: "video/webm",
}

/** The media type of a file name by its extension. */
export function mediaOfName(name: string): string | undefined {
	const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase()
	return ext ? EXT[ext] : undefined
}

/** The media type from the first bytes of a file (formats with a clear signature). */
export function sniffMedia(head: Uint8Array): string | undefined {
	const at = (sig: number[], from = 0) => sig.every((b, i) => head[from + i] === b)
	const ascii = (s: string, from = 0) => at([...s].map((c) => c.charCodeAt(0)), from)
	if (at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png"
	if (at([0xff, 0xd8, 0xff])) return "image/jpeg"
	if (ascii("GIF87a") || ascii("GIF89a")) return "image/gif"
	if (ascii("RIFF") && ascii("WEBP", 8)) return "image/webp"
	if (ascii("RIFF") && ascii("WAVE", 8)) return "audio/wav"
	if (ascii("%PDF-")) return "application/pdf"
	if (at([0x50, 0x4b, 0x03, 0x04]) || at([0x50, 0x4b, 0x05, 0x06])) return "application/zip"
	if (at([0x1f, 0x8b])) return "application/gzip"
	if (at([0x00, 0x61, 0x73, 0x6d])) return "application/wasm"
	if (ascii("OggS")) return "audio/ogg"
	if (ascii("ftyp", 4)) return "video/mp4"
	return undefined
}

/** Whether a media type fits a pattern (`*\/*`, `image/*`, `image/png`). */
export function mediaMatches(pattern: string, type: string): boolean {
	const [pa, pb] = pattern.toLowerCase().split("/")
	const [ta, tb] = type.toLowerCase().split("/")
	return (pa === "*" || pa === ta) && (pb === "*" || pb === tb)
}

/**
 * Whether a file has one of the formats: by its first bytes if they say it, else by the type the
 * system gives or its name. `found` is what the file seems to be.
 */
export function checkMedia(media: string[], file: { name: string, head: Uint8Array, type?: string }): { ok: boolean, found?: string } {
	if (media.length === 0) return { ok: true }
	const found = sniffMedia(file.head) ?? (file.type || undefined) ?? mediaOfName(file.name)
	return { ok: found !== undefined && media.some((m) => mediaMatches(m, found)), found }
}

/** The `accept` of a file input for media types (types and their extensions). */
export function acceptOf(media: string[]): string | undefined {
	if (media.length === 0) return undefined
	const exts = Object.entries(EXT).filter(([, t]) => media.some((m) => mediaMatches(m, t))).map(([e]) => "." + e)
	return [...media, ...exts].join(",")
}
