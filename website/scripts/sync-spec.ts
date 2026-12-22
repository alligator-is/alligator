import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** Copies `spec/SPEC.md` to `<out>/spec/SPEC.md` with LF line endings; returns a summary. */
export function syncSpec(repo: string, out: string): string {
	const text = readFileSync(join(repo, "spec", "SPEC.md"), "utf8").replace(/\r\n?/g, "\n").normalize("NFC")
	mkdirSync(join(out, "spec"), { recursive: true })
	writeFileSync(join(out, "spec", "SPEC.md"), text)
	const title = text.split("\n", 1)[0]?.replace(/^#\s*/, "") ?? ""
	return `spec "${title}" (${text.split("\n").length} lines)`
}
