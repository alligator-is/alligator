/**
 * Forms from the argument schema of `$describe` (SPEC 7.2, PLANUNG 61, step 5.7): one field per element
 * of the `args` tuple, by type; what has no simple field (lists, maps, structs, `any`) is entered as JSON.
 * The values give the argument list as the app sends it (bytes as `hex:…`).
 */

/** A schema as `$describe` delivers it (SPEC 7.2). */
export type Schema = {
	t?: string, opt?: boolean, min?: number, max?: number, items?: Schema, fields?: Record<string, Schema>, values?: Schema,
	elems?: Schema[], enum?: unknown[], desc?: string,
}

/** How a field is entered. */
export type FieldKind = "text" | "int" | "float" | "bool" | "choice" | "bytes" | "null" | "json"

/** A field of the form: element `index` of the argument tuple. */
export type FormField = { index: number, kind: FieldKind, type: string, optional: boolean, desc?: string, min?: number, max?: number, choices?: unknown[] }

/** A value as the form keeps it: text, or a switch. */
export type FieldValue = string | boolean

/** A field that can't be turned into an argument, with the text key of the reason. */
export type FieldError = { index: number, key: string, params?: Record<string, string | number> }

const kindOf = (s: Schema): FieldKind => {
	if (Array.isArray(s.enum) && s.enum.length > 0) return "choice"
	switch (s.t) {
		case "str": case "peer-id": return "text"
		case "int": case "uint": return "int"
		case "float": return "float"
		case "bool": return "bool"
		case "bytes": return "bytes"
		case "null": return "null"
		default: return "json"
	}
}

/** The fields for an `args` schema; undefined if it is not a tuple (then only JSON). */
export function formFields(args: unknown): FormField[] | undefined {
	const s = args as Schema | undefined
	if (!s || typeof s !== "object" || s.t !== "tuple" || !Array.isArray(s.elems)) return undefined
	return s.elems.map((e, index) => ({
		index, kind: kindOf(e), type: e.t ?? "?", optional: e.opt === true, desc: e.desc, min: e.min, max: e.max,
		choices: Array.isArray(e.enum) ? e.enum : undefined,
	}))
}

/** The empty value of a field. */
export function emptyValue(field: FormField): FieldValue {
	return field.kind === "bool" ? false : field.kind === "choice" ? "" : ""
}

const isEmpty = (field: FormField, v: FieldValue | undefined) => field.kind !== "bool" && (v === undefined || v === "")

/** One value as an argument, or the reason it isn't one. */
function argOf(field: FormField, v: FieldValue | undefined): { ok: unknown } | { key: string, params?: Record<string, string | number> } {
	const text = typeof v === "string" ? v : ""
	switch (field.kind) {
		case "text": {
			const bytes = new TextEncoder().encode(text).length
			if (field.min !== undefined && bytes < field.min) return { key: "form.tooShort", params: { min: field.min } }
			if (field.max !== undefined && bytes > field.max) return { key: "form.tooLong", params: { max: field.max } }
			return { ok: text }
		}
		case "int": case "float": {
			const n = Number(text.trim())
			if (!text.trim() || !Number.isFinite(n)) return { key: "form.number" }
			if (field.kind === "int" && !Number.isInteger(n)) return { key: "form.integer" }
			if (field.type === "uint" && n < 0) return { key: "form.min", params: { min: 0 } }
			if (field.min !== undefined && n < field.min) return { key: "form.min", params: { min: field.min } }
			if (field.max !== undefined && n > field.max) return { key: "form.max", params: { max: field.max } }
			return { ok: n }
		}
		case "bool": return { ok: v === true }
		case "null": return { ok: null }
		case "choice": {
			const i = Number(text)
			if (text === "" || !Number.isInteger(i) || !field.choices || i < 0 || i >= field.choices.length) return { key: "form.choose" }
			return { ok: field.choices[i] }
		}
		case "bytes": {
			const hex = text.trim().replace(/^hex:/, "").replace(/\s+/g, "")
			if (!/^([0-9a-fA-F]{2})*$/.test(hex)) return { key: "form.hex" }
			return { ok: "hex:" + hex.toLowerCase() }
		}
		case "json":
			try {
				return { ok: JSON.parse(text) }
			} catch {
				return { key: "form.json" }
			}
	}
}

/**
 * The argument list from the form's values. Empty optional fields at the end are left out (SPEC 7.2: in a
 * tuple `opt` only at the end); every other empty field is an error.
 */
export function argsFromForm(fields: FormField[], values: Record<number, FieldValue>): { args: unknown[], errors: FieldError[] } {
	let last = fields.length
	while (last > 0 && fields[last - 1]!.optional && isEmpty(fields[last - 1]!, values[last - 1])) last--
	const args: unknown[] = []
	const errors: FieldError[] = []
	for (const field of fields.slice(0, last)) {
		const v = values[field.index]
		if (isEmpty(field, v) && field.kind !== "null") {
			errors.push({ index: field.index, key: "form.required" })
			continue
		}
		const r = argOf(field, v)
		if ("ok" in r) args.push(r.ok)
		else errors.push({ index: field.index, ...r })
	}
	return { args, errors }
}

/** The form's values from an argument list (when switching from JSON to the form); what doesn't fit stays empty. */
export function formFromArgs(fields: FormField[], args: unknown[]): Record<number, FieldValue> {
	const out: Record<number, FieldValue> = {}
	for (const field of fields) {
		const a = args[field.index]
		if (a === undefined) continue
		switch (field.kind) {
			case "bool": out[field.index] = a === true; break
			case "text": out[field.index] = typeof a === "string" ? a : ""; break
			case "int": case "float": out[field.index] = typeof a === "number" ? String(a) : ""; break
			case "choice": {
				const i = (field.choices ?? []).findIndex((c) => JSON.stringify(c) === JSON.stringify(a))
				out[field.index] = i >= 0 ? String(i) : ""
				break
			}
			case "bytes": out[field.index] = typeof a === "string" ? a.replace(/^hex:/, "") : ""; break
			case "null": break
			case "json": out[field.index] = JSON.stringify(a); break
		}
	}
	return out
}
