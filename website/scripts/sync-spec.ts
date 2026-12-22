import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** Languages a translation `spec/SPEC.<lang>.md` may exist for; German is the original. */
export const SPEC_TRANSLATIONS = ["en", "fr", "it", "es"] as const

/** What the website needs to know about the translations, written to `<out>/spec/translations.json`. */
export type SpecTranslation = {
	/** The draft the translation was made from, e.g. "0.99". */
	from: string
	/** False once `SPEC.md` has changed since: the page then says so. */
	current: boolean
}

/**
 * The first line of a translation names the original it was made from:
 * `<!-- Translation of spec/SPEC.md, draft 0.99, git blob <sha1>. … -->`.
 */
const MARKER = /^<!--\s*Translation of spec\/SPEC\.md, draft ([\d.]+), git blob ([0-9a-f]{40})\b[^]*?-->\n/

const lf = (text: string) => text.replace(/\r\n?/g, "\n")

/** The id Git gives the file's content, so `git diff <id> HEAD:spec/SPEC.md` shows what changed since. */
const gitBlob = (text: string) => {
	const bytes = Buffer.from(text, "utf8")
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
}

const titleOf = (text: string) => text.split("\n", 1)[0]?.replace(/^#\s*/, "") ?? ""

/**
 * Copies `spec/SPEC.md` and its translations `spec/SPEC.<lang>.md` to `<out>/spec/` with LF line
 * endings, and notes for each translation whether the original changed since; returns a summary.
 */
export function syncSpec(repo: string, out: string): string {
	const original = lf(readFileSync(join(repo, "spec", "SPEC.md"), "utf8"))
	const blob = gitBlob(original)
	mkdirSync(join(out, "spec"), { recursive: true })
	writeFileSync(join(out, "spec", "SPEC.md"), original.normalize("NFC"))
	const translations: Record<string, SpecTranslation> = {}
	for (const lang of SPEC_TRANSLATIONS) {
		const file = join(repo, "spec", `SPEC.${lang}.md`)
		if (!existsSync(file)) continue
		const text = lf(readFileSync(file, "utf8"))
		const marker = MARKER.exec(text)
		if (!marker) throw new Error(`spec/SPEC.${lang}.md: the first line must name the original (<!-- Translation of spec/SPEC.md, draft …, git blob … -->)`)
		writeFileSync(join(out, "spec", `SPEC.${lang}.md`), text.slice(marker[0].length).normalize("NFC"))
		translations[lang] = { from: marker[1]!, current: marker[2] === blob }
	}
	writeFileSync(join(out, "spec", "translations.json"), `${JSON.stringify(translations, null, "\t")}\n`)
	const list = Object.entries(translations).map(([lang, t]) => `${lang} ${t.current ? "current" : `from ${t.from}, behind`}`)
	return `spec "${titleOf(original)}" (${original.split("\n").length} lines; translations: ${list.join(", ") || "none"})`
}
