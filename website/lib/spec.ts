import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Marked, type Token, type Tokens } from "marked"
import { bytesHtml } from "./bytes"
import { cddlHtml } from "./cddl"
import { highlightHtml } from "./highlight"
import { sequenceHtml } from "./sequence"
import { createSlugger } from "./slug"

/** A section of the specification: a heading of level 2 or 3 and the text up to the next one. */
export type SpecSection = {
	id: string
	depth: 2 | 3
	/** The heading as plain text, e.g. "8.11 Hybride Roots und PQ-Siegel (Profil pq)". */
	title: string
	titleHtml: string
	html: string
}

export type Spec = {
	/** The language of the text: "de" for the original, else that of a translation. */
	lang: string
	/** For a translation: the draft it was made from and whether the original changed since. */
	translation?: { from: string; current: boolean }
	/** The first heading, e.g. "Alligator v2 – Protokoll-Spezifikation (Entwurf 0.98)". */
	title: string
	/** The draft number from the title, e.g. "0.98". */
	version: string
	introHtml: string
	sections: SpecSection[]
}

const DIR = join(process.cwd(), ".generated", "spec")
const file = (lang: string) => join(DIR, lang === "de" ? "SPEC.md" : `SPEC.${lang}.md`)

/** A word to search for, shown as hint in the search field, in the language of the text. */
export const SEARCH_EXAMPLE: Record<string, string> = {
	de: "Widerruf",
	en: "revocation",
	fr: "révocation",
	it: "revoca",
	es: "revocación",
}

const escapeHtml = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

/** The text of inline tokens without markup (code spans without backticks). */
function plain(tokens: Token[] | undefined): string {
	return (tokens ?? [])
		.map((t) => ("tokens" in t && t.tokens ? plain(t.tokens) : "text" in t ? String(t.text) : ""))
		.join("")
}

/** Tables and code blocks scroll on their own and can be reached by keyboard. */
const scrollable = (html: string, label: string) =>
	html
		.replace(/<table>/g, `<div class="scroll" tabindex="0" role="region" aria-label="${label}"><table>`)
		.replace(/<\/table>/g, "</table></div>")
		.replace(/<pre>/g, '<pre tabindex="0">')

function createMarked(id: (text: string) => string): Marked {
	return new Marked({
		gfm: true,
		renderer: {
			// Headings below level 3 inside a section get anchors too.
			heading(token) {
				return `<h${token.depth} id="${id(plain(token.tokens))}">${this.parser.parseInline(token.tokens)}</h${token.depth}>\n`
			},
			// CDDL gets colours and links (lib/cddl.ts), a sequence sketch (lib/sequence.ts) or a byte
			// layout (lib/bytes.ts) becomes a drawing, rules, definitions and JSON get colours
			// (lib/highlight.ts); other code stays a plain code block.
			code(token) {
				if (token.lang === "cddl") return cddlHtml(token.text)
				const drawn = token.lang ? undefined : (sequenceHtml(token.text) ?? bytesHtml(token.text))
				return drawn ?? highlightHtml(token.text, token.lang) ?? false
			},
			// The specification has no HTML of its own: show `<…>` as text.
			html(token) {
				return escapeHtml(token.text)
			},
		},
	})
}

type Group = { heading?: Tokens.Heading; body: Token[] }

/** Splits the tokens at headings of level 2 and 3; the first group is the intro. */
function groups(tokens: Token[]): Group[] {
	const out: Group[] = [{ body: [] }]
	for (const t of tokens) {
		if (t.type === "heading" && (t.depth === 2 || t.depth === 3)) out.push({ heading: t as Tokens.Heading, body: [] })
		else out.at(-1)!.body.push(t)
	}
	return out
}

/** The name of a table region for screen readers, in the language of the text. */
const TABLE: Record<string, string> = { de: "Tabelle", en: "Table", fr: "Tableau", it: "Tabella", es: "Tabla" }

function parseSpec(markdown: string, lang: string): Omit<Spec, "translation"> {
	const id = createSlugger()
	const marked = createMarked(id)
	const tokens = marked.lexer(markdown)
	const links = tokens.links
	const first = tokens.findIndex((t) => t.type === "heading" && t.depth === 1)
	const h1 = first >= 0 ? (tokens[first] as Tokens.Heading) : undefined
	const rest = tokens.filter((_, i) => i !== first)
	const title = h1 ? plain(h1.tokens) : "Alligator v2"
	const render = (body: Token[]) => scrollable(marked.parser(Object.assign(body, { links })), TABLE[lang] ?? TABLE.en!)
	const [intro, ...parts] = groups(rest)
	// Ids in document order, as GitHub gives them: each heading, then the headings in its text.
	if (h1) id(title)
	const introHtml = render(intro?.body ?? [])
	const sections = parts.map(({ heading, body }) => {
		const h = heading!
		const text = plain(h.tokens)
		return {
			id: id(text),
			depth: h.depth as 2 | 3,
			title: text,
			titleHtml: marked.parseInline(h.text) as string,
			html: render(body),
		}
	})
	const version = /(\d+\.\d+)\)?\s*$/.exec(title)?.[1] ?? ""
	return { lang, title, version, introHtml, sections }
}

/**
 * The language of the text shown to readers of `lang`: their own translation, else the
 * English one, else the German original. German readers always get the original.
 */
export function specLang(lang: string): string {
	if (lang === "de") return "de"
	if (existsSync(file(lang))) return lang
	return existsSync(file("en")) ? "en" : "de"
}

const cache = new Map<string, Spec>()

/**
 * The specification for readers of `lang` (see `specLang`), from `.generated/spec/`, rendered
 * once per build and language.
 */
export function loadSpec(lang = "de"): Spec {
	const shown = specLang(lang)
	let spec = cache.get(shown)
	if (!spec) {
		const translations = JSON.parse(readFileSync(join(DIR, "translations.json"), "utf8")) as Record<string, Spec["translation"]>
		spec = { ...parseSpec(readFileSync(file(shown), "utf8"), shown), translation: translations[shown] }
		cache.set(shown, spec)
	}
	return spec
}

/** The section with a number such as "6" ("6. Aufrufmodell …") or "12.5" ("12.5 Lastverteilung"). */
export function findSpecSection(number: string, lang = "de"): SpecSection | undefined {
	return loadSpec(lang).sections.find((s) => s.title.startsWith(`${number} `) || s.title.startsWith(`${number}. `))
}

/**
 * Those of the sections that readers of `lang` find: a translation of an older draft may lack a new one.
 * A number the original does not have is a mistake.
 */
export function specSections(numbers: string[], lang = "de"): SpecSection[] {
	return numbers.flatMap((n) => {
		if (!findSpecSection(n)) throw new Error(`no section ${n} in the specification`)
		return findSpecSection(n, lang) ?? []
	})
}

/** The anchor of a numbered section, e.g. `specAnchor("12.5")` → `#125-lastverteilung`. */
export function specAnchor(number: string, lang = "de"): string {
	const section = findSpecSection(number, lang)
	if (!section) throw new Error(`no section ${number} in the specification (${specLang(lang)})`)
	return `#${section.id}`
}
