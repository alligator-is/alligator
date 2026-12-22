/**
 * The public API of the TypeScript library: every name that `js/src/main.ts` exports, directly
 * or through `export *` and `export { … } from`, grouped by the file that declares it.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { blockAbove, declaration, markdown, uniqueItems, type ApiItem, type ApiLibrary, type ApiModule } from "./api-source.ts"

const DECL = /^export (?:declare )?(?:async )?(function\*?|const|let|type|interface|class|enum) (\w+)/
const STAR = /^export \* from "\.\/([^"]+)"/
const NAMED = /^export (?:type )?\{([^}]*)\} from "\.\/([^"]+)"/

type Source = { file: string; lines: string[]; own: Map<string, number>; star: string[]; named: [string, string[]][] }

const CODE = /^ {2,}|^\t/
const doc = (lines: string[], at: number) => markdown(blockAbove(lines, at), CODE, "ts")

function parse(dir: string, file: string): Source {
	const lines = readFileSync(join(dir, file), "utf8").replace(/\r/g, "").split("\n")
	const own = new Map<string, number>()
	const star: string[] = []
	const named: [string, string[]][] = []
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!
		const d = DECL.exec(line)
		if (d) {
			if (!own.has(d[2]!)) own.set(d[2]!, i)
			continue
		}
		const s = STAR.exec(line)
		if (s) star.push(s[1]!)
		if (/^export (type )?\{/.test(line)) {
			let text = line
			for (let j = i + 1; !/from "/.test(text) && j < lines.length; j++) text += ` ${lines[j]}`
			const n = NAMED.exec(text.replace(/\s+/g, " "))
			if (n) named.push([n[2]!, n[1]!.split(",").map((x) => x.trim().replace(/^type /, "").split(" as ")[0]!).filter(Boolean)])
		}
	}
	return { file, lines, own, star, named }
}

/** The files and names that `file` exports, followed through its re-exports. */
function publicNames(dir: string, file: string, files: Map<string, Source>, out = new Map<string, Set<string>>()): Map<string, Set<string>> {
	const src = files.get(file) ?? parse(dir, file)
	files.set(file, src)
	const add = (f: string, name: string) => (out.get(f) ?? out.set(f, new Set()).get(f)!).add(name)
	for (const name of src.own.keys()) add(file, name)
	for (const target of src.star) publicNames(dir, target, files, out)
	for (const [target, names] of src.named) {
		const inner = publicNames(dir, target, files, new Map())
		for (const name of names) for (const [f, set] of inner) if (set.has(name)) add(f, name)
	}
	return out
}

function itemsOf(src: Source, names: Set<string>): ApiItem[] {
	const items: ApiItem[] = []
	for (let i = 0; i < src.lines.length; i++) {
		const d = DECL.exec(src.lines[i]!)
		if (!d || !names.has(d[2]!)) continue
		const kind = d[1]!.replace("*", "")
		const braces = kind === "function" ? "cut" : "keep"
		items.push({
			name: d[2]!,
			kind,
			signature: declaration(src.lines, i, { braces, endAtNewline: false, quotes: "\"'`" }).replace(/^export /gm, ""),
			doc: doc(src.lines, i),
			file: `js/src/${src.file}`,
			line: i + 1,
		})
	}
	return uniqueItems(items)
}

/** The file's own comment: a `/** … *\/` at its top that is not the comment of a declaration. */
function fileDoc(src: Source): string {
	if (!src.lines[0]?.startsWith("/**")) return ""
	const end = src.lines.findIndex((l) => l.trim().endsWith("*/"))
	const next = src.lines[end + 1] ?? ""
	return DECL.test(next) ? "" : doc(src.lines, end + 1)
}

export function tsLibrary(repo: string): ApiLibrary {
	const dir = join(repo, "js", "src")
	const files = new Map<string, Source>()
	const names = publicNames(dir, "main.ts", files)
	const modules: ApiModule[] = [...names.entries()]
		.filter(([file]) => file !== "main.ts")
		.map(([file, set]) => {
			const src = files.get(file)!
			const id = file.replace(/\.ts$/, "")
			return { id, title: file, file: `js/src/${file}`, doc: fileDoc(src), items: itemsOf(src, set) }
		})
		.filter((m) => m.items.length > 0)
		.sort((a, b) => a.id.localeCompare(b.id))
	return {
		id: "ts",
		name: "TypeScript",
		package: "npm install alligator",
		usage: 'import { call } from "alligator"',
		doc: "",
		modules,
	}
}
