/**
 * Builds the installer of the app (PLANUNG 61, step 5.5): the command `alligator` in release
 * mode, copied next to the app as Tauri's `externalBin` (name with the target triple), then the
 * Tauri bundler (NSIS on Windows) with `tauri.bundle.json` on top of `tauri.conf.json` (kept apart, so
 * that a plain `cargo build` does not need the binary). The installer also brings our licenses and
 * those of all software of others in it (`licenses.ts`, PLANUNG LZ2). Run from `ui/`: `npm run bundle`.
 *
 * Updates (SPEC 11.5): `ALLIGATOR_UPDATE_URL` and `ALLIGATOR_UPDATE_TRUST` (file from
 * `alligator release trust`) build the address and the release root into the app.
 */
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ui = join(dirname(fileURLToPath(import.meta.url)), "..")
const root = join(ui, "..")
const env: NodeJS.ProcessEnv = { ...process.env }
const trustFile = process.env.ALLIGATOR_UPDATE_TRUST
if (trustFile) {
	const trust = JSON.parse(readFileSync(trustFile, "utf8")) as { root?: string, rootPqKey?: string }
	if (!trust.root) throw new Error(`${trustFile}: no "root"`)
	env.ALLIGATOR_UPDATE_ROOT = trust.root
	if (trust.rootPqKey) env.ALLIGATOR_UPDATE_ROOT_PQ_KEY = trust.rootPqKey
	else delete env.ALLIGATOR_UPDATE_ROOT_PQ_KEY
}
const run = (cmd: string, args: string[], cwd: string) => execFileSync(cmd, args, { cwd, stdio: "inherit", env })

const triple = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)?.[1]?.trim()
if (!triple) throw new Error("rustc -vV gives no host triple")
const exe = process.platform === "win32" ? ".exe" : ""

// first: a license that is not on the list stops here, before the long build
run(process.execPath, [join(ui, "scripts", "licenses.ts"), "--target", triple], ui)
run("cargo", ["build", "--release", "-p", "alligator-is-cli"], root)
mkdirSync(join(ui, "src-tauri", "binaries"), { recursive: true })
copyFileSync(join(root, "target", "release", `alligator${exe}`), join(ui, "src-tauri", "binaries", `alligator-${triple}${exe}`))
run(process.execPath, [join(ui, "node_modules", "@tauri-apps", "cli", "tauri.js"), "build", "--config", join("src-tauri", "tauri.bundle.json"), ...process.argv.slice(2)], ui)
