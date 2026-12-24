/**
 * "Set up a first network" in the real app, in a fresh temp folder:
 *
 * 1. The empty overview offers the wizard.
 * 2. The wizard: a folder, the suggested passphrase, "Advanced" opened; set up with the defaults.
 * 3. The result: master key, app key, the passphrase to keep and the backup; left without keeping it.
 * 4. The node stopped and the master key locked in the app; app closed.
 *
 *   node scripts/first-network-check.ts            (builds app and command first)
 *   node scripts/first-network-check.ts --no-build
 *   ACCEPTANCE_HELP_SHOTS=1 node scripts/first-network-check.ts   (the picture of the guide "start" into ui/public/help)
 *
 * With ACCEPTANCE_HELP_SHOTS=<folder> also the pictures of steps 3 and 4 (`scripts/help-shots.ts`). The app
 * must not be running. It registers the scheme `alligator` for itself when it starts; the script puts back
 * what was registered before (on Windows).
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { act, APP, appReady, appRunning, build, helpShot, page, q, restoreScheme, saveScheme, setLook, sleep, startApp, step, stepNo, stopApp, t, workspace } from "./app-driver.ts"

const argv = process.argv.slice(2)
const dialog = `[...document.querySelectorAll("[role=dialog]")].find(A.visible)`

async function check(base: string): Promise<void> {
	const dir = join(base, "network")

	await step("Leere Übersicht bietet „Erstes Netz einrichten“", async () => {
		await workspace("workspace.overview")
		await page(`A.until(() => document.querySelector("[data-empty=overview]"), "empty overview")`)
		await helpShot("pq", "start")
	})

	await step("Assistent: Ordner, vorgeschlagene Passphrase, „Erweitert“; einrichten", async () => {
		await page(`A.click(${q(t("wizard.open"))})`)
		await page(`A.until(() => ${dialog}, "wizard")`)
		await page(`A.set(${q(t("wizard.dir"))}, ${q(dir)})`)
		// the suggested passphrase is in the field already
		assert.ok((await page<string>(`A.field(${q(t("signing.passphrase"))}).value`)).length >= 12, "suggested passphrase")
		await page(`A.click(${q(t("wizard.advanced"))}, ${dialog})`)
		await page(`A.until(() => ${dialog}.innerText.includes(${q(t("wizard.profilePq"))}), "advanced part")`)
		await helpShot("pq", "start-3", dialog)
		await page(`A.click(${q(t("wizard.create"))}, ${dialog})`)
		await page(`A.until(() => document.querySelector("[data-wizard=done]"), "network set up", 180000)`)
	})

	await step("Ergebnis: Hauptschlüssel, App-Key, Passphrase aufbewahren, Sicherung; verlassen", async () => {
		await page(`A.until(() => document.querySelector("[data-card=passphrase]"), "passphrase to keep")`)
		await helpShot("pq", "start-4", dialog)
		await page(`A.click(${q(t("wizard.toOverview"))}, ${dialog})`)
		// the passphrase was not kept: the wizard asks once more
		await page(`A.click(${q(t("wizard.leaveAnyway"))}, ${dialog})`)
		await page(`A.until(() => !${dialog}, "wizard closed")`)
		assert.ok(existsSync(dir) && readdirSync(dir).length > 0, "files of the network")
	})

	await step("Knoten stoppen, Hauptschlüssel sperren", async () => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		const running = `[...document.querySelectorAll("[role=option][data-node]")].find((o) => A.visible(o) && o.innerText.includes(${q(t("run.state.running"))}))`
		await page(`A.until(() => ${running}, "the new node runs", 60000)`)
		await act(`(async () => { await A.click(${q(t("run.stop"))}, ${running}) })()`, t("run.stopped"))
		await workspace("workspace.access")
		await page(`A.details(${q(t("details.keys"))})`)
		await act(`A.click(${q(t("signing.lock"))})`, t("signing.locked"))
	})
}

// ---------------------------------------------------------------------------------------------

if (appRunning()) {
	console.error("Die App läuft schon – bitte beenden (sonst fehlt der DevTools-Port).")
	process.exit(2)
}
if (!argv.includes("--no-build")) build(false)
assert.ok(existsSync(APP), `missing ${APP}`)
const base = mkdtempSync(join(tmpdir(), "alligator-first-network-"))
const scheme = saveScheme(base)
let failed = false
try {
	await startApp(join(base, "webview"))
	await appReady()
	await setLook()
	await check(base)
	console.log(`\nErstes Netz in der App eingerichtet (${stepNo} Schritte)`)
} catch (e) {
	failed = true
	console.error(`\n${(e as Error).message}`)
} finally {
	stopApp()
	await sleep(1000)
	restoreScheme(scheme)
	// the app's processes may hold files a moment longer
	if (!failed) try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }) } catch { console.error(`nicht gelöscht: ${base}`) }
	else console.error(`Dateien der Prüfung: ${base}`)
}
process.exit(failed ? 1 : 0)
