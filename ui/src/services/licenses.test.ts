import { test } from "node:test"
import assert from "node:assert/strict"
import { createLicenseService, textBlocks } from "./licenses.ts"

test("licenses: the text of the Rust part, undefined without the file and in the browser preview", async () => {
	const calls: string[] = []
	const answer = (text: string | null) => createLicenseService(async <T>(command: string) => {
		calls.push(command)
		return text as T
	})
	assert.equal(await answer("MIT").thirdParty(), "MIT")
	assert.equal(await answer(null).thirdParty(), undefined)
	assert.deepEqual(calls, ["third_party_licenses", "third_party_licenses"])
	assert.equal(await createLicenseService(undefined).thirdParty(), undefined)
})

test("licenses: blocks of a long text, nothing gets lost", () => {
	const text = Array.from({ length: 250 }, (_, i) => i % 7 ? `line ${i}` : "").join("\n")
	const blocks = textBlocks(text, 100)
	assert.deepEqual(blocks.map((b) => b.lines), [100, 100, 50])
	assert.equal(blocks.map((b) => b.text).join("\n"), text)
	assert.deepEqual(textBlocks("one", 100), [{ text: "one", lines: 1 }])
})
