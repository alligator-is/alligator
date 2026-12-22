import { test } from "node:test"
import assert from "node:assert/strict"
import { findGuides, GUIDES, TERMS } from "./help.ts"
import { TEXTS } from "../texts.ts"

test("help: every guide and term has its texts in every language", () => {
	for (const lang of Object.keys(TEXTS) as (keyof typeof TEXTS)[]) {
		const has = (k: string) => typeof (TEXTS[lang] as Record<string, string>)[k] === "string"
		for (const g of GUIDES) {
			for (const k of ["title", "intro", "tip", ...g.steps.map((_, i) => String(i + 1))]) assert.ok(has(`help.${g.id}.${k}`), `${lang} help.${g.id}.${k}`)
			assert.ok(!has(`help.${g.id}.${g.steps.length + 1}`), `${lang} help.${g.id}: more steps in texts than in GUIDES`)
			for (const r of g.related) assert.ok(GUIDES.some((x) => x.id === r), `related ${r}`)
		}
		for (const t of TERMS) assert.ok(has(`help.term.${t}`) && has(`help.term.${t}.text`), `${lang} term ${t}`)
	}
})

test("help: search finds by any text, title hits first, accents ignored", () => {
	const de = TEXTS.de as Record<string, string>
	const text = (k: string) => de[k] ?? ""
	assert.equal(findGuides(GUIDES, "", text).length, GUIDES.length)
	const groups = findGuides(GUIDES, "gruppe", text)
	assert.equal(groups[0]!.id, "groups")
	assert.ok(groups.some((g) => g.id === "invite"))
	assert.deepEqual(findGuides(GUIDES, "GRUPPEN anlegen", text).map((g) => g.id), ["groups"])
	assert.ok(findGuides(GUIDES, "uberall", text).some((g) => g.id === "groups"))
	assert.deepEqual(findGuides(GUIDES, "xyzzy", text), [])
})
