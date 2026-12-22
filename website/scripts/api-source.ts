/**
 * What the extractors of the API reference share (`api-ts.ts`, `api-go.ts`, `api-rust.ts`):
 * the data they write and how they cut a declaration and its comment out of a source file.
 * They only read the files; nothing is compiled.
 */

/** A public declaration as the site shows it; `line` counts from 1 in `file` (path in the repository). */
export type ApiItem = { name: string; kind: string; signature: string; doc: string; file: string; line: number }

/** A file (TypeScript, Go) or module (Rust) with its public declarations; `doc` is its own comment. */
export type ApiModule = { id: string; title: string; file: string; doc: string; items: ApiItem[] }

export type ApiLibrary = {
	id: "ts" | "go" | "rust"
	name: string
	/** The package as one installs it, and the line that brings it into code. */
	package: string
	usage: string
	doc: string
	modules: ApiModule[]
}

/** Longer declarations (big structs, long constants) are cut after this many lines. */
const MAX_LINES = 60

type Cut = {
	/** `cut`: a `{` that ends a line starts the body (functions); `keep`: a braced block belongs to it (types). */
	braces: "cut" | "keep"
	/** Go: a line at depth 0 ends the declaration. TypeScript and Rust: a `;` at depth 0 does. */
	endAtNewline: boolean
	/** Characters that open and close a string, whose brackets do not count. */
	quotes: string
}

/** The declaration that starts at `lines[start]`, as written, cut as `opts` says. */
export function declaration(lines: string[], start: number, opts: Cut): string {
	const out: string[] = []
	let depth = 0
	for (let i = start; i < lines.length; i++) {
		const line = lines[i]!
		let quote = ""
		let cutAt = -1
		let ended = false
		/** A `{` at depth 0 in this line: a body on one line, `func (x T) N() int { return x.n }`. */
		let brace = -1
		for (let j = 0; j < line.length; j++) {
			const ch = line[j]!
			if (quote) {
				if (ch === "\\") j++
				else if (ch === quote) quote = ""
				continue
			}
			if (ch === "/" && line[j + 1] === "/") break
			if (opts.quotes.includes(ch)) quote = ch
			else if ("([{".includes(ch)) {
				if (ch === "{" && depth === 0 && opts.braces === "cut") {
					if (line.slice(j + 1).trim() === "") {
						cutAt = j
						break
					}
					if (brace < 0) brace = j
				}
				depth++
			} else if (")]}".includes(ch)) depth--
			else if (ch === ";" && depth === 0 && !opts.endAtNewline) ended = true
		}
		if (cutAt < 0 && brace >= 0 && depth <= 0) cutAt = brace
		if (cutAt >= 0) {
			const head = line.slice(0, cutAt).trimEnd()
			// An arrow function's body is not part of what it is.
			out.push(head.endsWith("=>") ? `${head} …` : head)
			break
		}
		out.push(line)
		const closed = depth <= 0 && (ended || opts.endAtNewline || (opts.braces === "keep" && /[}\])]\s*;?\s*(\/\/.*)?$/.test(line)))
		if (closed) break
		if (out.length >= MAX_LINES) {
			out.push(`${line.match(/^\s*/)![0]}…`)
			break
		}
	}
	return out.join("\n").trimEnd()
}

/** A run of comment lines that each start with `prefix` (after indentation), right above `lines[at]`. */
export function commentAbove(lines: string[], at: number, prefix: string, skip: (line: string) => boolean = () => false): string[] {
	const found: string[] = []
	let i = at - 1
	while (i >= 0 && skip(lines[i]!.trim())) i--
	for (; i >= 0; i--) {
		const t = lines[i]!.trimStart()
		if (!t.startsWith(prefix) || t.startsWith(`${prefix}/`)) break
		found.unshift(t.slice(prefix.length).replace(/^ /, ""))
	}
	return found
}

/** The `/** … *\/` block that ends right above `lines[at]`, without its stars. */
export function blockAbove(lines: string[], at: number): string[] {
	if (at === 0 || !lines[at - 1]!.trim().endsWith("*/")) return []
	let i = at - 1
	while (i >= 0 && !lines[i]!.trimStart().startsWith("/**")) i--
	if (i < 0) return []
	return lines
		.slice(i, at)
		.map((l) => l.replace(/^\s*\/\*\*\s?/, "").replace(/\s*\*\/\s*$/, "").replace(/^\s*\* ?/, ""))
}

/** Comment lines as Markdown: indented runs become code (`indent` matches a code line), headings become bold. */
export function markdown(raw: string[], indent: RegExp, lang: string): string {
	const out: string[] = []
	let inCode = false
	let fence = false
	for (let i = 0; i < raw.length; i++) {
		const line = raw[i]!
		if (/^\s*```/.test(line)) fence = !fence
		if (fence || /^\s*```/.test(line)) {
			out.push(line)
			continue
		}
		const code = indent.test(line)
		if (!inCode && code && (i === 0 || raw[i - 1]!.trim() === "")) {
			out.push(`\`\`\`${lang}`)
			inCode = true
		} else if (inCode && !code && line.trim() !== "") {
			while (out.at(-1) === "") out.pop()
			out.push("```", "")
			inCode = false
		}
		out.push(inCode ? line.replace(indent, "") : line.replace(/^#{1,6} (.+)$/, "**$1**"))
	}
	if (inCode) {
		while (out.at(-1) === "") out.pop()
		out.push("```")
	}
	return out.join("\n").trim()
}

/** Gives each item a name that is unique in its module, for anchors (overloads keep their first). */
export function uniqueItems(items: ApiItem[]): ApiItem[] {
	const seen = new Map<string, ApiItem>()
	const out: ApiItem[] = []
	for (const item of items) {
		const before = seen.get(item.name)
		if (before && before.kind === item.kind) {
			before.signature += `\n${item.signature}`
			if (!before.doc) before.doc = item.doc
			continue
		}
		seen.set(item.name, item)
		out.push(item)
	}
	return out
}
