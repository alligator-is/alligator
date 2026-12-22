import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Marked } from "marked"
import type { ApiItem, ApiLibrary, ApiModule } from "@/scripts/api-source"
import { REPO } from "./site"
import { findSpecSection, specAnchor } from "./spec"

export type { ApiItem, ApiLibrary, ApiModule }

const FILE = join(process.cwd(), ".generated", "api.json")

let cached: ApiLibrary[] | undefined

/** The three libraries as `scripts/sync-api.ts` read them from the code. */
export function loadApi(): ApiLibrary[] {
	cached ??= (JSON.parse(readFileSync(FILE, "utf8")) as { libraries: ApiLibrary[] }).libraries
	return cached
}

export function findLibrary(code: string): ApiLibrary | undefined {
	return loadApi().find((l) => l.id === code)
}

export function findModule(code: string, id: string): ApiModule | undefined {
	return findLibrary(code)?.modules.find((m) => m.id === id)
}

export function itemCount(library: ApiLibrary): number {
	return library.modules.reduce((n, m) => n + m.items.length, 0)
}

/** Anchors of the items of a module: the name, or name and kind where two share a name. */
export function anchors(module: ApiModule): string[] {
	const seen = new Set<string>()
	return module.items.map((item) => {
		const base = item.name.replace(/[^A-Za-z0-9_.:-]/g, "-")
		const id = seen.has(base) ? `${base}-${item.kind}` : base
		seen.add(id)
		return id
	})
}

/** Where a file (and line) is on GitHub. */
export function sourceUrl(file: string, line?: number): string {
	return `${REPO}/blob/HEAD/${file}${line ? `#L${line}` : ""}`
}

/** The first sentence of a comment, without Markdown, for lists and search. */
export function summary(doc: string): string {
	const text = doc
		.replace(/```[\s\S]*?(```|$)/g, " ")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\*\*/g, "")
		.replace(/\s+/g, " ")
		.trim()
	const end = text.search(/[.:;!?](\s|$)/)
	const first = end > 0 ? text.slice(0, end + 1) : text
	return first.length > 200 ? `${first.slice(0, 199)}…` : first
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** Comments have no HTML of their own: `<Value>` and the like stay text. */
const marked = new Marked({
	gfm: true,
	renderer: {
		html(token) {
			return escapeHtml(token.text)
		},
	},
})

/** "SPEC 6.2" in a comment becomes a link to that section of the specification in `lang`. */
function linkSpec(markdown: string, lang: string): string {
	let fence = false
	return markdown
		.split("\n")
		.map((line) => {
			if (/^\s*```/.test(line)) fence = !fence
			if (fence) return line
			return line
				.split("`")
				.map((part, i) =>
					i % 2 === 1
						? part
						: part.replace(/\bSPEC (\d+(?:\.\d+)*)\b/g, (whole, n: string) =>
								findSpecSection(n, lang) ? `[${whole}](/${lang}/spec/${specAnchor(n, lang)})` : whole,
							),
				)
				.join("`")
		})
		.join("\n")
}

/** A comment as HTML, with links into the specification. */
export function docHtml(doc: string, lang: string): string {
	return (marked.parse(linkSpec(doc, lang)) as string).replace(/<pre>/g, '<pre tabindex="0">')
}
