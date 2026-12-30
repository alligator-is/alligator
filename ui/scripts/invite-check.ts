/**
 * Invitations `ali1…` in the real app (PLANUNG 68.6, step 4c.8), with two nodes on this computer:
 *
 * 1. Node A (Rust, 127.0.0.1, without mDNS) created and started in the app.
 * 2. "Jemanden einladen" at A: invitations are off → switched on (groups `chat`, `guests`), A restarted.
 * 3. Invitation 1 with the app key: QR code, link and how to pass it on.
 * 4. "Einem Netz beitreten" with it: node B created (app key and profile from the invitation), started,
 *    connected, accepted without a question.
 * 5. Invitation 2 (mutual): its link `alligator://invite/…` given to a second start of the app, which hands it
 *    to the running one; "Einladung annehmen" with B, again without a question.
 * 6. Invitation 3 from the command with `--confirm`: A asks (label, peer, groups), admitted there.
 * 7. Access → Invitations: redeemed by device; the second revoked (a used-up one then is gone).
 * 8. Access → Invitations: other groups for B from the third one (SPEC 2, PLANUNG GR1); B fetches the new token.
 * 9. Access → Network key: B excluded (a new key, its connection closed) and admitted again.
 * 10. Dialog "Eigenes Gerät hinzufügen" (picture only); nodes stopped, app closed.
 * 11. A link starts the app (Windows): the dialog shows it, the list of programs does not (PLANUNG RE7).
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
import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createIdentity, peerIdText } from "../../js/src/identity.ts"
import { act, APP, appProcesses, appReady, appRunning, build, exe, freePorts, head, helpShot, page, q, repo, restoreScheme, saveScheme, send, setLook, sleep, startApp, step, stepNo, stopApp, t, workspace } from "./app-driver.ts"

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
	const shown = await page<string>(`document.querySelector("[data-invite-way]").innerText`)
	assert.ok(shown.includes(t("inv.shareWay")) && !shown.includes(t("inv.shareDevice")), `how to pass it on: ${shown}`)
	assert.match(link, /^alligator:\/\/invite\/ali1[a-z0-9]+$/, `link: ${link.slice(0, 30)}`)
	assert.ok(link.length < 340, `short enough for a QR code: ${link.length}`)
	if (picture) await helpShot("pq", picture, `${dialog("data-invite-dialog")}`)
	await shot(`einladung-${o.label}`)
	await page(`A.click(${q(t("settings.close"))}, ${dialog("data-invite-dialog")})`)
	return link
}

/** The question at A while a redemption waits (`confirm`): label and group in it; admitted. */
async function admit(label: string): Promise<void> {
	const asked = await page<string>(`A.until(() => ${dialog("data-invite-confirm")}?.innerText, "question at A", 60000)`)
	assert.ok(asked.includes(label) && asked.includes("chat"), `question: ${asked}`)
	assert.ok(await page<boolean>(`!!document.querySelector("[data-invite-waiting]")`), "B waits")
	await shot("bestaetigen")
	await act(`A.click(${q(t("confirm.yes"))}, ${dialog("data-invite-confirm")})`, t("confirm.yesDone"))
}

/** Gives a link to a second start of the app: the running one shows "Einladung annehmen" with it. */
async function openLink(link: string, base: string): Promise<void> {
	const second = spawn(APP, [link], { stdio: "ignore", env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: join(base, "webview-second") } })
	const code = await new Promise<number | null>((res) => second.once("exit", res))
	assert.equal(code, 0, "the second start hands the link over and ends")
	await page(`A.until(() => ${dialog("data-accept-dialog")}, "dialog accept from the link").then(() => true)`)
	const text = await page<string>(`document.querySelector("[data-accept-dialog] textarea").value`)
	assert.equal(text, link, "the link in the dialog")
	await page(`A.until(() => document.querySelector("[data-accept-dialog] [data-invite-inspect]"), "invitation read").then(() => true)`)
}

