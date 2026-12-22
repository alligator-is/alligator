/**
 * Copies the sources of the site into `.generated/` (not checked in): the specification
 * (`spec/SPEC.md`) and the help of the desktop app (`ui/src/texts/*.ts`,
 * `ui/src/services/help.ts`). `npm run build` and `npm run dev` run it first.
 *
 *   node scripts/sync.ts
 *
 * The repository is found through the environment variable ALLIGATOR_REPO (also read from
 * `.env.local`), relative to this folder; the default is `..`, the repository this site is in.
 * Only reads there.
 */
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { syncHelp } from "./sync-help.ts"
import { syncSpec } from "./sync-spec.ts"

const OUT = ".generated"
const setting = process.env.ALLIGATOR_REPO || ".."
const repo = resolve(setting)

if (!existsSync(join(repo, "spec", "SPEC.md")) || !existsSync(join(repo, "ui", "src", "texts"))) {
	console.error(`sync: no alligator repository at ALLIGATOR_REPO=${setting} (needs spec/SPEC.md and ui/src/texts/)`)
	process.exit(1)
}

const spec = syncSpec(repo, OUT)
const help = await syncHelp(repo, OUT)
console.log(`sync: ${spec}; ${help}`)
