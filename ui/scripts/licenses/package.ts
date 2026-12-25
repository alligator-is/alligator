/** A package in a shipped program, and the license files that it brings along (PLANUNG LZ2). */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export type Pkg = {
	name: string
	version: string
	/** License expression as in the manifest; empty when there is none. */
	license: string
	/** Repository or website. */
	url: string
	/** Where exactly this version can be downloaded as source; `undefined` when it is not from a registry. */
	source?: string
	/** Who holds the copyright, for packages without a license file. */
	holder: string
	/** The texts of its license files, normalized (see {@link normalize}). */
	texts: string[]
	/** Whether one of them is a license, not only a notice. */
	licensed: boolean
}

const LICENSE = /^(un)?li[cs]en[cs]e|^copying/i
const NOTICE = /^(notice|copyright|third.?party)/i
/** Code and machine-readable files that only have such a name (`third_party.rs`, `LICENSE.spdx`). */
const NOT_TEXT = /\.(rs|c|h|cpp|js|mjs|cjs|ts|map|json|py|go|spdx|toml|yml|yaml)$/i

/** LF, no BOM, no blanks at line ends and no empty lines around: the same everywhere. */
export function normalize(text: string): string {
	return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/[ \t\f]+$/gm, "").replace(/^\n+|\n+$/g, "")
}

/** Old license files are not always UTF-8. */
function readText(file: string): string {
	const bytes = readFileSync(file)
	try {
		return normalize(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
	} catch {
		return normalize(new TextDecoder("windows-1252").decode(bytes))
	}
}

/**
 * The license files of a package folder, sorted by path. Subfolders count as well: there lies code
 * taken over from others, with its own license. `named` is the file the manifest names, if any.
 */
export function licenseFiles(dir: string, named?: string): { texts: string[], licensed: boolean } {
	const files: { path: string, license: boolean }[] = []
	const walk = (rel: string, all: boolean) => {
		for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
			const path = rel ? `${rel}/${e.name}` : e.name
			if (e.isDirectory()) {
				if (e.name !== "node_modules") walk(path, /^licen[cs]es$/i.test(e.name))
			} else if (path === named || !NOT_TEXT.test(e.name) && (all || LICENSE.test(e.name) || NOTICE.test(e.name))) {
				files.push({ path, license: path === named || all || LICENSE.test(e.name) })
			}
		}
	}
	walk("", false)
	files.sort((a, b) => a.path < b.path ? -1 : 1)
	const read = files.map((f) => ({ ...f, text: readText(join(dir, f.path)) })).filter((f) => f.text)
	return { texts: read.map((f) => f.text), licensed: read.some((f) => f.license) }
}

/** `git+https://host/x.git` and `git://…` as a link for people. */
export function link(url: string | undefined): string {
	return (url ?? "").replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/\.git$/, "")
}

/** Names without mail addresses; without names the people behind the repository. */
export function holderOf(authors: string[], url: string, name: string): string {
	const names = authors.map((a) => a.replace(/\s*[<(][^>)]*[>)]/g, "").trim()).filter(Boolean)
	return names.join(", ") || `the authors of ${url || name}`
}