/** The text of the dialog after accepting; closes nothing. */
async function acceptedText(attr: string): Promise<string> {
	await page(`A.until(() => document.querySelector("[${attr}] [data-invite-accepted]"), "accepted", 60000).then(() => true)`)
	return page<string>(`document.querySelector("[${attr}] [data-invite-accepted]").innerText`)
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
	const dirA = join(base, "node-a"), dirB = join(base, "node-b")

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
		await selectNode("node-a")
	})

	await step("Jemanden einladen bei A: Einladungen aus → einschalten (Gruppen chat und guests), Knoten neu gestartet", async () => {
		await workspace("workspace.access")
		await page(`A.click(${q(t("inv.title"))})`)
		await page(`A.until(() => ${dialog("data-invite-dialog")}?.querySelector("[data-invites-off]"), "invitations off").then(() => true)`)
		await shot("einladungen-aus")
		await page(`A.set(${q(t("inv.offOther"))}, "chat guests")`)
		await act(`A.click(${q(t("inv.enableRestart"))})`, t("inv.enabled"))
		await page(`A.until(() => ${dialog("data-invite-dialog")}?.querySelector("input[type=checkbox]") && !document.querySelector("[data-invites-off]"), "form after the restart", 60000).then(() => true)`)
		const config = JSON.parse(readFileSync(join(dirA, "node.json"), "utf8"))
		assert.deepEqual(config.invite, { groups: ["chat", "guests"] })
		assert.deepEqual(config.announce, [`/ip4/127.0.0.1/tcp/${portA}`], "other keys kept")
		await page(`A.click(${q(t("signing.cancel"))}, ${dialog("data-invite-dialog")})`)
	})

	const link1 = await step("Einladung 1 mit App-Key: QR-Code, Countdown, Link kopiert", () => invite({ label: "Bea", net: true }, "invite"))

	await step("Einem Netz beitreten mit Einladung 1: Knoten B angelegt, gestartet, verbunden, ohne Rückfrage angenommen", async () => {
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
		const done = await acceptedText("data-join-dialog")
		assert.ok(done.includes(t("accept.done")) && done.includes("chat"), `result: ${done}`)
		const configB = JSON.parse(readFileSync(join(dirB, "node.json"), "utf8"))
		assert.equal(configB.mdns, false, "B only on this computer")
		assert.equal(configB.profile ?? "pq", "pq")
		await shot("beigetreten")
		await page(`A.click(${q(t("wizard.toOverview"))})`)
	})

	await step("Einladung 2 (gegenseitig) bei A", async () => {
		await selectNode("node-a")
		const link = await invite({ label: "Link", mutual: true })
		writeFileSync(join(base, "link2.txt"), link)
	})

	await step("Link an einen zweiten Start der App: übergeben, B nimmt an, kein Gegen-Token", async () => {
		const link = readFileSync(join(base, "link2.txt"), "utf8")
		await selectNode("node-b")
		await openLink(link, base)
		const shown = await page<string>(`document.querySelector("[data-accept-dialog]").innerText`)
		assert.ok(shown.includes(t("accept.backOff")), "B has no invitations: no rights back")
		await helpShot("pq", "connect", dialog("data-accept-dialog"))
		await shot("annehmen")
		await page(`A.click(${q(t("accept.go"))}, ${dialog("data-accept-dialog")})`)
		const done = await acceptedText("data-accept-dialog")
		assert.ok(done.includes(t("accept.backNo")), `result: ${done}`)
		await shot("angenommen")
		await page(`A.click(${q(t("settings.close"))}, ${dialog("data-accept-dialog")})`)
	})

	await step("Einladung 3 vom Befehl mit --confirm: A fragt, zugelassen", async () => {
		const out = execFileSync(join(repo, "target", "debug", `alligator${exe}`),
			["--lang", "en", "invite", "create", "--node", join(dirA, "node.json"), "--group", "chat", "--confirm", "--label", "Frage"], { encoding: "utf8" })
		const link = /alligator:\/\/invite\/ali1[a-z0-9]+/.exec(out)?.[0]
		assert.ok(link, "link of the command")
		await selectNode("node-b")
		await openLink(link, base)
		await page(`A.click(${q(t("accept.go"))}, ${dialog("data-accept-dialog")})`)
		await admit("Frage")
		await acceptedText("data-accept-dialog")
		await page(`A.click(${q(t("settings.close"))}, ${dialog("data-accept-dialog")})`)
	})

	const peerB = peerIdText(createIdentity(new Uint8Array(Buffer.from(readFileSync(join(dirB, "node.seed"), "utf8").trim(), "hex")), "pq").peerId)
	/** The entry of B among the devices, and its line from the invitation with this note. */
	const deviceB = `document.querySelector(${q(`[data-access-section=devices] [data-device="${peerB}"]`)})`
	const line = (label: string) => `${deviceB}?.querySelector("[data-redemption=${label}]")`

	await step("Zugang → Geräte: B einmal mit drei Rechten; das zweite entziehen, die anderen bleiben (OF3)", async () => {
		await workspace("workspace.access")
		await page(`A.until(() => ["Bea", "Link", "Frage"].every((l) => ${deviceB}?.querySelector("[data-redemption=" + l + "]")), "one device with three rights", 30000).then(() => true)`)
		assert.equal(await page<number>(`document.querySelectorAll(${q(`[data-device="${peerB}"]`)}).length`), 1, "B stands there once")
		// all three are used up: they only show on request
		assert.equal(await page<number>(`document.querySelectorAll("[data-access-section=invites] [data-invite]").length`), 0, "no open invitation")
		await page(`(${deviceB}.scrollIntoView(), 1)`)
		await shot("geraete")
		await page(`document.querySelector("[data-invites-all]").click()`)
		await page(`A.until(() => document.querySelectorAll("[data-access-section=invites] [data-invite]").length === 3, "the used-up ones on request").then(() => true)`)
		await shot("list")
		await page(`${line("Link")}.querySelector("[data-revoke]").click()`)
		// B keeps the rights of the two others: the dialog says so, and B stays in the network unless the user wants otherwise
		await page(`A.until(() => document.querySelector("[data-revoke-rest='2']"), "two rights stay").then(() => true)`)
		assert.equal(await page<boolean>(`document.querySelector("input[data-netkey-exclude]").checked`), false, "not excluded while it keeps rights")
		await shot("entziehen")
		await act(`(async () => { (await A.until(() => document.querySelector("[data-netkey-do]:enabled"), "revoke")).click() })()`, t("access.revokedDone"))
		await page(`A.until(() => ${deviceB} && !${line("Link")}, "this right is gone").then(() => true)`)
		assert.ok(await page<boolean>(`!!${line("Bea")} && !!${line("Frage")}`), "the two others stay")
		// a used-up invitation without redemptions is gone at the node by itself; else "Löschen"
		const item = `[...document.querySelectorAll("[data-access-section=invites] [data-invite]")].find((e) => e.innerText.includes("Link"))`
		if (await page<boolean>(`!!${item}`)) {
			await page(`A.click(${q(t("inv.remove"))}, ${item})`)
			await act(`A.click(${q(t("view.sure"))}, ${item})`, t("inv.removed"))
			await page(`A.until(() => !${item}, "invitation deleted").then(() => true)`)
		}
		await shot("widerrufen")
	})

	await step("Zugang → Geräte: andere Gruppen für B aus der dritten Einladung, B holt die neue Berechtigung", async () => {
		const third = line("Frage")
		const held = () => readdirSync(join(dirB, "held")).filter((f) => /^[0-9a-f]{32}$/.test(f)).sort()
		const before = held()
		await page(`(async () => { (await A.until(() => ${third}?.querySelector("[data-groups]"), "change groups")).click(); return true })()`)
		await page(`A.until(() => ${dialog("data-regroup")}?.querySelector("input[type=checkbox]:checked"), "group of the invitation ticked").then(() => true)`)
		assert.ok(await page<boolean>(`!document.querySelector("[data-regroup-taken]")`), "nothing is taken away yet")
		await tick("guests", dialog("data-regroup"))
		await page(`(() => { [...${dialog("data-regroup")}.querySelectorAll("input[type=checkbox]")].find((i) => A.norm(i.closest("span, div")?.innerText ?? "").startsWith("chat")).click(); return true })()`)
		await page(`A.until(() => document.querySelector("[data-regroup-taken]"), "hint that it ends at once").then(() => true)`)
		await shot("gruppen")
		await act(`A.click(${q(t("inv.regroup"))}, ${dialog("data-regroup")})`, t("inv.regrouped"))
		await page(`A.until(() => ${third}?.querySelector("[data-own-group=guests]"), "own group in the list").then(() => true)`)
		const end = Date.now() + 15_000
		while (held().join() === before.join() && Date.now() < end) await sleep(100)
		const after = held()
		assert.equal(after.length, before.length, "one token for another")
		assert.equal(after.filter((f) => !before.includes(f)).length, 1, "B has fetched the new one")
	})

	await step("Zugang → Erweitert → Netzschlüssel: B ausgeschlossen (neuer Schlüssel) und wieder zugelassen", async () => {
		const leads = `document.querySelector("[data-details=netkey] [data-netkey=leads]")`
		await page(`A.details(${q(t("netkey.title"))})`)
		await page(`A.until(() => ${leads}, "A renews the key", 30000).then(() => true)`)
		assert.ok(!existsSync(join(dirA, "renewals.key")), "never renewed")
		const failures = [t("netkey.failed")]
		await page(`(${leads}.scrollIntoView(), 1)`)
		await page(`A.click(${q(t("netkey.excludeOpen"))}, ${leads})`)
		await page(`A.set(${q(t("netkey.peer"))}, ${q(peerB)})`)
		await shot("ausschliessen")
		await act(`(async () => { (await A.until(() => document.querySelector("[data-netkey-do]:enabled"), "exclude")).click() })()`, head("netkey.excludedDone"), failures)
		const out = `${leads}?.querySelector(${q(`[data-netkey-out="${peerB}"]`)})`
		await page(`A.until(() => ${out}, "B in the list").then(() => true)`)
		assert.ok(existsSync(join(dirA, "renewals.key")), "A has the new key")
		const text = await page<string>(`${leads}.innerText`)
		assert.ok(text.includes(head("netkey.next")), `from when the new key applies: ${text}`)
		await shot("ausgeschlossen")
		// the others hear of it with the next key, which A makes at once
		await page(`A.click(${q(t("netkey.back"))}, ${out})`)
		await act(`A.click(${q(t("view.sure"))}, ${out})`, t("netkey.backDone"), failures)
		await page(`A.until(() => !${out}, "B admitted again", 30000).then(() => true)`)
	})

	await step("Eigenes Gerät hinzufügen: alle Gruppen, 15 min, Hinweis zum Root-Tausch", async () => {
		await selectNode("node-a")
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
		for (const folder of ["node-a", "node-b"]) {
			await act(`(async () => { const o = await A.until(() => [...document.querySelectorAll("[role=option][data-node]")].find((o) => A.visible(o) && o.innerText.includes(${q(folder)}) && o.innerText.includes(${q(t("run.state.running"))})), "row ${folder}"); await A.click(${q(t("run.stop"))}, o) })()`, t("run.stopped"))
		}
	})
}

/** No app runs, and a link starts it. */
async function startWithLink(base: string): Promise<void> {
	if (process.platform !== "win32") return
	await step("Ein Link startet die App: im Dialog, aber nicht in der Liste der Programme", async () => {
		stopApp()
		for (let i = 0; i < 40 && appProcesses().length > 0; i++) await sleep(250)
		const link = "alligator://invite/ali1nurfuerdenversuch"
		await startApp(join(base, "webview-link"), [link])
		try {
			await appReady()
			await page(`A.until(() => ${dialog("data-accept-dialog")}, "dialog accept from the link").then(() => true)`)
			assert.equal(await page<string>(`document.querySelector("[data-accept-dialog] textarea").value`), link, "the link in the dialog")
			const running = appProcesses()
			assert.equal(running.length, 1, "only the app that got the link")
			assert.ok(!running[0]!.line.includes("ali1"), "the link is not in the list of programs")
		} finally {
			for (const p of appProcesses()) process.kill(p.pid)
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
	await setLook()
	await check(base)
	await startWithLink(base)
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
