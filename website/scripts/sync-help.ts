import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

/** The languages the site knows, in the order it shows them; only those with a texts file are used. */
const ORDER = ["de", "en", "fr", "it", "es"]

/** Keys the help pages use: the guides and terms, and the names of the app's workspaces. */
const wanted = (key: string) => key.startsWith("help.") || key.startsWith("workspace.")

type Guide = { id: string; steps: (string | undefined)[]; related: string[] }

const load = async (file: string) => import(pathToFileURL(file).href) as Promise<Record<string, unknown>>

/** The first exported object of a texts file (`export const DE = { … }`). */
function textsOf(mod: Record<string, unknown>, file: string): Record<string, string> {
	const value = Object.values(mod).find((v) => v && typeof v === "object")
	if (!value) throw new Error(`no texts exported by ${file}`)
	return value as Record<string, string>
}

function pick(texts: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.keys(texts).filter(wanted).sort().map((k) => [k, texts[k]!]))
}

/**
 * Reads the guides (`ui/src/services/help.ts`) and the texts of each language
 * (`ui/src/texts/<lang>.ts`) and writes `<out>/help.json`; returns a summary.
 */
export async function syncHelp(repo: string, out: string): Promise<string> {
	const ui = join(repo, "ui", "src")
	const help = await load(join(ui, "services", "help.ts"))
	const guides = (help.GUIDES as Guide[]).map((g) => ({ id: g.id, steps: g.steps.map((s) => s ?? null), related: g.related }))
	const terms = help.TERMS as string[]
	const langs = ORDER.filter((lang) => existsSync(join(ui, "texts", `${lang}.ts`)))
	if (!langs.includes("en")) throw new Error("no English texts (ui/src/texts/en.ts)")
	const texts: Record<string, Record<string, string>> = {}
	for (const lang of langs) {
		const file = join(ui, "texts", `${lang}.ts`)
		texts[lang] = pick(textsOf(await load(file), file))
	}
	mkdirSync(out, { recursive: true })
	writeFileSync(join(out, "help.json"), JSON.stringify({ langs, guides, terms, texts }, null, "\t") + "\n")
	return `help: ${guides.length} guides, ${terms.length} terms, languages ${langs.join(" ")}`
}
