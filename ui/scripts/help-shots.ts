/**
 * Pictures of the app for the guides on the website, in each language of the site and dark like it: per
 * language `first-network-check.ts`, `acceptance.ts` (profile pq) and `invite-check.ts` with ACCEPTANCE_LANG,
 * ACCEPTANCE_DARK=1, ACCEPTANCE_HIDE_IDS=1 and ACCEPTANCE_HELP_SHOTS=website/public/shots/<lang>. The pictures
 * are checked in (the website is built without the app); each new set makes the history bigger, so take
 * them again only when the app changes visibly.
 *
 *   node scripts/help-shots.ts                    (builds app, command and Go engine first)
 *   node scripts/help-shots.ts --no-build fr it   (only these languages)
 *
 * The app must not be running; each script starts and ends it. A failed script is reported, the other
 * languages still run. Folders show in the pictures, so the scripts work in a short temp folder of their
 * own (SHOTS_TEMP, default C:\Temp\alligator-shots or /tmp/alligator-shots) instead of the user's, which
 * holds the user name.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { build, repo, ui } from "./app-driver.ts"

const LANGS = ["de", "en", "fr", "it", "es"]
const SCRIPTS: string[][] = [["first-network-check.ts"], ["acceptance.ts", "--profile", "pq"], ["invite-check.ts"]]

const argv = process.argv.slice(2)
const langs = argv.filter((a) => LANGS.includes(a))
if (!argv.includes("--no-build")) build()
const temp = process.env.SHOTS_TEMP ?? join(process.platform === "win32" ? "C:\\Temp" : "/tmp", "alligator-shots")
mkdirSync(temp, { recursive: true })
const failed: string[] = []
for (const lang of langs.length ? langs : LANGS) {
	const dir = join(repo, "website", "public", "shots", lang)
	mkdirSync(dir, { recursive: true })
	for (const [script, ...args] of SCRIPTS) {
		console.log(`\n=== ${lang}: ${script}`)
		const r = spawnSync(process.execPath, [join(ui, "scripts", script!), "--no-build", ...args], {
			cwd: ui,
			stdio: "inherit",
			env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, ACCEPTANCE_LANG: lang, ACCEPTANCE_DARK: "1", ACCEPTANCE_HIDE_IDS: "1", ACCEPTANCE_HELP_SHOTS: dir },
		})
		if (r.status !== 0) failed.push(`${lang} ${script}`)
	}
}
// files of a failed script stay for a look
if (!failed.length) {
	rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
}
console.log(failed.length ? `\nfailed: ${failed.join(", ")}; files in ${temp}` : "\nall pictures taken")
process.exit(failed.length ? 1 : 0)
