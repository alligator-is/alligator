import { readFileSync } from "node:fs"
import { join } from "node:path"

/** A guide of the app's help: per step the workspace it leads to, if any (`ui/src/services/help.ts`). */
export type Guide = { id: string; steps: (string | null)[]; related: string[] }

export type Help = {
	langs: string[]
	guides: Guide[]
	terms: string[]
	/** Per language the texts `help.*` and `workspace.*` of the app. */
	texts: Record<string, Record<string, string>>
}

const FILE = join(process.cwd(), ".generated", "help.json")

let cached: Help | undefined

/** The help of the desktop app, as `scripts/sync.ts` copied it. */
export function loadHelp(): Help {
	cached ??= JSON.parse(readFileSync(FILE, "utf8")) as Help
	return cached
}

/** A text of the app in `lang`; missing texts fall back to English, like in the app. */
export function helpText(lang: string, key: string): string {
	const { texts } = loadHelp()
	return texts[lang]?.[key] ?? texts.en?.[key] ?? key
}

export function findGuide(id: string): Guide | undefined {
	return loadHelp().guides.find((g) => g.id === id)
}

/** The texts of a guide that search looks at: title, intro, steps, tip. */
export function guideTexts(lang: string, g: Guide): string[] {
	const t = (k: string) => helpText(lang, `help.${g.id}.${k}`)
	return [t("title"), t("intro"), ...g.steps.map((_, i) => t(String(i + 1))), t("tip")]
}
