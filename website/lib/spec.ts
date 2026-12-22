import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Marked, type Token, type Tokens } from "marked"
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
	/** The first heading, e.g. "Alligator v2 – Protokoll-Spezifikation (Entwurf 0.98)". */
	title: string
	/** The draft number from the title, e.g. "0.98". */
	version: string
	introHtml: string
	sections: SpecSection[]
}

const FILE = join(process.cwd(), ".generated", "spec", "SPEC.md")

const escapeHtml = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

/** The text of inline tokens without markup (code spans without backticks). */
function plain(tokens: Token[] | undefined): string {
	return (tokens ?? [])
		.map((t) => ("tokens" in t && t.tokens ? plain(t.tokens) : "text" in t ? String(t.text) : ""))
		.join("")
}

/** Tables and code blocks scroll on their own and can be reached by keyboard. */
const scrollable = (html: string) =>
	html
		.replace(/<table>/g, '<div class="scroll" tabindex="0" role="region" aria-label="Tabelle"><table>')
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

function parseSpec(markdown: string): Spec {
	const id = createSlugger()
	const marked = createMarked(id)
	const tokens = marked.lexer(markdown)
	const links = tokens.links
	const first = tokens.findIndex((t) => t.type === "heading" && t.depth === 1)
	const h1 = first >= 0 ? (tokens[first] as Tokens.Heading) : undefined
	const rest = tokens.filter((_, i) => i !== first)
	const title = h1 ? plain(h1.tokens) : "Alligator v2"
	const render = (body: Token[]) => scrollable(marked.parser(Object.assign(body, { links })))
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
	return { title, version, introHtml, sections }
}

let cached: Spec | undefined

/** The specification from `.generated/spec/SPEC.md`, rendered once per build. */
export function loadSpec(): Spec {
	cached ??= parseSpec(readFileSync(FILE, "utf8"))
	return cached
}

/** The section with a number such as "6" ("6. Aufrufmodell …") or "13.5" ("13.5 Lastverteilung"). */
export function findSpecSection(number: string): SpecSection | undefined {
	return loadSpec().sections.find((s) => s.title.startsWith(`${number} `) || s.title.startsWith(`${number}. `))
}

/** The anchor of a numbered section, e.g. `specAnchor("13.5")` → `/spec/#135-lastverteilung`. */
export function specAnchor(number: string): string {
	const section = findSpecSection(number)
	if (!section) throw new Error(`no section ${number} in the specification`)
	return `/spec/#${section.id}`
}
