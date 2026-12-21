import { test } from "node:test"
import assert from "node:assert/strict"
import { argsFromForm, formFields, formFromArgs } from "./schema-form.ts"

const schema = {
	t: "tuple", elems: [
		{ t: "str", desc: "name", max: 5 }, { t: "uint", min: 1 }, { t: "bool" }, { t: "enum", enum: ["a", 2] }, { t: "bytes" },
		{ t: "array", items: { t: "int" } }, { t: "float", opt: true }, { t: "str", opt: true },
	],
}

test("fields by type", () => {
	const f = formFields(schema)!
	assert.deepEqual(f.map((x) => x.kind), ["text", "int", "bool", "choice", "bytes", "json", "float", "text"])
	assert.equal(f[0]?.desc, "name")
	assert.equal(f[7]?.optional, true)
	assert.equal(formFields({ t: "map" }), undefined)
	assert.equal(formFields(undefined), undefined)
	assert.deepEqual(formFields({ t: "tuple", elems: [] }), [])
})

test("arguments from the form, optional fields at the end left out", () => {
	const f = formFields(schema)!
	const ok = argsFromForm(f, { 0: "Alli", 1: "3", 2: true, 3: "1", 4: "hex:AB cd", 5: "[1,2]" })
	assert.deepEqual(ok, { args: ["Alli", 3, true, 2, "hex:abcd", [1, 2]], errors: [] })
	assert.deepEqual(argsFromForm(f, { 0: "Alli", 1: "3", 3: "0", 4: "00", 5: "[]" }), { args: ["Alli", 3, false, "a", "hex:00", []], errors: [] })
	// an empty optional field before a filled one is not at the end: it is needed
	assert.deepEqual(argsFromForm(f, { 0: "Alli", 1: "3", 3: "0", 4: "00", 5: "[]", 7: "x" }).errors, [{ index: 6, key: "form.required" }])
})

test("errors name the field and the reason", () => {
	const f = formFields(schema)!
	const r = argsFromForm(f, { 0: "zu lang", 1: "0", 3: "", 4: "xyz", 5: "[1,", 6: "1.5" })
	assert.deepEqual(r.errors.map((e) => `${e.index}:${e.key}`), ["0:form.tooLong", "1:form.min", "3:form.required", "4:form.hex", "5:form.json"])
	assert.deepEqual(argsFromForm(formFields({ t: "tuple", elems: [{ t: "int" }] })!, { 0: "1.5" }).errors[0]?.key, "form.integer")
	assert.deepEqual(argsFromForm(formFields({ t: "tuple", elems: [{ t: "float" }] })!, { 0: "x" }).errors[0]?.key, "form.number")
})

test("form from arguments and back", () => {
	const f = formFields(schema)!
	const args = ["Alli", 3, true, 2, "hex:abcd", [1, 2], 0.5]
	const v = formFromArgs(f, args)
	assert.deepEqual(v, { 0: "Alli", 1: "3", 2: true, 3: "1", 4: "abcd", 5: "[1,2]", 6: "0.5" })
	assert.deepEqual(argsFromForm(f, v).args, args)
})
