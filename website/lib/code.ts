/**
 * The code of the start page, the guides and the API pages in colour (styles/highlight.css), made
 * when the site is built; the browser gets plain HTML. The text stays the same letter by letter.
 * TypeScript, Go and Rust share one set of rules with their own keywords; shell, YAML, JSON and
 * the rules of `access.datalog` have their own. Output and file trees stay plain.
 */
import { datalogHtml, escape, jsonHtml, paint, type KindOf } from "./highlight"

export type CodeLang = "ts" | "go" | "rust" | "shell" | "yaml" | "json" | "datalog"

const BY_EXTENSION: Record<string, CodeLang> = {
	ts: "ts",
	go: "go",
	rs: "rust",
	yaml: "yaml",
	yml: "yaml",
	json: "json",
	datalog: "datalog",
}

/** The language of a file from its name, e.g. `src/main.rs`; undefined for other files. */
export function langOf(file: string): CodeLang | undefined {
	return BY_EXTENSION[file.split(".").at(-1)!.toLowerCase()]
}

const words = (s: string) => new Set(s.split(" "))

const KEYWORDS: Record<"ts" | "go" | "rust", Set<string>> = {
	ts: words(
		"as async await break case catch class const continue default delete do else enum export extends finally for from function if import in instanceof interface let new of return satisfies switch throw try type typeof var void while yield",
	),
	go: words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var"),
	rust: words("as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return static struct super trait type unsafe use where while"),
}
/** Values and types that need no capital letter to be one. */
const VALUES = words("true false null undefined nil None Some Ok Err self this")
const TYPES = words(
	"any bigint boolean never number object string unknown void bool byte error float32 float64 int int8 int16 int32 int64 rune uint uint8 uint16 uint32 uint64 uintptr str char f32 f64 i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize Self",
)
/** A name after one of these, at the start of a line, is the name being defined. */
const DEFINES =
	/^\s*(?:(?:export|default|declare|async|pub(?:\([^)]*\))?|unsafe)\s+)*(?:class|const|enum|fn|func|function|interface|let|struct|trait|type|var)\s+(?:mut\s+)?$/

const STRINGS: Record<"ts" | "go" | "rust", string> = {
	ts: String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|` + "`(?:[^`\\\\]|\\\\.)*`",
	go: String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)+'|` + "`[^`]*`",
	// a character is one letter or escape in quotes; `'a` without a closing quote is a lifetime
	rust: String.raw`b?"(?:[^"\\]|\\.)*"|r#*"[\s\S]*?"#*|b?'(?:[^'\\\n]|\\.[^'\n]*)'`,
}

const program = (lang: "ts" | "go" | "rust") =>
	new RegExp(
		String.raw`(?<comment>\/\/.*|\/\*[\s\S]*?\*\/)|(?<text>${STRINGS[lang]})|(?<attr>#!?\[[^\]\n]*\])|(?<life>'[a-z_]\w*)|(?<number>\b0[xob][\dA-Fa-f_]+\b|\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?(?:n|[iuf](?:8|16|32|64|128|size))?\b)|(?<name>${lang === "rust" ? String.raw`[A-Za-z_]\w*(?:!(?!=))?` : String.raw`[A-Za-z_$][\w$]*`})`,
		"g",
	)
const PROGRAM = { ts: program("ts"), go: program("go"), rust: program("rust") }

const programKind =
	(keywords: Set<string>): KindOf =>
	(g, s, after, before) => {
		if (g.comment !== undefined) return "comment"
		if (g.text !== undefined) return "text"
		if (g.attr !== undefined) return "keyword"
		if (g.life !== undefined) return "type"
		if (g.number !== undefined) return "number"
		if (s.endsWith("!")) return "call" // a macro in Rust: println!, json!
		if (keywords.has(s)) return "keyword"
		if (VALUES.has(s)) return "number"
		if (DEFINES.test(before)) return "def"
		if (after.startsWith("(") || /^\s*<[^>\n]*>\(/.test(after)) return "call"
		// a member with its value: `name: "x"` in TypeScript and Rust, `Name:` in Go
		if (/^\s*:(?![:=])/.test(after) && /[{,]\s*$|^\s*$/.test(before)) return "member"
		return TYPES.has(s) || /^[A-Z]/.test(s) ? "type" : undefined
	}

/** A comment starts at `#` at the start or after a space; a command is the first word of a line or a pipe. */
const SHELL =
	/(?<comment>(?<!\S)#.*)|(?<text>"(?:[^"\\\n]|\\.)*"|'[^'\n]*')|(?<var>\$\{[^}\n]*\}|\$\w+)|(?<flag>(?<!\S)--?[A-Za-z][\w-]*)|(?<word>[^\s|;&<>()"'$#]+)/g

const shellKind: KindOf = (g, s, _after, before) => {
	if (g.comment !== undefined) return "comment"
	if (g.text !== undefined) return "text"
	if (g.var !== undefined) return "var"
	if (g.flag !== undefined) return "type"
	if (/^\d/.test(s)) return "number"
	return /(?:^|[|;&])\s*$/.test(before) ? "call" : undefined
}

const YAML =
	/(?<comment>(?<!\S)#.*)|(?<text>"(?:[^"\\\n]|\\.)*"|'[^'\n]*')|(?<key>[\w./-]+(?=\s*:(?:\s|$)))|(?<number>(?<=[:\-[{,]\s+|[[,]\s*)-?\d+(?:\.\d+)?(?=\s*(?:[,}\]]|#|$)))|(?<word>\b(?:true|false|null|yes|no)\b)/gm

/** Keys carry the structure of YAML, so they get a colour of their own, not the white of members. */
const yamlKind: KindOf = (g) => {
	if (g.comment !== undefined) return "comment"
	if (g.text !== undefined) return "text"
	if (g.key !== undefined) return "call"
	return "number"
}

/** The code as HTML, in colour when its language is known here. */
export function codeHtml(text: string, lang?: CodeLang): string {
	switch (lang) {
		case "ts":
		case "go":
		case "rust":
			return paint(text, PROGRAM[lang], programKind(KEYWORDS[lang]))
		case "shell":
			return paint(text, SHELL, shellKind)
		case "yaml":
			return paint(text, YAML, yamlKind)
		case "json":
			return jsonHtml(text)
		case "datalog":
			return datalogHtml(text)
		default:
			return escape(text)
	}
}
