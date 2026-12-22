/**
 * The public API of the Rust crate: its `pub mod`s (`rust/src/lib.rs`) with their `pub` items,
 * the `pub fn`s of their `impl` blocks, and what they re-export from private modules.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { commentAbove, declaration, markdown, uniqueItems, type ApiItem, type ApiLibrary, type ApiModule } from "./api-source.ts"

const FN = /^( {4})?pub ((?:async |const |unsafe )*)fn (\w+)/
const ITEM = /^pub (struct|enum|type|const|static|trait|union) (\w+)/
const IMPL = /^impl(?:<[^>]*>)? (\w+)/
const REEXPORT = /^pub use (?:crate|super)::(\w+)::(?:\{([^}]*)\}|(\w+|\*));/

const CODE = /^ {4}/
const isAttribute = (l: string) => l.startsWith("#[")
const cut = { endAtNewline: false, quotes: '"' }

type Src = { lines: string[]; file: string }

function read(repo: string, mod: string): Src | undefined {
	for (const rel of [`rust/src/${mod}.rs`, `rust/src/${mod}/mod.rs`]) {
		const path = join(repo, ...rel.split("/"))
		if (existsSync(path)) return { lines: readFileSync(path, "utf8").replace(/\r/g, "").split("\n"), file: rel }
	}
	return undefined
}

function doc(lines: string[], at: number): string {
	return markdown(commentAbove(lines, at, "///", isAttribute), CODE, "rust")
}

/** `#[derive(…)]` and the like right above a declaration; `hidden` for tests and hidden items. */
function attributes(lines: string[], at: number): { text: string[]; hidden: boolean } {
	const text: string[] = []
	for (let i = at - 1; i >= 0 && isAttribute(lines[i]!.trim()); i--) text.unshift(lines[i]!)
	return { text, hidden: text.some((t) => /cfg\(test\)|doc\(hidden\)/.test(t)) }
}

/** The public items of a file; `names` limits them (re-exports by name). */
function items(src: Src, names?: Set<string>): ApiItem[] {
	const out: ApiItem[] = []
	const { lines, file } = src
	let impl = ""
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!
		if (line === "}") impl = ""
		const im = IMPL.exec(line)
		if (im && !/ for /.test(line)) impl = im[1]!
		const f = FN.exec(line)
		const t = f ? undefined : ITEM.exec(line)
		if (!f && !t) continue
		const method = Boolean(f?.[1])
		if (method && !impl) continue
		const base = f ? f[3]! : t![2]!
		const name = method ? `${impl}::${base}` : base
		if (names && !names.has(base)) continue
		const attrs = attributes(lines, i)
		if (attrs.hidden) continue
		const braces = f ? "cut" : "keep"
		const head = attrs.text.filter((a) => a.includes("derive")).map((a) => a.trim())
		const body = declaration(lines, i, { ...cut, braces })
		out.push({
			name,
			kind: method ? "method" : f ? "fn" : t![1]!,
			signature: [...head, method ? body.replace(/^ {4}/gm, "") : body].join("\n"),
			doc: doc(lines, i),
			file,
			line: i + 1,
		})
	}
	return out
}

/** Items a public module re-exports from a private one (`pub use crate::config_check::{…}`). */
function reexported(repo: string, src: Src, privates: Set<string>): ApiItem[] {
	const out: ApiItem[] = []
	for (const line of src.lines) {
		const m = REEXPORT.exec(line)
		if (!m || !privates.has(m[1]!)) continue
		const target = read(repo, m[1]!)
		if (!target) continue
		const list = m[2] ?? (m[3] === "*" ? undefined : m[3])
		const names = list === undefined ? undefined : new Set(list.split(",").map((n) => n.trim().split(" as ")[0]!).filter(Boolean))
		out.push(...items(target, names))
	}
	return out
}

const moduleDoc = (lines: string[]) =>
	markdown(
		lines.filter((l) => l.startsWith("//!")).map((l) => l.slice(3).replace(/^ /, "")),
		/^(?!)/,
		"rust",
	)

export function rustLibrary(repo: string): ApiLibrary {
	const lib = read(repo, "lib")!
	const pubs = lib.lines.map((l) => /^pub mod (\w+);/.exec(l)?.[1]).filter((m): m is string => Boolean(m))
	const privates = new Set(lib.lines.map((l) => /^mod (\w+);/.exec(l)?.[1]).filter((m): m is string => Boolean(m)))
	const modules: ApiModule[] = []
	for (const mod of [...pubs].sort()) {
		const src = read(repo, mod)
		if (!src) continue
		const list = uniqueItems([...items(src), ...reexported(repo, src, privates)])
		if (list.length > 0) modules.push({ id: mod, title: `alligator::${mod}`, file: src.file, doc: moduleDoc(src.lines.slice(0, 80)), items: list })
	}
	return {
		id: "rust",
		name: "Rust",
		package: "cargo add alligator-is",
		usage: "use alligator::*;",
		doc: moduleDoc(lib.lines),
		modules,
	}
}
