/**
 * The other code blocks of the specification in colour (styles/highlight.css); appendix C has its
 * own (lib/cddl.ts). In `SPEC.md` they stay plain text, and the text on the page is the same, letter
 * by letter. The kind of a block follows from its text, so the translations get the colours too:
 *
 *   allow if peer($p), method($m), right($m);               rules in Biscuit Datalog (8)
 *   k_dht = BLAKE2s-256(key = k_net, "dht")   ; comment     definitions and formulas
 *   {"v": 1, "roots": ["bqkam…"]}                           JSON, marked as `json`
 *
 * Any other block, such as addresses or the pattern of the handshake, stays as it is.
 */
import { BUILT_IN } from "./cddl"

export type Kind = "comment" | "text" | "number" | "type" | "member" | "def" | "call" | "occur" | "keyword" | "var"
type Groups = Record<string, string | undefined>
/** The kind of a piece, from its groups, the text right after it and the text of its line before it. */
export type KindOf = (g: Groups, s: string, after: string, before: string) => Kind | undefined

export const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

/** The text as HTML: every piece `token` finds gets the class of its kind, the rest stays as it is. */
export function paint(text: string, token: RegExp, kindOf: KindOf): string {
	let html = ""
	let end = 0
	for (const m of text.matchAll(token)) {
		const s = m[0]
		html += escape(text.slice(end, m.index))
		end = m.index + s.length
		const kind = kindOf(m.groups!, s, text.slice(end, end + 40), text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index))
		html += kind ? `<span class="hl-${kind}">${escape(s)}</span>` : escape(s)
	}
	return html + escape(text.slice(end))
}

const pre = (html: string) => `<pre class="hl" tabindex="0"><code>${html}\n</code></pre>\n`

/** Every line of a block of rules is a comment, a rule, its next line (`or …`) or a fact. */
const DATALOG_LINE = /^\s*(?:\/\/.*|(?:allow|deny|check|reject) if\b.*|or\b.*|[a-z_]+\(.*\);)\s*$/
const DATALOG =
	/(?<comment>\/\/.*)|(?<text>"[^"\n]*")|(?<var>\$\w+)|(?<bytes>hex:[\w…]+)|(?<date>\d{4}-\d\d-\d\dT[\d:]+Z)|(?<number>\b\d+\b)|(?<name>[a-z_]\w*)/g
const KEYWORDS = new Set(["allow", "deny", "check", "reject", "if", "or", "and", "all", "trusting", "true", "false"])

const datalogKind: KindOf = (g, s, after) => {
	if (g.comment !== undefined) return "comment"
	if (g.text !== undefined) return "text"
	if (g.var !== undefined) return "var"
	if (g.name === undefined) return "number"
	if (KEYWORDS.has(s)) return "keyword"
	// a fact or predicate, `group_right(…)`, and a method, `$m.starts_with(…)`
	return after.startsWith("(") ? "call" : undefined
}

/**
 * Definitions in the style of CDDL and formulas. A comment starts at a `;` after a space; others
 * separate (`min(8; …)`, `floor(log2 n); S = …`). A name may have dots: `ML-KEM-768.KeyGen(…)`.
 */
const DEFINITION =
	/(?<comment>(?<=\s);(?=\s|$).*)|(?<text>"[^"\n]*")|(?<control>(?<=\s)\.[a-z]+\b)|(?<occur>\?(?=\s)|(?<=[[{(]\s*)[*+](?=[\s[{(])|\*(?=\())|(?<number>\b0x[\dA-Fa-f]+\b|-?\b\d+(?:[.,]\d+)?(?:\.\.\d+)?\b)|(?<name>[\p{L}_][\p{L}\p{N}_-]*(?:\.[\p{L}_][\p{L}\p{N}_-]*)*)/gmu

const definitionKind: KindOf = (g, s, after, before) => {
	if (g.comment !== undefined) return "comment"
	// `"desc":` and `seq:` name a member, `tstr =>` is a type for any name
	if (g.text !== undefined || g.name !== undefined) {
		if ((g.name !== undefined && BUILT_IN.has(s) ? /^\s*:(?!:)/ : /^\s*(?::(?!:)|=>)/).test(after)) return "member"
	}
	if (g.text !== undefined) return "text"
	if (g.control !== undefined) return "type"
	if (g.occur !== undefined) return "occur"
	if (g.number !== undefined) return "number"
	if (BUILT_IN.has(s)) return "type"
	if (after.startsWith("(")) return "call"
	return /^\s*$/.test(before) && /^\s*=(?!>)/.test(after) ? "def" : undefined
}

const JSON_TOKEN = /(?<text>"(?:[^"\\\n]|\\.)*")|(?<number>-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(?<word>\b(?:true|false|null)\b)/g

const jsonKind: KindOf = (g, _s, after) => {
	if (g.text !== undefined) return /^\s*:/.test(after) ? "member" : "text"
	return g.number !== undefined ? "number" : "type"
}

/** Rules in Datalog and JSON as HTML, also for the guides (lib/code.ts). */
export const datalogHtml = (text: string) => paint(text, DATALOG, datalogKind)
export const jsonHtml = (text: string) => paint(text, JSON_TOKEN, jsonKind)

/** A code block in colour, or undefined when it is of no kind known here. */
export function highlightHtml(text: string, lang?: string): string | undefined {
	if (lang === "json") return pre(jsonHtml(text))
	if (lang) return undefined
	const lines = text.split("\n").filter((l) => l.trim())
	if (lines.length === 0) return undefined
	if (lines.every((l) => DATALOG_LINE.test(l))) return pre(datalogHtml(text))
	if (/\s=\s/.test(lines[0]!)) return pre(paint(text, DEFINITION, definitionKind))
	return undefined
}
