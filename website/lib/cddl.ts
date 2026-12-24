/**
 * The CDDL block of the specification (appendix C, RFC 8610) in colour (styles/cddl.css). In
 * `SPEC.md` it stays plain text. The text on the page is the same, letter by letter; only marks
 * come around it:
 *
 *   dht-sender   = [peer-id, port / null]                   ; TCP-Port
 *   └ rule, with an anchor `#cddl-dht-sender`; every use of a rule is a link to it
 *
 * Also marked: comments, texts, numbers, the types of CDDL itself, the names of members (`seq:`,
 * `"cpu" =>`) and how often something occurs (`?`, `0*8`).
 */

/** Types and controls that CDDL brings along (RFC 8610, appendix D). */
export const BUILT_IN = new Set(["any", "bool", "bstr", "bytes", "false", "float", "int", "nil", "nint", "null", "text", "true", "tstr", "uint", "undefined"])

const RULE = /^([A-Za-z][\w-]*)(?=\s*=(?!>))/gm
/** The next piece of a line; what matches nothing here stays as it is. */
const TOKEN =
	/(?<comment>;.*)|(?<text>"[^"\n]*")|(?<control>\.[a-z]+\b)|(?<occur>\?|\b\d+\*\d*(?=\s)|(?<![\w*])\*\d*(?=\s)|\+(?=\s))|(?<number>\b\d+(?:\.\.\d+)?\b)|(?<name>[A-Za-z][\w-]*)/gm

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const span = (kind: string, s: string) => `<span class="cddl-${kind}">${escape(s)}</span>`

/** A CDDL block as HTML, with the same text. */
export function cddlHtml(text: string): string {
	const rules = new Set([...text.matchAll(RULE)].map((m) => m[1]!))
	const seen = new Set<string>()
	let html = ""
	let end = 0
	for (const m of text.matchAll(TOKEN)) {
		const s = m[0]
		const { comment, text: quoted, control, occur, number } = m.groups!
		html += escape(text.slice(end, m.index))
		end = m.index + s.length
		const lineStart = m.index === 0 || text[m.index - 1] === "\n"
		// `tstr =>` is a type for any name, `"cpu" =>` and `seq:` are names
		const member = (BUILT_IN.has(s) ? /^\s*:/ : /^\s*(?::|=>)/).test(text.slice(end, end + 40))
		if (comment !== undefined) html += span(lineStart ? "head" : "comment", s)
		else if (member) html += span("member", s)
		else if (quoted !== undefined) html += span("text", s)
		else if (control !== undefined) html += span("type", s)
		else if (occur !== undefined) html += span("occur", s)
		else if (number !== undefined) html += span("number", s)
		else if (lineStart && rules.has(s) && !seen.has(s)) {
			seen.add(s)
			html += `<span class="cddl-rule" id="cddl-${s}">${s}</span>`
		} else if (rules.has(s)) html += `<a class="cddl-ref" href="#cddl-${s}">${s}</a>`
		else if (BUILT_IN.has(s)) html += span("type", s)
		else html += escape(s)
	}
	return `<pre class="cddl" tabindex="0"><code>${html}${escape(text.slice(end))}\n</code></pre>\n`
}
