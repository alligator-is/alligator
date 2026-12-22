import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { signatureWithoutPlanning, withoutPlanning } from "./api-clean.ts"
import { goLibrary } from "./api-go.ts"
import { rustLibrary } from "./api-rust.ts"
import { tsLibrary } from "./api-ts.ts"

/**
 * Reads the public API of the three libraries from their sources (`js/src`, `go`, `rust/src`)
 * and writes `<out>/api.json` for the API reference, without the references to the planning;
 * returns a summary.
 */
export function syncApi(repo: string, out: string): string {
	const libraries = [tsLibrary(repo), goLibrary(repo), rustLibrary(repo)].map((l) => ({
		...l,
		doc: withoutPlanning(l.doc),
		modules: l.modules.map((m) => ({ ...m, doc: withoutPlanning(m.doc), items: m.items.map((i) => ({ ...i, doc: withoutPlanning(i.doc), signature: signatureWithoutPlanning(i.signature) })) })),
	}))
	mkdirSync(out, { recursive: true })
	writeFileSync(join(out, "api.json"), JSON.stringify({ libraries }))
	const count = (l: (typeof libraries)[number]) => l.modules.reduce((n, m) => n + m.items.length, 0)
	return `api: ${libraries.map((l) => `${l.name} ${count(l)} in ${l.modules.length}`).join(", ")}`
}
