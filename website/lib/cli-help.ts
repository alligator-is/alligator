import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The help of the command `alligator` (what it prints without arguments), cut into its parts for the
 * command overview: a title line, commands (usage and what they do) and paragraphs in between. The
 * command has it in German and English (`scripts/sync-cli.ts` copies both); for the other languages
 * the site translates the English texts in `content/cli/<lang>.json`, keyed by the English text, so a
 * changed text falls back to English until it is translated again.
 */
export type HelpBlock =
	| { kind: "title"; text: string }
	/** A paragraph between the commands; `end`: after the last command. */
	| { kind: "text"; text: string; end?: boolean }
	/**
	 * A command: its first word (`group`), an anchor from its words (`token-issue`), the usage as
	 * the command shows it, and what it does; a line break where an option is explained.
	 */
	| { kind: "command"; group: string; anchor: string; usage: string; text: string }

const indent = (line: string) => line.length - line.trimStart().length

/** The anchor of a usage: its leading words, e.g. `node roots ls | add …` → `node-roots-ls`. */
function anchorOf(usage: string): string {
	const words: string[] = []
	for (const w of usage.split(" ")) {
		if (!/^[a-z][a-z-]*$/.test(w)) break
		words.push(w)
	}
	return words.join("-")
}

/**
 * Cuts the help into blocks. A line indented by two spaces starts a command when it begins with a
 * lowercase word, unless it continues a paragraph that has not ended with "." or ":"; deeper lines
 * belong to the block above (a usage line while they start with "[", else its text). After three
 * spaces on a command line its text begins.
 */
export function helpBlocks(help: string): HelpBlock[] {
	const blocks: HelpBlock[] = []
	let open: HelpBlock | undefined
	const seen = new Map<string, number>()
	const add = (b: HelpBlock) => {
		blocks.push(b)
		open = b
	}
	for (const line of help.split("\n")) {
		const text = line.trim()
		if (!text) {
			open = undefined
			continue
		}
		if (!blocks.length) {
			add({ kind: "title", text })
			open = undefined
			continue
		}
		const deep = indent(line) >= 4
		if (deep && open?.kind === "command") {
			if (!open.text && text.startsWith("[")) open.usage += ` ${text}`
			else open.text += open.text && text.startsWith("--") ? `\n${text}` : `${open.text ? " " : ""}${text}`
			continue
		}
		const prose = open?.kind === "text" && !/[.:]$/.test(open.text)
		if (indent(line) === 2 && /^[a-z]/.test(text) && !prose) {
			const [usage, rest] = text.split(/\s{3,}/, 2) as [string, string | undefined]
			const base = anchorOf(usage)
			const n = (seen.get(base) ?? 0) + 1
			seen.set(base, n)
			add({ kind: "command", group: usage.split(" ")[0]!, anchor: n > 1 ? `${base}-${n}` : base, usage, text: rest ?? "" })
			continue
		}
		if (open?.kind === "text" && (deep || prose)) {
			open.text += ` ${text}`
			continue
		}
		add({ kind: "text", text, ...(indent(line) === 0 ? { end: true } : {}) })
	}
	return blocks
}

/** The texts of the blocks that a translation covers: title, paragraphs, what each command does. */
export function helpTexts(blocks: HelpBlock[]): string[] {
	return blocks.map((b) => b.text).filter(Boolean)
}

/** Languages the site translates the help into. */
export const CLI_TRANSLATED = ["fr", "it", "es"] as const

/** The translations of the English help texts, per language, from `content/cli/<lang>.json`. */
export function cliTranslations(): Record<string, Record<string, string>> {
	const all: Record<string, Record<string, string>> = {}
	for (const lang of CLI_TRANSLATED) {
		const file = join(process.cwd(), "content", "cli", `${lang}.json`)
		all[lang] = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {}
	}
	return all
}

type Source = { version: string; help: { de: string; en: string } }

let cached: Source | undefined
const load = () => (cached ??= JSON.parse(readFileSync(join(process.cwd(), ".generated", "cli.json"), "utf8")) as Source)

/** The version of the command the help is from. */
export const cliVersion = () => load().version

/**
 * The help in `lang`: German and English as the command prints them; otherwise the English one with
 * the translated texts, and how many texts are still English.
 */
export function cliHelp(lang: string): { blocks: HelpBlock[]; untranslated: number } {
	const { help } = load()
	if (lang === "de" || lang === "en") return { blocks: helpBlocks(help[lang]), untranslated: 0 }
	const t = cliTranslations()[lang] ?? {}
	let untranslated = 0
	const blocks = helpBlocks(help.en).map((b) => {
		if (!b.text) return b
		const text = t[b.text]
		if (text === undefined) untranslated++
		return { ...b, text: text ?? b.text }
	})
	return { blocks, untranslated }
}

/**
 * The anchor in the overview that a command line of a guide uses, e.g. `alligator token issue bq… --out x`
 * → `token-issue`: its leading words, as many as an anchor has.
 */
export function cliAnchor(line: string, anchors: Set<string>): string | undefined {
	const words = line.trim().split(/\s+/)
	if (words[0] !== "alligator") return undefined
	const plain: string[] = []
	for (const w of words.slice(1)) {
		if (!/^[a-z][a-z-]*$/.test(w)) break
		plain.push(w)
	}
	for (let n = plain.length; n > 0; n--) {
		const a = plain.slice(0, n).join("-")
		if (anchors.has(a)) return a
	}
	return undefined
}
