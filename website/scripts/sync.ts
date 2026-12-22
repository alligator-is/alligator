/**
 * Copies the sources of the site (not checked in here): the specification (`spec/SPEC.md`)
 * and the help of the desktop app (`ui/src/texts/*.ts`, `ui/src/services/help.ts`) into
 * `.generated/`, and the app icon (`ui/src-tauri/icons/`) as logo into `public/brand/`.
 * `npm run build` and `npm run dev` run it first.
 *
 *   node scripts/sync.ts
 *
 * The repository is found through the environment variable ALLIGATOR_REPO (also read from
 * `.env.local`), relative to this folder; the default is `..`, the repository this site is in.
 * Only reads there.
 */
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { syncBrand } from "./sync-brand.ts"
import { syncHelp } from "./sync-help.ts"
import { syncSpec } from "./sync-spec.ts"

const OUT = ".generated"
const PUBLIC = "public"
const setting = process.env.ALLIGATOR_REPO || ".."
const repo = resolve(setting)

const needed = [["spec", "SPEC.md"], ["ui", "src", "texts"], ["ui", "src-tauri", "icons"]]
if (!needed.every((parts) => existsSync(join(repo, ...parts)))) {
	console.error(`sync: no alligator repository at ALLIGATOR_REPO=${setting} (needs spec/SPEC.md, ui/src/texts/, ui/src-tauri/icons/)`)
	process.exit(1)
}

const spec = syncSpec(repo, OUT)
const help = await syncHelp(repo, OUT)
const brand = syncBrand(repo, PUBLIC)
console.log(`sync: ${spec}; ${help}; ${brand}`)
