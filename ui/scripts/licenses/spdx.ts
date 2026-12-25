/** License expressions (SPDX) of dependencies, and which licenses we accept (PLANUNG LZ2). */

/**
 * The licenses a dependency in a shipped program may have. The order is our choice where a package
 * offers several (OR): the earlier one applies, so MPL-2.0 (copyleft per file) only where there is
 * nothing else. A new one is added here only after reading what it asks for.
 */
export const ALLOWED = [
	"MIT", "Apache-2.0", "Apache-2.0 WITH LLVM-exception", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Zlib", "Unlicense",
	"BlueOak-1.0.0", "Unicode-3.0",
	// data and fonts
	"CDLA-Permissive-2.0", "CC-BY-4.0",
	"MPL-2.0",
]

/** An expression: a license (also `… WITH …`), or several joined by AND or OR. */
export type Spdx = string | { op: "AND" | "OR", parts: Spdx[] }

/** Reads an expression; AND binds stronger than OR, and `/` is Cargo's old way to write OR. */
export function parseSpdx(expr: string): Spdx {
	const tokens = expr.replaceAll("/", " OR ").match(/[()]|[^\s()]+/g) ?? []
	let i = 0
	const id = (): string => {
		const t = tokens[i++]
		if (t === undefined || ["(", ")", "AND", "OR", "WITH"].includes(t)) throw new Error(`unreadable license expression: ${expr}`)
		return t
	}
	const joined = (op: "AND" | "OR", next: () => Spdx): Spdx => {
		const parts = [next()]
		while (tokens[i] === op) {
			i++
			parts.push(next())
		}
		return parts.length === 1 ? parts[0]! : { op, parts }
	}
	const one = (): Spdx => {
		if (tokens[i] === "(") {
			i++
			const inner = any()
			if (tokens[i++] !== ")") throw new Error(`unreadable license expression: ${expr}`)
			return inner
		}
		const license = id()
		if (tokens[i] !== "WITH") return license
		i++
		return `${license} WITH ${id()}`
	}
	const any = (): Spdx => joined("OR", () => joined("AND", one))
	const out = any()
	if (i !== tokens.length) throw new Error(`unreadable license expression: ${expr}`)
	return out
}

const rank = (ids: string[]) => Math.max(...ids.map((id) => ALLOWED.indexOf(id)))

/**
 * The licenses that apply for us: all parts of an AND, the first of {@link ALLOWED} of an OR.
 * `undefined` when the expression is not covered by the list (or unreadable).
 */
export function chosenLicenses(expr: string): string[] | undefined {
	const pick = (e: Spdx): string[] | undefined => {
		if (typeof e === "string") return ALLOWED.includes(e) ? [e] : undefined
		const parts = e.parts.map(pick)
		const known = parts.filter((p) => p !== undefined)
		if (e.op === "AND") return known.length === parts.length ? [...new Set(known.flat())] : undefined
		return known.sort((a, b) => rank(a) - rank(b))[0]
	}
	try {
		return pick(parseSpdx(expr))
	} catch {
		return undefined
	}
}
