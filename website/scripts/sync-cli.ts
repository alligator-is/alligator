import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cliTranslations, helpBlocks, helpTexts } from "../lib/cli-help.ts"

/** What the website takes from the command `alligator`, written to `<out>/cli.json`. */
export type CliSource = {
	/** Version of the crate `alligator-is-cli`. */
	version: string
	/** The text of `alligator` without arguments, in the languages the command has. */
	help: { de: string; en: string }
}

/** A string literal of Rust, without its quotes: escapes resolved, a `\` at a line end joins lines. */
function rustString(raw: string): string {
	return raw.replace(/\\(?:\r?\n\s*|u\{([0-9a-fA-F]+)\}|(.))/g, (whole, hex: string | undefined, c: string | undefined) => {
		if (hex) return String.fromCodePoint(parseInt(hex, 16))
		if (c === undefined) return ""
		const plain: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", "\\": "\\", '"': '"', "'": "'" }
		if (!(c in plain)) throw new Error(`cli/src/messages.rs: unknown escape ${whole}`)
		return plain[c]!
	})
}

const LITERAL = String.raw`"((?:[^"\\]|\\[^])*)"`

/**
 * Reads the help of `alligator` (key `help` in `cli/src/messages.rs`: key, German, English), fills in
 * the longest token lifetime (`{days}`, from `rust/src/issue.rs`) and the crate's version, and writes
 * `<out>/cli.json`; returns a summary, with how much of the help the translations on this site cover.
 */
export function syncCli(repo: string, out: string): string {
	const messages = readFileSync(join(repo, "cli", "src", "messages.rs"), "utf8")
	const entry = new RegExp(String.raw`\(\s*"help",\s*${LITERAL},\s*${LITERAL},?\s*\)`).exec(messages)
	if (!entry) throw new Error('cli/src/messages.rs: no entry ("help", German, English)')
	const days = /\bMAX_TOKEN_DAYS: i64 = (\d+);/.exec(readFileSync(join(repo, "rust", "src", "issue.rs"), "utf8"))?.[1]
	if (!days) throw new Error("rust/src/issue.rs: no MAX_TOKEN_DAYS")
	const version = /^version = "([^"]+)"/m.exec(readFileSync(join(repo, "cli", "Cargo.toml"), "utf8"))?.[1]
	if (!version) throw new Error("cli/Cargo.toml: no version")
	const text = (raw: string) => rustString(raw).replaceAll("{days}", days).replace(/\r\n?/g, "\n")
	const source: CliSource = { version, help: { de: text(entry[1]!), en: text(entry[2]!) } }
	mkdirSync(out, { recursive: true })
	writeFileSync(join(out, "cli.json"), `${JSON.stringify(source, null, "\t")}\n`)
	const english = helpTexts(helpBlocks(source.help.en))
	const cover = Object.entries(cliTranslations()).map(([lang, t]) => `${lang} ${english.filter((s) => s in t).length}/${english.length}`)
	return `cli: ${version}, ${helpBlocks(source.help.en).filter((b) => b.kind === "command").length} commands (translations ${cover.join(", ")})`
}
