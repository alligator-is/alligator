/**
 * Invitations `ali1…` in the real app (PLANUNG 68.6, step 4c.8), with two nodes on this computer:
 *
 * 1. Node A (Rust, 127.0.0.1, without mDNS) created and started in the app.
 * 2. "Jemanden einladen" at A: invitations are off → switched on (group `chat`, with confirmation), A restarted.
 * 3. Invitation 1 with the app key: QR code and link.
 * 4. "Einem Netz beitreten" with it: node B created (app key and profile from the invitation), started,
 *    connected; A asks with the comparison number, the same number shows at B; confirmed.
 * 5. Invitation 2 (mutual): its link `alligator://invite/…` given to a second start of the app, which hands it
 *    to the running one; "Einladung annehmen" with B, confirmed with the number.
 * 6. Access → Invitations: both redeemed by device; the second revoked (a used-up one then is gone).
 * 7. Dialog "Eigenes Gerät hinzufügen" (picture only); nodes stopped, app closed.
 *
 *   node scripts/invite-check.ts                       (builds app and command first)
 *   node scripts/invite-check.ts --no-build
 *   ACCEPTANCE_HELP_SHOTS=1 node scripts/invite-check.ts   (pictures for the guides into ui/public/help)
 *   INVITE_SHOTS=<folder> node scripts/invite-check.ts      (pictures of every step into the folder)
 *
 * The app must not be running. It registers the scheme `alligator` for itself when it starts; the script puts
 * back what was registered before (on Windows).
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { act, APP, appReady, appRunning, build, detectLang, freePorts, head, helpShot, page, q, restoreScheme, saveScheme, send, sleep, startApp, step, stepNo, stopApp, t, workspace } from "./app-driver.ts"

const argv = process.argv.slice(2)
const SHOTS = process.env.INVITE_SHOTS ?? ""
const APP_KEY = "einladung-pruefung"
/** A picture of the whole window into `INVITE_SHOTS`. */
async function shot(name: string): Promise<void> {
	if (!SHOTS) return
	await sleep(400)
	const r = await send("Page.captureScreenshot", { format: "png" })
	mkdirSync(SHOTS, { recursive: true })
	writeFileSync(join(SHOTS, `${String(stepNo).padStart(2, "0")}-${name}.png`), Buffer.from(r.result.data, "base64"))
}

/** The visible dialog with this `data-…` attribute (as code for the page). */
const dialog = (attr: string) => `[...document.querySelectorAll("[${attr}]")].find(A.visible)`

/** Ticks the checkbox whose label starts with `name` (the labels carry the methods of the group behind it). */
const tick = (name: string, root: string) => page(`(async () => {
	const box = await A.until(() => [...${root}.querySelectorAll("input[type=checkbox]")].find((i) => A.norm(i.closest("span, div")?.innerText ?? "").startsWith(${q(name)})), "checkbox ${name}")
	if (!box.checked) box.click()
	return true
})()`)

/** Copies the link of a new invitation like a person would (the button "copy" next to it). */
async function copyLink(): Promise<string> {
	await page(`(() => { window.__copied = ""; navigator.clipboard.writeText = async (x) => { window.__copied = x }; return true })()`)
	await page(`A.click(${q(t("signing.copy"))}, ${dialog("data-invite-created")})`)
	return page<string>(`A.until(() => window.__copied, "copied link")`)
}

