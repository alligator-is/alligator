import { test } from "node:test"
import assert from "node:assert/strict"
import { mergeGroups, parseRight, rightSuggestions, rightText, splitRights, validGroupName } from "./admin-forms.ts"

test("groups: typed rights", () => {
	assert.deepEqual(parseRight("chat.*"), { kind: "prefix", value: "chat." })
	assert.deepEqual(parseRight(" admin. "), { kind: "prefix", value: "admin." })
	assert.deepEqual(parseRight("hello"), { kind: "method", value: "hello" })
	assert.equal(parseRight(""), undefined)
	assert.equal(parseRight("a b"), undefined)
	assert.equal(parseRight("*"), undefined)
	assert.equal(parseRight("ch*t"), undefined)
	assert.equal(rightText({ kind: "prefix", value: "chat." }), "chat.*")
})

test("groups: suggestions while typing", () => {
	const methods = ["chat.send", "chat.read", "hello", "admin.status", "$describe"]
	const all = rightSuggestions(methods, "", [], 50).map(rightText)
	assert.ok(all.includes("chat.*") && all.includes("admin.*") && all.includes("hello"))
	assert.ok(!all.some((s) => s.startsWith("$")))
	assert.deepEqual(rightSuggestions(methods, "ch", [], 50).map(rightText), ["chat.*", "chat.read", "chat.send", "ch"])
	// already chosen ones are left out
	assert.deepEqual(rightSuggestions(methods, "chat.", [{ kind: "prefix", value: "chat." }], 50).map(rightText), ["chat.read", "chat.send"])
	// matches in the middle after those at the start
	assert.deepEqual(rightSuggestions(methods, "read", [], 50).map(rightText), ["chat.read", "read"])
	// what was typed comes last when it is new
	assert.deepEqual(rightSuggestions(methods, "files.*", [], 50).map(rightText), ["files.*"])
	assert.deepEqual(rightSuggestions(methods, "admin.", [], 3).map(rightText), ["admin.*", "admin.status"])
})

test("groups: rights apart and names", () => {
	assert.deepEqual(splitRights([{ kind: "method", value: "hello" }, { kind: "prefix", value: "admin." }]), { rights: ["hello"], prefixes: ["admin."] })
	assert.ok(validGroupName("verwalten"))
	assert.ok(validGroupName("zone:eu"))
	assert.ok(!validGroupName("zwei wörter"))
	assert.ok(!validGroupName(""))
})

test("groups: one list for the network, missing and different ones marked", () => {
	const g = (name: string, rights: string[], prefixes: string[] = []) => ({ name, rights, prefixes })
	const merged = mergeGroups({
		1: [g("verwalten", [], ["admin."]), g("lesen", ["a", "b"])],
		2: [g("verwalten", [], ["admin."]), g("lesen", ["b", "a"])],
		3: [g("verwalten", ["x"], [])],
	})
	assert.deepEqual(merged.map((m) => m.name), ["lesen", "verwalten"])
	assert.deepEqual(merged[0], { name: "lesen", rights: ["a", "b"], prefixes: [], on: [1, 2], missing: [3], differs: [] })
	assert.deepEqual(merged[1], { name: "verwalten", rights: [], prefixes: ["admin."], on: [1, 2, 3], missing: [], differs: [3] })
	assert.deepEqual(mergeGroups({}), [])
})
