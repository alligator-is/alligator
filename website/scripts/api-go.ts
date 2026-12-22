/**
 * The public API of the Go library: the exported names of package alligator (`go/*.go`
 * without tests), one module per file, with the comment above each declaration.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { commentAbove, declaration, markdown, uniqueItems, type ApiItem, type ApiLibrary, type ApiModule } from "./api-source.ts"

const FUNC = /^func (?:\((?:\w+ )?\*?(\w+)(?:\[[^\]]*\])?\) )?([A-Z]\w*)/
const TYPE = /^(type|const|var) ([A-Z]\w*)/
const GROUP = /^(const|var|type) \($/
const MEMBER = /^\t([A-Z]\w*)\b/

const CODE = /^\t/
const isDirective = (l: string) => l.startsWith("//go:") || l.startsWith("//nolint")
const doc = (lines: string[], at: number) => markdown(commentAbove(lines, at, "//").filter((l) => !l.startsWith("go:")), CODE, "go")
const cut = { endAtNewline: true, quotes: '"`' }

/** The members of a `const (…)`, `var (…)` or `type (…)` block that starts at `lines[start]`. */
function groupItems(lines: string[], start: number, kind: string, file: string): ApiItem[] {
	const items: ApiItem[] = []
	const groupDoc = doc(lines, start)
	for (let i = start + 1; i < lines.length && lines[i] !== ")"; i++) {
		const m = MEMBER.exec(lines[i]!)
		if (!m) continue
		const [code, trailing = ""] = lines[i]!.trim().split(/\s\/\/\s?/, 2) as [string, string?]
		const own = doc(lines, i) || trailing
		items.push({ name: m[1]!, kind, signature: `${kind} ${code}`, doc: own || (items.length === 0 ? groupDoc : ""), file, line: i + 1 })
	}
	return items
}

function fileItems(lines: string[], file: string): ApiItem[] {
	const items: ApiItem[] = []
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!
		const group = GROUP.exec(line)
		if (group) {
			items.push(...groupItems(lines, i, group[1]!, file))
			continue
		}
		const f = FUNC.exec(line)
		if (f) {
			const receiver = f[1]
			if (receiver && !/^[A-Z]/.test(receiver)) continue
			const name = receiver ? `${receiver}.${f[2]}` : f[2]!
			const signature = declaration(lines, i, { ...cut, braces: "cut" })
			items.push({ name, kind: receiver ? "method" : "func", signature, doc: doc(lines, i), file, line: i + 1 })
			continue
		}
		const t = TYPE.exec(line)
		if (t) items.push({ name: t[2]!, kind: t[1]!, signature: declaration(lines, i, { ...cut, braces: "keep" }), doc: doc(lines, i), file, line: i + 1 })
	}
	return uniqueItems(items)
}

/** The comment of the file: the block below `package alligator` that belongs to no declaration. */
function fileDoc(lines: string[]): string {
	const p = lines.findIndex((l) => l.startsWith("package "))
	let i = p + 1
	while (lines[i]?.trim() === "") i++
	if (!lines[i]?.startsWith("//")) return ""
	let end = i
	while (lines[end]?.startsWith("//")) end++
	return lines[end]?.trim() === "" ? doc(lines, end) : ""
}

export function goLibrary(repo: string): ApiLibrary {
	const dir = join(repo, "go")
	let packageDoc = ""
	const modules: ApiModule[] = []
	for (const name of readdirSync(dir).filter((n) => n.endsWith(".go") && !n.endsWith("_test.go")).sort()) {
		const lines = readFileSync(join(dir, name), "utf8").replace(/\r/g, "").split("\n")
		const p = lines.findIndex((l) => l.startsWith("package "))
		if (lines[p] !== "package alligator") continue
		if (lines[p - 1]?.startsWith("//") && !isDirective(lines[p - 1]!)) packageDoc ||= doc(lines, p)
		const file = `go/${name}`
		const items = fileItems(lines, file)
		if (items.length > 0) modules.push({ id: name.replace(/\.go$/, ""), title: name, file, doc: fileDoc(lines), items })
	}
	return {
		id: "go",
		name: "Go",
		package: "go get alligator.is/go",
		usage: 'import "alligator.is/go" // package alligator',
		doc: packageDoc,
		modules,
	}
}