/** Creates an invitation at the selected node; the link. */
async function invite(o: { label: string, net?: boolean, mutual?: boolean }, picture?: string): Promise<string> {
	await workspace("workspace.access")
	await page(`A.click(${q(t("inv.title"))})`)
	await page(`A.until(() => ${dialog("data-invite-dialog")}?.querySelector("input[type=checkbox]"), "form of the invitation").then(() => true)`)
	await tick("chat", dialog("data-invite-dialog"))
	await page(`A.set(${q(t("inv.label"))}, ${q(o.label)})`)
	if (o.mutual) await page(`(() => { const s = [...${dialog("data-invite-dialog")}.querySelectorAll("input[role=switch]")].find((i) => i.closest("div")?.innerText.includes(${q(t("inv.mutual"))})); if (!s.checked) s.click(); return true })()`)
	if (o.net) {
		await page(`A.click(${q(t("wizard.advanced"))}, ${dialog("data-invite-dialog")})`)
		await page(`(async () => { const s = await A.until(() => [...${dialog("data-invite-dialog")}.querySelectorAll("input[role=switch]")].find((i) => i.closest("div")?.innerText.includes(${q(t("inv.net"))})), "switch app key"); if (!s.checked) s.click(); return true })()`)
	}
	await page(`A.click(${q(t("inv.create"))})`)
	await page(`A.until(() => ${dialog("data-invite-created")}?.querySelector("[data-invite-qr]")?.complete, "QR code", 30000).then(() => true)`)
	const left = await page<string>(`document.querySelector("[data-invite-left]").innerText`)
	assert.ok(left.includes(head("inv.validFor")), `still valid: ${left}`)
	await sleep(800)
	assert.ok(!await page<boolean>(`!!document.querySelector("[data-invite-noaddr]")`), "the invitation has an address")
	const link = await copyLink()
	assert.match(link, /^alligator:\/\/invite\/ali1[a-z0-9]+$/, `link: ${link.slice(0, 30)}`)
	assert.ok(link.length < 340, `short enough for a QR code: ${link.length}`)
	if (picture) await helpShot("pq", picture, `${dialog("data-invite-dialog")}`)
	await shot(`einladung-${o.label}`)
	await page(`A.click(${q(t("settings.close"))}, ${dialog("data-invite-dialog")})`)
	return link
}

/** The comparison number at both ends while a redemption waits: the same, then confirmed at A. */
async function confirmBoth(): Promise<string> {
	const atB = await page<string>(`A.until(() => document.querySelector("[data-invite-waiting] [data-sas]")?.dataset.sas, "number at B", 60000)`)
	const atA = await page<string>(`A.until(() => document.querySelector("[data-invite-confirm] [data-sas]")?.dataset.sas, "question at A", 60000)`)
	assert.match(atA, /^\d{3} \d{3}$/, `number: ${atA}`)
	assert.equal(atA, atB, "the same number at both ends")
	await shot("bestaetigen")
	await act(`A.click(${q(t("confirm.yes"))}, ${dialog("data-invite-confirm")})`, t("confirm.yesDone"))
	return atA
}

/** Selects a node by its folder in "Nodes" (the invite and accept dialogs take the selected one). */
async function selectNode(folder: string): Promise<void> {
	await workspace("workspace.network")
	await page(`A.panel(${q(t("nodes.title"))})`)
	await page(`(async () => { const o = await A.until(() => [...document.querySelectorAll("[role=option][data-node]")].find((o) => A.visible(o) && o.innerText.includes(${q(folder)}) && o.innerText.includes(${q(t("run.state.running"))})), "row ${folder}", 60000); o.click() })()`)
	await sleep(300)
}

