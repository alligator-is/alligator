/**
 * Writes the licenses of all software of others in what we ship as a program (PLANUNG LZ1, LZ2):
 *
 *   node scripts/licenses.ts [alligator] [app] [--target <triple>] [--out <folder>] [--check]
 *
 * - `alligator.txt`: the command `alligator`, a single file in the GitHub release;
 * - `app.txt`: the installer, so the app with its npm packages and the command that lies next to it.
 *
 * Both by default, into `src-tauri/licenses/` (not in Git); `scripts/bundle.ts` calls this. Ends with
 * exit code 1 when a package has a license that is not in `ALLOWED` (`licenses/spdx.ts`). `--check`
 * does the same, but writes nothing.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { cargoPackages, hostTriple, rustStd } from "./licenses/cargo.ts"
import { insidePackages, staticParts } from "./licenses/inside.ts"
import { npmPackages } from "./licenses/npm.ts"
import { normalize, type Pkg } from "./licenses/package.ts"
import { addMissingTexts, licenseProblems, renderLicenses, sortPackages } from "./licenses/render.ts"

const ui = join(dirname(fileURLToPath(import.meta.url)), "..")
const root = join(ui, "..")

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { target: { type: "string" }, out: { type: "string" }, check: { type: "boolean", default: false } },
})
const target = values.target ?? hostTriple()
const out = resolve(values.out ?? join(ui, "src-tauri", "licenses"))

/** What we ship, with its packages. */
const PRODUCTS: Record<string, { title: string, packages: () => Promise<Pkg[]> }> = {
	alligator: {
		title: "Licenses of the software in the command `alligator`",
		packages: async () => cargoPackages(root, ["alligator-is-cli"], target),
	},
	app: {
		title: "Licenses of the software in the Alligator app and the command `alligator` next to it",
		packages: async () => [...cargoPackages(root, ["alligator-ui", "alligator-is-cli"], target), ...await npmPackages(ui)],
	},
}

const products = positionals.length > 0 ? positionals : Object.keys(PRODUCTS)
const apache = normalize(readFileSync(join(root, "LICENSE-APACHE"), "utf8"))
for (const name of products) {
	const product = PRODUCTS[name]
	if (!product) throw new Error(`unknown: ${name} (known: ${Object.keys(PRODUCTS).join(", ")})`)
	const found = [rustStd(), ...staticParts(target), ...await product.packages()]
	const pkgs = sortPackages([...found, ...insidePackages(found, ui)])
	const problems = licenseProblems(pkgs)
	if (problems.length > 0) {
		console.error(`${name}:\n  ${problems.join("\n  ")}\nRead the license, then add it to ALLOWED in ui/scripts/licenses/spdx.ts or drop the package.`)
		process.exitCode = 1
		continue
	}
	const text = renderLicenses(`${product.title} (${target})`, addMissingTexts(pkgs, apache), pkgs.filter((p) => !p.licensed))
	if (!values.check) {
		mkdirSync(out, { recursive: true })
		writeFileSync(join(out, `${name}.txt`), text)
	}
	console.log(`${name}: ${pkgs.length} packages, ${Math.round(Buffer.byteLength(text) / 1024)} KiB, licenses ${values.check ? "checked" : `in ${join(out, `${name}.txt`)}`}`)
}
