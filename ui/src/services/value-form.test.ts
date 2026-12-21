import { test } from "node:test"
import assert from "node:assert/strict"
import {
	acceptOf, checkMedia, draftFrom, draftOf, errorsAt, fits, setAt, sniffMedia, valueOf, type Draft, type Schema,
} from "./value-form.ts"

const ARGS: Schema = {
	t: "tuple", elems: [
		{ t: "str", min: 1, desc: "Name" },
		{ t: "array", items: { t: "uint" }, max: 2 },
		{ t: "struct", fields: { w: { t: "uint" }, note: { t: "str", opt: true } } },
		{ t: "union", elems: [{ t: "bytes", media: "image/*" }, { t: "str" }] },
		{ t: "map", values: { t: "bool" }, opt: true },
	],
}

test("an empty form: every required value is missing, the optional end is left out", () => {
	const d = draftOf(ARGS)
	const r = valueOf(ARGS, d)
	assert.deepEqual(r.errors.map((e) => [e.path.join("."), e.key]), [["0", "form.required"], ["2.w", "form.required"], ["3", "form.required"]])
	assert.equal(d.k === "struct" ? 0 : 1, 1)
})

test("a filled form gives the value as the app sends it", () => {
	let d: Draft = draftOf(ARGS)
	d = setAt(d, [0], () => ({ k: "text", text: "Anna" }))
	d = setAt(d, [1], () => ({ k: "list", items: [{ k: "text", text: "1" }, { k: "text", text: "2" }] }))
	d = setAt(d, [2, "w"], () => ({ k: "text", text: "5" }))
	// a union: the form chosen, then its value
	d = setAt(d, [3], (u) => (u.k === "union" ? { ...u, form: 1, forms: u.forms.map((x, i) => i === 1 ? { k: "text", text: "Text" } : x) } : u))
	const r = valueOf(ARGS, d)
	assert.deepEqual(r.errors, [])
	assert.deepEqual(r.value, ["Anna", [1, 2], { w: 5 }, "Text"])
	// the optional map at the end: with an entry it is sent
	d = setAt(d, [4], () => ({ k: "map", entries: [{ key: "a", value: { k: "bool", on: true } }, { key: "a", value: { k: "bool", on: false } }] }))
	const r2 = valueOf(ARGS, d)
	assert.deepEqual(r2.errors.map((e) => [e.path.join("."), e.key]), [["4.#1.key", "form.duplicate"]])
})

test("lists: number of entries and each entry checked", () => {
	const s: Schema = { t: "array", items: { t: "uint" }, min: 1, max: 2 }
	assert.deepEqual(valueOf(s, { k: "list", items: [] }).errors.map((e) => e.key), ["form.minItems"])
	const r = valueOf(s, { k: "list", items: [{ k: "text", text: "1" }, { k: "text", text: "-1" }, { k: "text", text: "x" }] })
	assert.deepEqual(r.errors.map((e) => [e.path.join("."), e.key]), [["", "form.maxItems"], ["1", "form.min"], ["2", "form.number"]])
	assert.deepEqual(errorsAt(r.errors, [2]).map((e) => e.key), ["form.number"])
	assert.equal((draftOf(s) as { items: Draft[] }).items.length, 1)
})

test("from a value back to the form (JSON view), the union form by its type", () => {
	const v = ["Anna", [3], { w: 1, note: "n" }, "hex:00ff", { x: true }]
	const d = draftFrom(ARGS, v)
	assert.deepEqual(valueOf(ARGS, d).value, v)
	const u = d.k === "tuple" ? d.elems[3] : undefined
	assert.equal(u?.k === "union" ? u.form : -1, 0)
	assert.equal(fits({ t: "str" }, "hex:00"), false)
	assert.equal(fits({ t: "union", elems: [{ t: "null" }, { t: "uint" }] }, 3), true)
})

test("file formats: by the first bytes, else type or name", () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
	const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0])
	assert.equal(sniffMedia(png), "image/png")
	assert.equal(sniffMedia(zip), "application/zip")
	assert.deepEqual(checkMedia(["image/*"], { name: "a.png", head: png }), { ok: true, found: "image/png" })
	// a zip named .png is not an image
	assert.deepEqual(checkMedia(["image/*"], { name: "a.png", head: zip }), { ok: false, found: "application/zip" })
	assert.deepEqual(checkMedia(["text/csv"], { name: "liste.csv", head: new Uint8Array([0x61]) }), { ok: true, found: "text/csv" })
	assert.deepEqual(checkMedia(["image/png"], { name: "x", head: new Uint8Array([1]) }), { ok: false, found: undefined })
	assert.deepEqual(checkMedia([], { name: "x", head: new Uint8Array() }), { ok: true })
	assert.equal(acceptOf(["application/zip"]), "application/zip,.zip")
	assert.equal(acceptOf([]), undefined)
})