async function check(base: string): Promise<void> {
	const [portA] = await freePorts(1)
	const dirA = join(base, "knoten-a"), dirB = join(base, "knoten-b")

	await step("Knoten A anlegen und starten (Rust, nur 127.0.0.1, ohne mDNS)", async () => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		await page(`A.click(${q(t("nodes.newOne"))})`)
		await page(`A.until(() => { try { return !!A.field(${q(t("run.dir"))}) } catch { return false } }, "form new node").then(() => true)`)
		await page(`A.set(${q(t("run.dir"))}, ${q(dirA)})`)
		await page(`A.set(${q(t("run.appKey"))}, ${q(APP_KEY)})`)
		await page(`A.radio("pq")`)
		await page(`A.set(${q(t("run.listen"))}, ${q(`/ip4/127.0.0.1/tcp/${portA}`)})`)
		await act(`A.click(${q(t("run.createStart"))})`, t("run.created"))
		const config = JSON.parse(readFileSync(join(dirA, "node.json"), "utf8"))
		assert.equal(config.mdns, false)
		// a node only on this computer has no public address for its record, so none for invitations
		// (EL7): announced by hand like an admin would for two nodes on one computer; read at the restart
		writeFileSync(join(dirA, "node.json"), JSON.stringify({ ...config, announce: [`/ip4/127.0.0.1/tcp/${portA}`] }, null, "\t") + "\n")
		await selectNode("knoten-a")
	})

	await step("Jemanden einladen bei A: Einladungen aus → einschalten (Gruppe chat, mit Bestätigung), Knoten neu gestartet", async () => {
		await workspace("workspace.access")
		await page(`A.click(${q(t("inv.title"))})`)
		await page(`A.until(() => ${dialog("data-invite-dialog")}?.querySelector("[data-invites-off]"), "invitations off").then(() => true)`)
		await shot("einladungen-aus")
		await page(`A.set(${q(t("inv.offOther"))}, "chat")`)
		await act(`A.click(${q(t("inv.enableRestart"))})`, t("inv.enabled"))
		await page(`A.until(() => ${dialog("data-invite-dialog")}?.querySelector("input[type=checkbox]") && !document.querySelector("[data-invites-off]"), "form after the restart", 60000).then(() => true)`)
		const config = JSON.parse(readFileSync(join(dirA, "node.json"), "utf8"))
		assert.deepEqual(config.invite, { groups: ["chat"], confirm: true })
		assert.deepEqual(config.announce, [`/ip4/127.0.0.1/tcp/${portA}`], "other keys kept")
		await page(`A.click(${q(t("signing.cancel"))}, ${dialog("data-invite-dialog")})`)
	})

	const link1 = await step("Einladung 1 mit App-Key: QR-Code, Countdown, Link kopiert", () => invite({ label: "Bea", net: true }, "invite"))

	await step("Einem Netz beitreten mit Einladung 1: Knoten B angelegt, gestartet, verbunden; Zahl bei A und B gleich, bestätigt", async () => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		if (!await page<boolean>(`!!document.querySelector("[data-connect-device]")`)) await page(`A.click(${q(t("nodes.connectDevice"))})`)
		await page(`A.click(${q(t("join.title"))}, document.querySelector("[data-connect-device]"))`)
		await page(`A.until(() => ${dialog("data-join-dialog")}, "wizard join").then(() => true)`)
		await page(`A.set(${q(t("accept.text"))}, ${q(link1)})`)
		await page(`A.set(${q(t("wizard.dir"))}, ${q(dirB)})`)
		await page(`A.until(() => document.querySelector("[data-join-dialog] [data-invite-inspect]"), "invitation read").then(() => true)`)
		await shot("beitreten")
		await page(`A.click(${q(t("join.go"))}, ${dialog("data-join-dialog")})`)
		await confirmBoth()
		await page(`A.until(() => document.querySelector("[data-join-dialog] [data-invite-accepted]"), "accepted", 60000).then(() => true)`)
		const done = await page<string>(`document.querySelector("[data-join-dialog] [data-invite-accepted]").innerText`)
		assert.ok(done.includes(t("accept.done")) && done.includes("chat"), `result: ${done}`)
		const configB = JSON.parse(readFileSync(join(dirB, "node.json"), "utf8"))
		assert.equal(configB.mdns, false, "B only on this computer")
		assert.equal(configB.profile ?? "pq", "pq")
		await shot("beigetreten")
		await page(`A.click(${q(t("wizard.toOverview"))})`)
	})

	await step("Einladung 2 (gegenseitig) bei A", async () => {
		await selectNode("knoten-a")
		const link = await invite({ label: "Link", mutual: true })
		writeFileSync(join(base, "link2.txt"), link)
	})

	await step("Link an einen zweiten Start der App: übergeben, B nimmt an, Zahl bestätigt, kein Gegen-Token", async () => {
		const link = readFileSync(join(base, "link2.txt"), "utf8")
		await selectNode("knoten-b")
		const second = spawn(APP, [link], { stdio: "ignore", env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: join(base, "webview-second") } })
		const code = await new Promise<number | null>((res) => second.once("exit", res))
		assert.equal(code, 0, "the second start hands the link over and ends")
		await page(`A.until(() => ${dialog("data-accept-dialog")}, "dialog accept from the link").then(() => true)`)
		const text = await page<string>(`document.querySelector("[data-accept-dialog] textarea").value`)
		assert.equal(text, link, "the link in the dialog")
		await page(`A.until(() => document.querySelector("[data-accept-dialog] [data-invite-inspect]"), "invitation read").then(() => true)`)
		const shown = await page<string>(`document.querySelector("[data-accept-dialog]").innerText`)
		assert.ok(shown.includes(t("accept.backOff")), "B has no invitations: no rights back")
		await helpShot("pq", "connect", dialog("data-accept-dialog"))
		await shot("annehmen")
		await page(`A.click(${q(t("accept.go"))}, ${dialog("data-accept-dialog")})`)
		await confirmBoth()
		await page(`A.until(() => document.querySelector("[data-accept-dialog] [data-invite-accepted]"), "accepted", 60000).then(() => true)`)
		const done = await page<string>(`document.querySelector("[data-accept-dialog] [data-invite-accepted]").innerText`)
		assert.ok(done.includes(t("accept.backNo")), `result: ${done}`)
		await shot("angenommen")
		await page(`A.click(${q(t("settings.close"))}, ${dialog("data-accept-dialog")})`)
	})

	await step("Zugang → Einladungen: beide eingelöst; die zweite widerrufen (danach weg)", async () => {
		await workspace("workspace.access")
		const item = (label: string) => `[...document.querySelectorAll("[data-access-section=invites] [data-invite]")].find((e) => e.innerText.includes(${q(label)}))`
		await page(`A.until(() => ${item("Bea")}?.querySelector("[data-redemption]") && ${item("Link")}?.querySelector("[data-redemption]"), "both redeemed", 30000).then(() => true)`)
		await page(`(${item("Bea")}.scrollIntoView(), 1)`)
		await shot("liste")
		await page(`A.click(${q(t("inv.revoke"))}, ${item("Link")})`)
		await act(`A.click(${q(t("view.sure"))}, ${item("Link")})`, head("inv.revoked"))
		// a used-up invitation without redemptions is gone at the node by itself; else "Löschen"
		await page(`A.until(() => !${item("Link")}?.querySelector("[data-redemption]"), "redemption gone").then(() => true)`)
		if (await page<boolean>(`!!${item("Link")}`)) {
			await page(`A.click(${q(t("inv.remove"))}, ${item("Link")})`)
			await act(`A.click(${q(t("view.sure"))}, ${item("Link")})`, t("inv.removed"))
			await page(`A.until(() => !${item("Link")}, "invitation deleted").then(() => true)`)
		}
		assert.ok(await page<boolean>(`!!${item("Bea")}.querySelector("[data-redemption]")`), "the first one stays")
		await shot("widerrufen")
	})

	await step("Eigenes Gerät hinzufügen: alle Gruppen, 15 min, Hinweis zum Root-Tausch", async () => {
		await selectNode("knoten-a")
		await workspace("workspace.access")
		await page(`A.click(${q(t("access.moreInvite"))})`)
		await page(`A.click(${q(t("inv.deviceTitle"))})`)
		await page(`A.until(() => ${dialog("data-invite-dialog")}?.querySelector("input[type=checkbox]:checked"), "groups ticked").then(() => true)`)
		const text = await page<string>(`${dialog("data-invite-dialog")}.innerText`)
		assert.ok(text.includes(t("inv.deviceHint").slice(0, 40)), "device hint")
		await helpShot("pq", "device", dialog("data-invite-dialog"))
		await shot("eigenes-geraet")
		await page(`A.click(${q(t("signing.cancel"))}, ${dialog("data-invite-dialog")})`)
	})

	await step("Knoten stoppen", async () => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		await page(`(async () => { for (let i = 0; i < 20; i++) { const b = [...document.querySelectorAll("button[aria-label]")].find((b) => A.visible(b) && b.getAttribute("aria-label") === ${q(t("nodes.disconnect"))}); if (!b) break; b.click(); await A.sleep(300) } })()`)
		for (const folder of ["knoten-a", "knoten-b"]) {
			await act(`(async () => { const o = await A.until(() => [...document.querySelectorAll("[role=option][data-node]")].find((o) => A.visible(o) && o.innerText.includes(${q(folder)}) && o.innerText.includes(${q(t("run.state.running"))})), "row ${folder}"); await A.click(${q(t("run.stop"))}, o) })()`, t("run.stopped"))
		}
	})
}

// ---------------------------------------------------------------------------------------------

if (appRunning()) {
	console.error("Die App läuft schon – bitte beenden (sonst fehlt der DevTools-Port).")
	process.exit(2)
}
if (!argv.includes("--no-build")) build(false)
assert.ok(existsSync(APP), `missing ${APP}`)
const base = mkdtempSync(join(tmpdir(), "alligator-invite-check-"))
const scheme = saveScheme(base)
let failed = false
try {
	await startApp(join(base, "webview"))
	await appReady()
	await detectLang()
	await check(base)
	console.log(`\nEinladungen in der App geprüft (${stepNo} Schritte)`)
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
