import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { docKey } from "@/scripts/api-key"

/** The comments of the API reference in one language, by `docKey` of the English text. */
const cache = new Map<string, Map<string, string>>()

function translations(lang: string): Map<string, string> {
	let map = cache.get(lang)
	if (map) return map
	map = new Map()
	const dir = join(process.cwd(), "translations", "api", lang)
	if (lang !== "en" && existsSync(dir)) {
		for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
			const entries = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, string>
			for (const [key, text] of Object.entries(entries)) map.set(key, text)
		}
	}
	cache.set(lang, map)
	return map
}

/** A comment as the site shows it in `lang`: the translation, or the English text if there is none for this text. */
export type ApiText = { text: string; lang: string; translated: boolean }

export function apiText(doc: string, lang: string): ApiText {
	if (lang === "en" || !doc.trim()) return { text: doc, lang: "en", translated: lang === "en" }
	const text = translations(lang).get(docKey(doc))
	return text ? { text, lang, translated: true } : { text: doc, lang: "en", translated: false }
}
