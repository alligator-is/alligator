/**
 * Translations of the API reference (`translations/api/<lang>/<code>.json`): each file maps the
 * `docKey` of an English comment to its translation. Reads `.generated/api.json`, so run
 * `npm run sync` first.
 *
 *   node scripts/api-i18n.ts status              how much of each library is translated
 *   node scripts/api-i18n.ts todo <lang> <code>  the comments still to translate, as JSON on stdout
 *   node scripts/api-i18n.ts check               every translation: key still used, code and
 *                                                references unchanged (exit 1 on errors)
 *   node scripts/api-i18n.ts prune               removes translations of comments that are gone
 *   node scripts/api-i18n.ts merge               folds part files (`<code>-01.json` …) into `<code>.json`
 *
 * Translators may write a library in parts (`translations/api/de/go-01.json`); the site reads
 * every file of a language, and `merge` makes one file per library of them again.
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ApiLibrary } from "./api-source.ts"
import { docKey, translationFile } from "./api-key.ts"

const LANGS = ["de", "fr", "it", "es"]

const libraries = (JSON.parse(readFileSync(".generated/api.json", "utf8")) as { libraries: ApiLibrary[] }).libraries

/** The English comments of a library by key, in the order of the site. */
function comments(library: ApiLibrary): Map<string, string> {
	const out = new Map<string, string>()
	for (const doc of [library.doc, ...library.modules.flatMap((m) => [m.doc, ...m.items.map((i) => i.doc)])]) {
		if (doc.trim()) out.set(docKey(doc), doc)
	}
	return out
}

/** The part files of a library besides `<code>.json`. */
function parts(lang: string, code: string): string[] {
	const dir = dirname(translationFile(lang, code))
	return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(`${code}-`) && f.endsWith(".json")).sort().map((f) => join(dir, f)) : []
}

/** Files that are not valid JSON; `check` reports them, the other commands skip them. */
const broken: string[] = []

function load(lang: string, code: string): Record<string, string> {
	const files = [translationFile(lang, code), ...parts(lang, code)].filter((f) => existsSync(f))
	const read = (f: string): Record<string, string> => {
		try {
			return JSON.parse(readFileSync(f, "utf8")) as Record<string, string>
		} catch (e) {
			broken.push(`${f}: not valid JSON (${(e as Error).message})`)
			return {}
		}
	}
	return Object.assign({}, ...files.map(read))
}

/** Writes all translations of a library into `<code>.json`, in the order of the site, and removes the parts. */
function save(lang: string, code: string, entries: Record<string, string>, order: string[]) {
	const sorted = Object.fromEntries(order.filter((k) => k in entries).map((k) => [k, entries[k]!]))
	writeFileSync(translationFile(lang, code), `${JSON.stringify(sorted, null, "\t")}\n`)
	for (const part of parts(lang, code)) rmSync(part)
}

/** What must come through a translation unchanged: code, `SPEC 8.7`, links and their targets. */
function fixed(text: string): string[] {
	const parts = [
		...text.matchAll(/```[\s\S]*?```/g),
		...text.replace(/```[\s\S]*?```/g, "").matchAll(/`[^`]+`/g),
		...text.matchAll(/\bSPEC \d+(?:\.\d+)*/g),
		...text.matchAll(/\]\(([^)]*)\)/g),
	].map((m) => m[0].replace(/\s+/g, " "))
	return parts.sort()
}

const [command, ...args] = process.argv.slice(2)

if (command === "status") {
	for (const library of libraries) {
		const all = comments(library)
		const row = LANGS.map((lang) => {
			const t = load(lang, library.id)
			const done = [...all.keys()].filter((k) => k in t).length
			return `${lang} ${done}/${all.size}`
		})
		console.log(`${library.name}: ${row.join(", ")}`)
	}
} else if (command === "todo") {
	const [lang, code] = args
	const library = libraries.find((l) => l.id === code)
	if (!lang || !LANGS.includes(lang) || !library) {
		console.error(`usage: todo <${LANGS.join("|")}> <${libraries.map((l) => l.id).join("|")}>`)
		process.exit(2)
	}
	const t = load(lang, library.id)
	console.log(JSON.stringify(Object.fromEntries([...comments(library)].filter(([k]) => !(k in t))), null, "\t"))
} else if (command === "merge") {
	for (const lang of LANGS) {
		for (const library of libraries) {
			const t = load(lang, library.id)
			if (Object.keys(t).length) save(lang, library.id, t, [...comments(library).keys(), ...Object.keys(t)])
		}
	}
} else if (command === "check" || command === "prune") {
	let errors = 0
	for (const lang of LANGS) {
		for (const library of libraries) {
			const file = translationFile(lang, library.id)
			if (!existsSync(file) && !parts(lang, library.id).length) continue
			const all = comments(library)
			const t = load(lang, library.id)
			const kept: Record<string, string> = {}
			for (const [key, text] of Object.entries(t)) {
				const english = all.get(key)
				if (!english) {
					if (command === "check") console.log(`${file}: ${key} is not a comment of ${library.name} any more (prune removes it)`)
					continue
				}
				kept[key] = text
				const want = fixed(english).join("\n")
				if (command === "check" && fixed(text).join("\n") !== want) {
					errors++
					console.log(`${file}: ${key} changes code, a SPEC reference or a link\n  en: ${english.slice(0, 160).replace(/\n/g, " ")}\n  ${lang}: ${text.slice(0, 160).replace(/\n/g, " ")}`)
				}
			}
			if (command === "prune") save(lang, library.id, kept, [...all.keys()])
		}
	}
	if (command === "check") {
		for (const b of broken) console.log(b)
		errors += broken.length
		console.log(errors ? `${errors} translations to fix` : "translations ok")
		process.exit(errors ? 1 : 0)
	}
} else {
	console.error("usage: node scripts/api-i18n.ts status | todo <lang> <code> | check | prune | merge")
	process.exit(2)
}
