/**
 * Acceptance of phase 5 (PLANUNG 61, step 5.6) in the real app: root → token → managing nodes in
 * TS, Go and Rust, only through the app's own panels. The script starts the app with a DevTools port
 * on 127.0.0.1 (WebView2), clicks and types like a person and reads what the app shows; files are
 * read only where a person would copy a value (root ID file, token file, revocation file).
 *
 * Per profile (pq, then classic), in a fresh temp folder:
 * 1. Access → Manage master keys: a new root file.
 * 2. Nodes → New: three nodes with this root on 127.0.0.1 (the app writes `"mdns": false` for them);
 *    TS (own program with `hello`) and Go stopped and started again with their engine; each connects by itself.
 * 3. Managing over the local transport (details in the middle): roots, a config change; streams with
 *    files on TS; the QR ticket; reachability on TS and a connection Go keeps to it.
 * 4. Access: per node a group "admins" (prefix `admin.`) and a permission signed by hand for this app
 *    with it (and `hello` on TS), copied from the dialog (More ways to invite → sign by hand; invitations
 *    `ali1…` between two nodes are checked by `invite-check.ts`).
 * 5. Connect a device (Advanced): without permission refused; with the connection code connected, `admin.status`
 *    and `hello` allowed, `admin.roots.*` 403 (takeover protection, SPEC 11.1).
 * 6. Access → Revoke: the three permissions; then every call over the open connections 403 (SPEC 8.10).
 * 7. The overview; everything closed, nodes stopped, root locked.
 *
 *   npm run acceptance                              (builds app, command and Go engine first)
 *   npm run acceptance -- --no-build --profile pq
 *   ACCEPTANCE_HELP_SHOTS=1 npm run acceptance   (pictures for the help guides into ui/public/help, then build again)
 *   ACCEPTANCE_LANG=fr ACCEPTANCE_LIGHT=1 npm run acceptance   (the app in French and light)
 *
 * The app must not be running (WebView2 would reuse its browser process without the DevTools port), except
 * with ACCEPTANCE_BESIDE=1, which builds one with folders of its own. With --no-build set it as in the build.
 * Nodes listen only on 127.0.0.1.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { act, APP, appReady, appRunning, build, exe, freePorts, head, helpShot, L, page, q, repo, restoreScheme, saveScheme, send, setLook, sleep, startApp, step, stepNo, stopApp, t, workspace } from "./app-driver.ts"
import { TEXTS } from "../src/texts.ts"

const GO_ENGINE = join(repo, "go", "bin", `alligator-node${exe}`)
const PASSPHRASE = "abnahme-passphrase-5.6"
const APP_KEY = "abnahme"

const argv = process.argv.slice(2)
const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const profiles = (opt("--profile") ? [opt("--profile")] : ["pq", "classic"]) as Array<"pq" | "classic">

type Lang = "ts" | "go" | "rust"
const LANGS: Lang[] = ["ts", "go", "rust"]
type NodeInfo = { lang: Lang, dir: string, json: string, peer: string, addr: string, ticket: string }

/** An old name in the list of methods is checked, but it does not belong in the pictures of the help. */
const OLD_NAME = !process.env.ACCEPTANCE_HELP_SHOTS

/** An own program with own methods, as in a service from `alligator new`. */
const PROGRAM = `import { renamedFrom, runNode } from ${JSON.stringify(pathToFileURL(join(repo, "js", "src", "main.ts")).href)}
const methods = [
	{
		name: "hello",
		id: 8,
		describe: { desc: { en: "greets", de: "begrüßt" }, args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "str" } },
		handler: (c) => "hi " + c.args[0],
	},
	{
		name: "upload",
		id: 9,
		kind: 1,
		describe: { desc: "counts the bytes of a file", args: { t: "tuple", elems: [] }, input: { t: "bytes" }, result: { t: "uint" } },
		stream: async (c, input) => {
			let n = 0
			for await (const b of input) n += b.length
			return n
		},
	},
	{
		name: "download",
		id: 10,
		kind: 2,
		describe: { desc: "n bytes in pieces", args: { t: "tuple", elems: [{ t: "uint", desc: "bytes" }] }, item: { t: "bytes" }, result: { t: "uint" } },
		stream: async (c, input, out) => {
			const n = Number(c.args[0])
			for (let i = 0; i < n; i += 1000) await out(new Uint8Array(Math.min(1000, n - i)).fill(i % 251))
			return n
		},
	},
]
${OLD_NAME ? 'methods.push(renamedFrom(methods[0], "greet", 11))' : ""}
const node = await runNode(process.argv[2], { methods })
console.log("Node " + node.peer + " is running.")
`

/** Fills the argument form of the selected method (one field per element, `data-arg`). */
async function formArgs(method: string, args: unknown[]): Promise<void> {
	await page(`(async () => {
		const form = await A.until(() => [...document.querySelectorAll("[data-form]")].find((f) => A.visible(f) && f.dataset.form === ${q(method)}), "form of ${method}")
		const args = ${q(args)}
		args.forEach((v, i) => {
			const el = form.querySelector('[data-arg="' + i + '"] input, [data-arg="' + i + '"] textarea')
			if (!el) throw new Error("no field " + i)
			const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
			Object.getOwnPropertyDescriptor(proto, "value").set.call(el, typeof v === "string" ? v : JSON.stringify(v))
			el.dispatchEvent(new Event("input", { bubbles: true }))
		})
		return true
	})()`)
	await sleep(150)
}

const ENGINE_LABEL: Record<Lang, string> = { ts: "Node.js", go: "Go", rust: "Rust" }

async function acceptance(profile: "pq" | "classic", base: string): Promise<void> {
	console.log(`\nProfil ${profile}`)
	const dir = join(base, profile)
	mkdirSync(dir, { recursive: true })
	const rootFile = join(dir, "network.root")
	writeFileSync(join(dir, "hello.ts"), PROGRAM)
	const ports = await freePorts(LANGS.length)

	// 1. a fresh root, in "Access" → "Manage master keys"
	const rootId = await step("Hauptschlüssel neu erstellen (Zugang → Hauptschlüssel verwalten)", async () => {
		await workspace("workspace.access")
		await page(`A.details(${q(t("details.keys"))})`)
		await page(`A.radio(${q(t("signing.modeCreate"))})`)
		await page(`A.set(${q(t("signing.rootFile"))}, ${q(rootFile)})`)
		await page(`A.radio(${q(t(profile === "pq" ? "signing.profilePq" : "signing.profileClassic"))})`)
		await page(`A.set(${q(t("signing.passphrase"))}, ${q(PASSPHRASE)})`)
		await page(`A.set(${q(t("signing.passphraseRepeat"))}, ${q(PASSPHRASE)})`)
		await act(`A.click(${q(t("signing.create"))})`, t("signing.rootCreated"))
		const id = readFileSync(rootFile + ".id", "utf8").trim()
		await page(`A.until(() => document.querySelector(${q(`[data-id="${id}"]`)}), "root in the list")`)
		return id
	})

	/** The row of a node in the panel "Nodes": on this computer (`here`, by folder) or over the network (by peer). */
	const row = (n: { lang: Lang, peer?: string }, where: "here" | "network") => where === "here"
		? `A.until(() => [...document.querySelectorAll("[role=option][data-node]")].find((o) => A.visible(o) && o.innerText.includes(${q(`node-${n.lang}`)}) && o.innerText.includes(${q(t("run.state.running"))})), "row node-${n.lang}", 60000)`
		// the node is one row; its connection over the network is the button "over the network" in it
		: `A.until(() => [...document.querySelectorAll("[role=option][data-node]")].filter((o) => A.visible(o) && o.querySelector(${q(`[data-id="${n.peer}"]`)})).map((o) => o.querySelector("[data-way-kind=network]")).find(Boolean), "network way of ${n.lang}", 30000)`
	/** Selects a node in "Nodes" (and waits until the middle shows it). */
	const select = async (n: { lang: Lang, peer?: string }, where: "here" | "network") => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		await page(`(async () => { const o = await ${row(n, where)}; o.click() })()`)
		if (n.peer) await page(`A.until(() => document.querySelector(${q(`[data-center=network] [data-id="${n.peer}"]`)}), "node in the middle")`)
		await sleep(200)
	}
	/** Opens one of the forms below the list of nodes, if it is not open (the field tells). */
	const pane = async (button: string, field: string) => {
		const open = await page<boolean>(`(() => { try { return !!A.field(${q(field)}) } catch { return false } })()`)
		if (!open) await page(`A.click(${q(button)})`)
		await page(`A.until(() => { try { return !!A.field(${q(field)}) } catch { return false } }, "form with ${field}")`)
	}

	// 2. three nodes: created (they start with Rust), TS and Go then started again with their engine
	const nodes: NodeInfo[] = []
	for (const [i, lang] of LANGS.entries()) {
		const nodeDir = join(dir, `node-${lang}`)
		const json = join(nodeDir, "node.json")
		const addr = `/ip4/127.0.0.1/tcp/${ports[i]}`
		await step(`Knoten ${lang}: neu anlegen und starten (nur 127.0.0.1, dann ohne mDNS)`, async () => {
			await workspace("workspace.network")
			await page(`A.panel(${q(t("nodes.title"))})`)
			await pane(t("nodes.newOne"), t("run.dir"))
			await page(`A.set(${q(t("run.dir"))}, ${q(nodeDir)})`)
			await page(`A.set(${q(t("run.appKey"))}, ${q(APP_KEY)})`)
			await page(`A.radio(${q(profile)})`)
			await page(`A.set(${q(t("run.listen"))}, ${q(addr)})`)
			await page(`A.set(${q(t("run.roots"))}, ${q(rootId)})`)
			await act(`A.click(${q(t("run.createStart"))})`, t("run.created"))
			const saved = JSON.parse(readFileSync(json, "utf8"))
			assert.equal(saved.mdns, false, "a node only on 127.0.0.1 must not announce itself (mdns false)")
			assert.deepEqual(saved.roots, [rootId])
			await page(row({ lang }, "here"))
		})
		if (lang !== "rust") {
			await step(`Knoten ${lang}: stoppen und mit ${ENGINE_LABEL[lang]} starten`, async () => {
				await act(`(async () => { const o = await ${row({ lang }, "here")}; await A.click(${q(t("run.stop"))}, o) })()`, t("run.stopped"))
				// a target of port forwarding, only in the file (SPEC 12.6): the settings show it below
				writeFileSync(json, JSON.stringify({ ...JSON.parse(readFileSync(json, "utf8")), forward: { ssh: "127.0.0.1:22" } }, null, 2))
				await pane(t("nodes.startOne"), t("run.path"))
				await page(`A.set(${q(t("run.path"))}, ${q(json)})`)
				await page(`A.radio(${q(ENGINE_LABEL[lang])})`)
				await page(`A.set(${q(t("run.program"))}, ${q(lang === "ts" ? join(dir, "hello.ts") : GO_ENGINE)})`)
				await act(`A.clickLast(${q(t("run.start"))})`, t("run.started"))
				// the stopped run is gone from the list
				await page(`(async () => { const b = [...document.querySelectorAll("button[aria-label]")].find((b) => A.visible(b) && b.getAttribute("aria-label") === ${q(t("run.forget"))}); b?.click(); return true })()`)
			})
		}
		const peer = await step(`Knoten ${lang}: läuft und ist von selbst verbunden`, async () => {
			const id = await page<string>(`(async () => { const o = await ${row({ lang }, "here")}; return A.until(() => o.querySelector("[data-id]")?.dataset.id, "peer of node-${lang}") })()`)
			await select({ lang, peer: id }, "here")
			return id
		})
		nodes.push({ lang, dir: nodeDir, json, peer, addr, ticket: "" })
	}

	// 3. managing locally: the node's details in the middle
	for (const n of nodes) {
		await step(`Knoten ${n.lang} lokal verwalten: Hauptschlüssel sichtbar`, async () => {
			await select(n, "here")
			await page(`A.details(${q(t("details.roots"))})`)
			await page(`A.until(() => document.querySelector(${q(`[data-details=roots] [data-id="${rootId}"]`)}) || [...document.querySelectorAll("[data-details=roots]")].some((d) => d.innerText.includes(${q(rootId.slice(0, 10))})), "root of the node")`)
		})
	}

	// 3a. settings with number fields, sliders and as text; they work after a restart
	const setting = (name: string) => `document.querySelector(${q(`[data-config] [data-limit=${name}]`)})`
	const setInput = (el: string, value: string) => page(`(() => {
		const el = ${el}
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${q(value)})
		el.dispatchEvent(new Event("input", { bubbles: true }))
	})()`)
	// the bar of the settings: the panel "Peers" has one too
	const inBar = (button: string) => `A.click(${q(t(button))}, document.querySelector("[data-config] [data-config-bar]"))`
	await step("Knoten ts: Zone geben, der Knoten belegt sie (ZBB3)", async () => {
		const ts = nodes.find((n) => n.lang === "ts")!
		await select(ts, "here")
		await page(`A.details(${q(t("details.tokens"))})`)
		const dialog = async () => {
			await page(`A.until(() => document.querySelector("[data-zones]"), "button for zones")`)
			await page(`document.querySelector("[data-zones]").click()`)
			await page(`A.until(() => document.querySelector("[data-zones-dialog]"), "dialog for zones")`)
		}
		const sign = `document.querySelector("[data-zones-sign]")`
		const zone = (z: string) => `[...document.querySelectorAll("[data-zones-dialog] [data-zone]")].filter((x) => x.dataset.zone === ${q(z)}).length`
		const input = `document.querySelector("[data-zones-input] input, input[data-zones-input]")`
		await dialog()
		assert.equal(await page<boolean>(`${sign}.disabled`), true, "nothing typed yet")
		await setInput(input, "z\u00fcrich")
		await page(`A.until(() => document.querySelector("[data-zones-dialog]").innerText.includes(${q(t("zones.invalid"))}), "not a name")`)
		await setInput(input, "ch, eu")
		await page(`A.until(() => ${zone("ch")} === 1 && ${zone("eu")} === 1 && !${sign}.disabled, "both zones are shown")`)
		await act(`${sign}.click()`, t("zones.done").replace("{groups}", "zone:ch, zone:eu"))
		await dialog()
		await page(`A.until(() => ${zone("ch")} === 1 && ${zone("eu")} === 1, "the node proves them", 30000)`)
		await page(`A.click(${q(t("signing.cancel"))}, document.querySelector("[data-zones-dialog]"))`)
	})
	for (const n of nodes) {
		await step(`Knoten ${n.lang}: Einstellungen mit Regler, Zahl und als Text ändern, mit Neustart`, async () => {
			await select(n, "here")
			await page(`A.details(${q(t("details.config"))})`)
			await page(`A.until(() => ${setting("inboundCalls")}, "settings as a form")`)
			assert.equal(await page<boolean>(`!!document.querySelector("[data-config] [data-config-bar]")`), false, "nothing changed yet")
			const targets = await page<string[] | null>(`(() => { const c = document.querySelector("[data-config-group=forward]"); return c && [...c.querySelectorAll("td")].map((d) => d.innerText) })()`)
			assert.deepEqual(targets, n.lang === "rust" ? null : ["ssh", "127.0.0.1:22"], "targets of port forwarding")
			// the slider jumps to its right end: the largest value
			await setInput(`${setting("inboundCalls")}.querySelector("input[type=range]")`, await page<string>(`${setting("inboundCalls")}.querySelector("input[type=range]").max`))
			await page(`A.until(() => ${setting("inboundCalls")}.querySelector("input:not([type=range])").value === "4096", "the number follows the slider")`)
			await page(`document.querySelector("[data-config-more]").click()`)
			await page(`A.until(() => ${setting("admissionS")}, "more settings")`)
			// a number out of range cannot be saved
			const number = `${setting("admissionS")}.querySelector("input:not([type=range])")`
			await setInput(number, "99")
			await page(`A.until(() => [...document.querySelectorAll("[data-config] [data-config-bar] button")].find((b) => A.norm(b.innerText) === ${q(t("config.save"))})?.disabled, "99 s is refused")`)
			await setInput(number, "7")
			await page(`A.set(${q(t("config.changes"))}, "limits.dials=9")`)
			// the periods of the log (LF7): a long one asks for a reason, a short one takes the addresses along
			const log = (name: string) => `${setting(name)}.querySelector("input:not([type=range])")`
			const hint = (name: string) => `document.querySelector(${q(`[data-log-hint="config.log.${name}"]`)})`
			await setInput(log("keepDays"), "180")
			await page(`A.until(() => ${hint("reason")} && ${hint("longer")}, "180 days need a reason")`)
			await setInput(log("keepDays"), "5")
			await page(`A.until(() => ${hint("shorter")} && !${hint("reason")} && ${log("ipDays")}.value === "5", "5 days: older entries go, whole addresses for 5 days at most")`)
			// also every access, only when asked (LF10)
			const access = `document.querySelector("[data-log-access]")`
			assert.equal(await page<boolean>(`${access}.checked`), false, "accesses are off")
			await page(`(${access}.click(), A.until(() => ${access}.checked, "accesses switched on"))`)
			// ACCEPTANCE_SHOTS=<folder>: pictures of the form with changes, for the docs
			if (process.env.ACCEPTANCE_SHOTS && n.lang === "ts") {
				for (const [i, part] of ["[data-config]", "[data-config-more]", "[data-config-group=tokens]", "[data-config-group=text]"].entries()) {
					await page(`(document.querySelector(${q(part)}).scrollIntoView(), 1)`)
					await sleep(300)
					const r = await send("Page.captureScreenshot", { format: "png" })
					writeFileSync(join(process.env.ACCEPTANCE_SHOTS, `settings-${profile}-${i + 1}.png`), Buffer.from(r.result.data, "base64"))
				}
			}
			if (n.lang === "ts") {
				await act(inBar("config.save"), t("config.saved"))
				await act(inBar("config.restart"), t("config.restarted"))
			} else await act(inBar("config.saveRestart"), t("config.restarted"))
			await select(n, "here")
			await page(`A.until(() => ${setting("inboundCalls")}?.querySelector("input:not([type=range])").value === "4096", "the restarted node has the new values", 60000)`)
			await page(`(async () => { if (!${setting("dials")}) document.querySelector("[data-config-more]").click(); await A.until(() => ${setting("dials")}, "more settings") })()`)
			for (const [name, value] of [["admissionS", "7"], ["dials", "9"], ["keepDays", "5"], ["ipDays", "5"]] as const) {
				assert.equal(await page<string>(`${setting(name)}.querySelector("input:not([type=range])").value`), value, name)
			}
			assert.equal(await page<boolean>(`${access}.checked`), true, "the restarted node writes down accesses")
		})
	}

	await step("Knoten ts: Auskunft zu einer Peer-ID zeigen und als Datei speichern", async () => {
		const n = nodes.find((x) => x.lang === "ts")!
		const file = join(dir, "export.json")
		await select(n, "here")
		await page(`A.details(${q(t("details.privacy"))})`)
		const box = `document.querySelector("[data-details=privacy]")`
		await setInput(`${box}.querySelector("input")`, n.peer)
		await page(`A.click(${q(t("privacy.export"))}, ${box})`)
		await page(`A.until(() => document.querySelector("[data-privacy-save]"), "export with saving")`)
		await setInput(`document.querySelector("[data-privacy-save] input")`, file)
		await act(`A.click(${q(t("bytes.save"))}, document.querySelector("[data-privacy-save]"))`, file)
		assert.equal((JSON.parse(readFileSync(file, "utf8")) as { "peer-id": string })["peer-id"], n.peer)
	})

	// 3b. files over streams (a value is at most ~64 KB): upload a file, download into a file
	const ts = nodes.find((n) => n.lang === "ts")!
	await step("Knoten ts lokal: Datei hochladen und herunterladen (Streams)", async () => {
		const data = Buffer.alloc(100_000, 7)
		const inFile = join(dir, "upload.bin"), outFile = join(dir, "download.bin")
		writeFileSync(inFile, data)
		await select(ts, "here")
		await chooseMethod("upload")
		await page(`A.until(() => document.querySelector("[data-stream=upload]"), "stream form")`)
		// the node has the description of hello in English and German (SPEC 7.2); the app asks in its language
		const greets = L === TEXTS.de ? "begrüßt" : "greets"
		await page(`A.until(() => [...document.querySelectorAll("[role=listbox] [role=option]")].some((o) => A.visible(o) && A.norm(o.innerText).startsWith("hello ") && o.innerText.includes(${q(greets)})), "hello: ${greets}")`)
		await helpShot(profile, "own")
		await page(`A.set(${q(t("stream.inFile"))}, ${q(inFile)})`)
		let from = await page<number>("A.mark()")
		await page(`A.click(${q(t("methods.start"))}, document.querySelector("[data-stream=upload]"))`)
		const up = await page<string>(`A.expect(${from}, [${q(t("methods.result"))}], [${q(t("methods.callFailed"))}])`)
		assert.ok(up.includes("100000"), `upload result: ${up}`)
		await chooseMethod("download")
		await page(`A.until(() => document.querySelector("[data-stream=download]"), "stream form")`)
		await formArgs("download", [5500])
		await page(`A.set(${q(t("stream.outFile"))}, ${q(outFile)})`)
		from = await page<number>("A.mark()")
		await page(`A.click(${q(t("methods.start"))}, document.querySelector("[data-stream=download]"))`)
		const down = await page<string>(`A.expect(${from}, [${q(t("methods.result"))}], [${q(t("methods.callFailed"))}])`)
		assert.ok(down.includes("5500"), `download result: ${down}`)
		const got = readFileSync(outFile)
		assert.equal(got.length, 5500)
		assert.equal(got[1000], 1000 % 251)
	})

	// an old name (SPEC 7.3): it still works, the app names the new one and goes there only on a click
	if (OLD_NAME) await step("Knoten ts lokal: Alte Methode nennt die neue", async () => {
		await select(ts, "here")
		const r = await callMethod("greet", '["Eva"]')
		assert.ok(r.ok && r.text.includes("hi Eva"), r.text)
		const note = await page<string>(`A.until(() => document.querySelector("[data-old=greet]"), "note about the old method").then((e) => A.norm(e.innerText))`)
		assert.ok(note.includes(t("methods.replaced", { name: "hello" })), note)
		const row = await page<string>(`A.norm([...document.querySelectorAll("[role=listbox]")].find((l) => l.ariaLabel === ${q(t("methods.title"))}).querySelector("[aria-selected=true]").innerText)`)
		assert.ok(row.startsWith("greet ") && row.includes(` ${t("methods.old")} `), row)
		await page(`A.click(${q(t("methods.toNew"))}, document.querySelector("[data-old=greet]"))`)
		await page(`A.until(() => document.querySelector("[data-form=hello]"), "form of the new method")`)
		assert.equal(await page<boolean>(`!document.querySelector("[data-old]")`), true, "the new one is not old")
	})

	// 3c. the QR ticket of the selected node
	ts.ticket = await step("QR-Ticket des Knotens ts (Knopf in der Knoten-Ansicht)", async () => {
		await select(ts, "here")
		await page(`A.click(${q(t("center.qrTicket"))})`)
		const ticket = await page<string>(`A.until(() => [...document.querySelectorAll("[data-long^=alg1]")].find(A.visible)?.dataset.long, "ticket in the dialog")`)
		assert.match(ticket, /^alg1[a-z2-7]+$/)
		await page(`A.until(() => [...document.querySelectorAll("[role=dialog] img")].some(A.visible), "QR code")`)
		await helpShot(profile, "address", `[...document.querySelectorAll("[role=dialog]")].find(A.visible)`)
		await page(`A.click(${q(t("settings.close"))})`)
		return ticket
	})

	// 3d. how a node is reached (OF7) and connections it keeps (OF6): only in node.json, the app writes it there
	const go = nodes.find((n) => n.lang === "go")!
	const saved = (n: NodeInfo) => JSON.parse(readFileSync(n.json, "utf8")) as Record<string, unknown>
	const reach = (name: string) => `document.querySelector("[data-config-group=reach] [data-reach=${name}]")`
	const setReach = (name: string, value: string) => page(`(() => {
		const el = ${reach(name)}
		Object.getOwnPropertyDescriptor(el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set.call(el, ${q(value)})
		el.dispatchEvent(new Event("input", { bubbles: true }))
	})()`)
	const settingsOf = async (n: NodeInfo) => {
		await select(n, "here")
		await page(`A.details(${q(t("details.config"))})`)
		await page(`A.until(() => ${reach("listen")}, "settings with reachability", 60000)`)
	}
	const wsAddr = `/ip4/127.0.0.1/tcp/${(await freePorts(1))[0]}/ws`
	await step("Knoten ts: Erreichbarkeit einstellen (Webseiten, WebSocket, Zertifikat geprüft wie beim Start)", async () => {
		await settingsOf(ts)
		const before = saved(ts)
		await setReach("origins", "https://example.org\nexample.org")
		await page(`A.until(() => document.querySelector("[data-reach-hint=ws]"), "no address for browsers yet")`)
		await act(inBar("config.save"), t("config.reach.found"))
		const line = t("config.reach.line").replace("{n}", "2").replace("{text}", "")
		await page(`A.until(() => document.querySelector("[data-config-group=reach]").innerText.includes(${q(line.trim())}), "the finding names line 2")`)
		await setReach("origins", "https://example.org")
		await setReach("listen", `${ts.addr}\n${wsAddr}`)
		await page(`A.until(() => !document.querySelector("[data-reach-hint=ws]"), "now there is one")`)
		// a certificate that is not there: found now, not at the next start
		await page(`${reach("tls")}.click()`)
		await page(`A.until(() => ${reach("cert")}, "fields for the certificate")`)
		await setReach("cert", "missing.pem")
		await setReach("key", "missing-key.pem")
		await act(inBar("config.save"), t("config.reach.found"))
		await page(`A.until(() => document.querySelector("[data-reach-error=tls]")?.innerText.includes("missing.pem"), "the certificate is not there")`)
		assert.deepEqual(saved(ts), before, "nothing saved with a finding")
		await page(`${reach("tls")}.click()`)
		await page(`A.radio(${q(t("config.mode.open"))})`)
		await act(inBar("config.saveRestart"), t("config.restarted"))
		assert.deepEqual(saved(ts).ws, { origins: ["https://example.org"], trustedProxies: [], tls: null })
		assert.deepEqual([saved(ts).listen, saved(ts).mode], [[ts.addr, wsAddr], "open"])
		await settingsOf(ts)
		assert.equal(await page<string>(`${reach("listen")}.value`), `${ts.addr}\n${wsAddr}`)
		if (process.env.ACCEPTANCE_SHOTS) {
			await page(`(document.querySelector("[data-config-group=reach]").scrollIntoView(), 1)`)
			await sleep(300)
			writeFileSync(join(process.env.ACCEPTANCE_SHOTS, `reach-${profile}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"))
		}
	})

	await step("Knoten go und ts: Weg der Verbindung sehen, Verbindung halten und loslassen", async () => {
		// go dials ts: its file names ts, as after switching it on at a connection
		writeFileSync(go.json, JSON.stringify({ ...saved(go), connect: { keep: [ts.ticket] } }, null, 2))
		await settingsOf(go)
		await page(`${reach("proxy")}.querySelector("input[value=none]").click()`)
		await act(inBar("config.saveRestart"), t("config.restarted"))
		assert.equal(saved(go).proxy, false)
		const peers = async (n: NodeInfo) => {
			await select(n, "here")
			await page(`A.panel(${q(t("peers.title"))})`)
		}
		const peerRow = (n: NodeInfo) => `[...document.querySelectorAll("tr")].find((r) => A.visible(r) && r.querySelector(${q(`[data-id="${n.peer}"]`)}) && r.querySelector("[data-way]"))`
		const kept = (n: NodeInfo) => `document.querySelector(${q(`[data-kept-peer="${n.peer}"]`)})`
		const waits = `document.querySelector("[data-peers] [data-config-bar=waits]")`
		await peers(go)
		await page(`A.until(() => ${peerRow(ts)}?.querySelector("[data-way=here]"), "go is connected to ts on this computer", 60000)`)
		await page(`A.until(() => ${kept(ts)}?.dataset.state === "direct", "ts is kept, state from the node", 60000)`)
		assert.equal(await page<boolean>(`${peerRow(ts)}.querySelector("[data-keep]").checked`), true)
		if (process.env.ACCEPTANCE_SHOTS) {
			await sleep(8000) // the notices over it are gone then
			writeFileSync(join(process.env.ACCEPTANCE_SHOTS, `peers-${profile}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"))
		}
		// the other side: switched on and off again, no restart needed after that
		await peers(ts)
		await page(`A.until(() => ${peerRow(go)}, "ts sees go", 30000)`)
		await act(`(async () => { ${peerRow(go)}.querySelector("[data-keep]").click() })()`, t("peers.keepOn"))
		await page(`A.until(() => ${kept(go)}?.dataset.state === "next" && ${waits}, "kept from the next start on")`)
		assert.deepEqual(saved(ts).connect, { keep: [go.peer] }, "ts was called: it knows no address, only the peer")
		await act(`(async () => { ${peerRow(go)}.querySelector("[data-keep]").click() })()`, t("peers.keepOff"))
		await page(`A.until(() => !${kept(go)} && !${waits}, "as before")`)
		assert.equal(saved(ts).connect, undefined)
		// go lets ts go, with a new start from the panel
		await peers(go)
		await act(`A.click(${q(t("peers.letGo"))}, ${kept(ts)})`, t("peers.keepOff"))
		await page(`A.until(() => ${kept(ts)}?.dataset.state === "last", "kept until the next start")`)
		await act(`A.click(${q(t("config.restart"))}, ${waits})`, t("config.restarted"))
		assert.equal(saved(go).connect, undefined)
		await peers(go)
		await page(`A.until(() => !document.querySelector("[data-kept]") && !${waits}, "nothing kept", 60000)`)
		// back to closed and without browsers for the steps below
		await settingsOf(ts)
		await setReach("origins", "")
		await setReach("listen", ts.addr)
		await page(`A.radio(${q(t("config.mode.closed"))})`)
		await act(inBar("config.saveRestart"), t("config.restarted"))
		assert.equal(saved(ts).ws, undefined, "the default is taken out")
		assert.deepEqual([saved(ts).listen, saved(ts).mode], [[ts.addr], "closed"])
		await settingsOf(ts)
	})

	// 4. per node a group "admins" (prefix admin.) and an invitation for this app (that group, hello on TS)
	for (const n of nodes) {
		n.ticket = await step(`Knoten ${n.lang}: Gruppe „admins“ (admin.) und Einladung für diese App`, async () => {
			await select(n, "here")
			await workspace("workspace.access")
			await page(`A.until(() => document.querySelector("[data-access-section=groups]"), "groups section")`)
			// groups belong to the network: the first node's step saves it on all connected nodes
			if (n !== nodes[0]) {
				await page(`A.until(() => document.querySelector('[data-access-section=groups] [data-group="admins"]')?.innerText.includes("admin.*"), "group from the first node")`)
			} else {
				await page(`A.click(${q(t("groups.new"))}, document.querySelector("[data-access-section=groups]"))`)
				await page(`A.set(${q(t("groups.name"))}, "admins")`)
				// the rights field: type an area, take the suggestion
				await page(`(() => {
					const el = document.querySelector("[data-rights-input]")
					el.focus()
					Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "admin.")
					el.dispatchEvent(new Event("input", { bubbles: true }))
				})()`)
				await page(`A.until(() => [...document.querySelectorAll('[data-right="admin.*"]')].find(A.visible), "suggestion admin.*").then((o) => o.click())`)
				await page(`A.until(() => document.querySelector("[data-rights-picker]")?.innerText.includes("admin.*"), "chip admin.*")`)
				await act(`A.click(${q(t("groups.save"))})`, t("groups.saved"))
				await page(`A.until(() => document.querySelector("[data-access-section=groups]")?.innerText.includes("admins"), "group in the list")`)
				// saved on all connected nodes: no "missing on …"
				await sleep(500)
				assert.equal(await page<number>(`document.querySelectorAll("[data-group-uneven]").length`), 0, "group the same on all nodes")
				await helpShot(profile, "groups", `document.querySelector("[data-access-section=groups]")`)
			}
			await sleep(300)
			// the old way, under "More ways to invite" (new invitations: invite-check.ts)
			await page(`A.click(${q(t("access.moreInvite"))})`)
			await page(`A.click(${q(t("access.manualInvite"))})`)
			// the entry node and its address are shown; loopback nodes get the warning
			await page(`A.until(() => document.querySelector("[data-invite-entry]")?.innerText.includes("127.0.0.1"), "entry node with its address")`)
			assert.ok((await page<string>(`document.querySelector("[data-invite-entry]").innerText`)).includes(t("access.entryOnlyHere").slice(0, 30)), "loopback warning")
			await page(`A.click(${q(t("access.myDevices"))})`)
			await page(`A.click(${q(t("access.thisApp"))})`)
			await page(`A.check("admins")`)
			if (n.lang === "ts") await page(`A.check("hello")`)
			if (n === nodes[0]) await helpShot(profile, "manual", `[...document.querySelectorAll("[role=dialog]")].find(A.visible)`)
			await act(`A.click(${q(t("signing.sign"))})`, head("access.invited"))
			// copied like a person would (the text on screen is masked while IDs are hidden)
			await page(`(() => { window.__copied = ""; navigator.clipboard.writeText = async (x) => { window.__copied = x }; return true })()`)
			await page(`A.click(${q(t("signing.copy"))}, [...document.querySelectorAll("[role=dialog]")].find(A.visible))`)
			const text = await page<string>(`A.until(() => window.__copied, "copied invitation")`)
			await page(`A.click(${q(t("settings.close"))})`)
			const [ticket, token, key] = text.split(" ")
			assert.match(ticket, /^alg1/, `invitation: ${text.slice(0, 40)}`)
			assert.match(token, /^alt1/)
			assert.match(key, /^key:/)
			return text
		})
	}

	await step("Berechtigung prüfen: Einladung einfügen, gültig, für diese App, Gruppe „admins“", async () => {
		const token = nodes[0]!.ticket.split(" ")[1]!
		await workspace("workspace.access")
		await page(`A.details(${q(t("details.inspect"))})`)
		await page(`(() => {
			const el = document.querySelector("[data-token-check] input")
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${q(token)})
			el.dispatchEvent(new Event("input", { bubbles: true }))
		})()`)
		// checked by itself, with the own master key
		const state = await page<string>(`A.until(() => document.querySelector("[data-token-result] [data-token-state]")?.dataset.tokenState, "result of the check", 30000)`)
		assert.equal(state, "valid")
		const result = await page<string>(`document.querySelector("[data-token-result]").innerText`)
		assert.ok(result.includes(t("access.thisApp")), "holder is this app")
		assert.ok(result.includes("admins"), "group in the result")
		assert.ok(result.includes(t("tokenCheck.ownRoot")), "own master key")
		await helpShot(profile, "check", `document.querySelector("[data-token-check]")`)
		// ACCEPTANCE_SHOTS=<folder>: a picture of the result for the docs
		if (process.env.ACCEPTANCE_SHOTS) {
			await page(`(document.querySelector("[data-token-check]").scrollIntoView(), 1)`)
			await sleep(300)
			const r = await send("Page.captureScreenshot", { format: "png" })
			writeFileSync(join(process.env.ACCEPTANCE_SHOTS, `token-check-${profile}.png`), Buffer.from(r.result.data, "base64"))
		}
	})

	await step("Partner: Vollmacht ausstellen, damit eine Berechtigung, prüfen, alles entziehen", async () => {
		const partnerRoot = join(dir, "partner.root")
		await workspace("workspace.access")
		await page(`A.details(${q(t("details.keys"))})`)
		// the partner's own master key, then the one of the network again as the one in use
		await page(`A.radio(${q(t("signing.modeCreate"))})`)
		await page(`A.set(${q(t("signing.rootFile"))}, ${q(partnerRoot)})`)
		await page(`A.radio(${q(t(profile === "pq" ? "signing.profilePq" : "signing.profileClassic"))})`)
		await page(`A.set(${q(t("signing.passphrase"))}, ${q(PASSPHRASE)})`)
		await page(`A.set(${q(t("signing.passphraseRepeat"))}, ${q(PASSPHRASE)})`)
		await act(`A.click(${q(t("signing.create"))})`, t("signing.rootCreated"))
		const partner = readFileSync(partnerRoot + ".id", "utf8").trim()
		await page(`A.radio(${q(t("signing.modeUnlock"))})`)
		await page(`A.set(${q(t("signing.rootFile"))}, ${q(rootFile)})`)
		await page(`A.set(${q(t("signing.passphrase"))}, ${q(PASSPHRASE)})`)
		await act(`A.click(${q(t("signing.unlock"))})`, t("signing.unlocked"))

		await page(`A.details(${q(t("details.partners"))})`)
		await page(`A.set(${q(t("partner.id"))}, ${q(partner)})`)
		await page(`A.set(${q(t("partner.prefixes"))}, "hello")`)
		await act(`A.click(${q(t("partner.allow"))})`, t("partner.allowed"))
		await page(`A.until(() => document.querySelector("[data-partners] [data-partner=holds]")?.innerText.includes("hello*"), "the mandate in the list")`)
		const mandate = readdirSync(dir).find((f) => f.endsWith(".mandate"))
		assert.ok(mandate, "the file for the partner next to the master key")
		// the devices of a partner are not in the list: a line says that there may be some (OF3)
		await page(`A.until(() => document.querySelector("[data-access-others=partners]"), "a partner can give access, too", 15000)`)
		assert.equal(await page<number>(`document.querySelectorAll("[data-access-others^=roots-]").length`), 0, "every master key the nodes trust is one of this app")

		await helpShot(profile, "partner", `document.querySelector("[data-partners-panel]")`)

		// the other side: the partner issues a permission, here for the first node
		await page(`A.radio(${q(t("partner.use"))})`)
		await page(`A.set(${q(t("partner.mandate"))}, ${q(join(dir, mandate))})`)
		await page(`A.until(() => document.querySelector("[data-mandate=holds]"), "the mandate is read")`)
		await page(`A.set(${q(t("partner.holder"))}, ${q(nodes[0]!.peer)})`)
		await act(`A.click(${q(t("partner.issue"))})`, t("partner.issued"))
		const token = await page<string>(`A.until(() => document.querySelector("[data-partner-token] [data-long^=alt1]")?.dataset.long, "the permission")`)
		await helpShot(profile, "partner-4", `document.querySelector("[data-partners-panel]")`)
		await page(`A.details(${q(t("details.inspect"))})`)
		await page(`(() => {
			const el = document.querySelector("[data-token-check] input")
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${q(token)})
			el.dispatchEvent(new Event("input", { bubbles: true }))
		})()`)
		await page(`A.until(() => document.querySelector("[data-token-result]")?.innerText.includes(${q(t("tokenCheck.partnerOf"))}), "the check names whose partner issued it")`)

		await page(`A.radio(${q(t("partner.give"))})`)
		await page(`A.until(() => document.querySelector("[data-partners] [data-partner=holds]"), "the list again")`)
		await page(`A.click(${q(t("partner.revoke"))}, document.querySelector("[data-partners]"))`)
		await act(`A.click(${q(t("view.sure"))}, document.querySelector("[data-partners]"))`, t("partner.revoked"))
		await page(`A.until(() => document.querySelector("[data-partners] [data-partner=revoked]") && !document.querySelector("[data-partners] [data-partner=holds]"), "taken back in the list")`)
		await page(`A.until(() => !document.querySelector("[data-access-others=partners]"), "no partner can give access any more", 15000)`)

		// the partner takes its own permission back as well; it is the newest one in the list
		const issued = `[...document.querySelectorAll("[data-device-kind=node] [data-access=valid]")].find((r) => r.innerText.includes("hello*"))`
		await page(`A.until(() => ${issued}, "the partner's permission in the list")`)
		await page(`A.click(${q(t("access.revoke"))}, ${issued})`)
		await page(`(async () => { const b = await A.until(() => document.querySelector("input[data-netkey-exclude]"), "question about the network"); if (b.checked) b.click(); return true })()`)
		await act(`(async () => { (await A.until(() => document.querySelector("[data-netkey-do]:enabled"), "revoke")).click() })()`, t("access.revokedDone"))
		await page(`A.until(() => !${issued}, "only the zone is left")`)

		// only the master key of the network stays open
		const row = `A.until(() => [...document.querySelectorAll("div")].filter((d) => A.visible(d) && d.innerText.includes("partner.root") && d.querySelector("button[aria-label=" + CSS.escape(${q(t("signing.lock"))}) + "]")).at(-1), "row of partner.root")`
		await act(`(async () => A.click(${q(t("signing.lock"))}, await ${row}))()`, t("signing.locked"))
	})

	await step("Netzschlüssel mit dem Hauptschlüssel erneuern (Zugang → Erweitert → Netzschlüssel): der Knoten übernimmt ihn (OF11)", async () => {
		await workspace("workspace.access")
		await page(`A.details(${q(t("netkey.title"))})`)
		const right = `document.querySelector("[data-details=netkey] [data-netkey=right]")`
		await page(`A.until(() => ${right}?.querySelector("[data-netkey-renew]"), "the app knows the master key and can renew", 15000)`)
		assert.ok((await page<string>(`${right}.innerText`)).includes(t("netkey.role.root")), "says that the master key renews it")
		await page(`${right}.querySelector("[data-netkey-renew]").click()`)
		await act(`(async () => { (await A.until(() => document.querySelector("[data-netkey-do]:enabled"), "renew")).click() })()`, head("netkey.renewed"), [t("netkey.failed")])
		await page(`A.until(() => ${right}?.innerText.includes(${q(head("netkey.next"))}), "the node says from when the new key applies", 30000)`)
	})

	await step("Bald ablaufende Berechtigung erneuern: alle Rechte gezeigt, der Knoten bekommt sie gleich, keine Warnung mehr (OF5)", async () => {
		const ts = nodes.find((n) => n.lang === "ts")!
		const soon = async (want: boolean) => {
			await workspace("workspace.overview")
			await page(`A.until(() => A.text().includes(${q(head("overview.warn.tokenSoon"))}) === ${want}, "warning about the end: ${want}")`)
		}
		await soon(false)
		// a zone for one day
		await select(ts, "here")
		await page(`A.details(${q(t("details.tokens"))})`)
		await page(`(async () => { (await A.until(() => document.querySelector("[data-zones]"), "button for zones")).click(); await A.until(() => document.querySelector("[data-zones-dialog]"), "dialog for zones") })()`)
		await setInput(`document.querySelector("[data-zones-input] input, input[data-zones-input]")`, "soon")
		await page(`A.click(${q(t("access.days.1"))}, document.querySelector("[data-zones-dialog]"))`)
		await act(`(async () => { (await A.until(() => document.querySelector("[data-zones-sign]:enabled"), "sign")).click() })()`, t("zones.done").replace("{groups}", "zone:soon"))
		await soon(true)

		await workspace("workspace.access")
		const rows = `[...document.querySelectorAll("[data-device-kind=node] [data-access]")].filter((r) => r.innerText.includes("zone:soon"))`
		await page(`A.until(() => ${rows}.length === 1, "one permission for the zone")`)
		await page(`${rows}[0].querySelector("[data-access-renew]").click()`)
		const dialog = `document.querySelector("[data-manual-invite=renew]")`
		// no node has a group of this name: the dialog shows it because the last permission has it
		await page(`A.until(() => [...(${dialog}?.querySelectorAll("label") ?? [])].some((l) => l.innerText.includes("zone:soon") && document.getElementById(l.htmlFor)?.checked), "the group is shown and ticked")`)
		assert.equal(await page<boolean>(`!!${dialog}.querySelector("[data-invite-entry]")`), false, "no invitation for a connected node")
		await page(`A.click(${q(t("access.days.30"))}, ${dialog})`)
		await act(`A.click(${q(t("signing.sign"))}, ${dialog})`, head("access.renewed"))
		await page(`A.until(() => !${dialog} && ${rows}.length === 2 && ${rows}[0].innerText.includes(${q(t("access.replaced"))}), "the old one is replaced")`)
		assert.equal(await page<number>(`document.querySelectorAll("[data-device-kind=node] [data-access-renew]").length`), 0, "nothing left to renew")
		await soon(false)

		// revoking the new one ends the old one too
		await workspace("workspace.access")
		await page(`A.until(() => ${rows}.length === 2, "both in the list")`)
		await page(`A.click(${q(t("access.revoke"))}, ${rows}[1])`)
		await page(`(async () => { const b = await A.until(() => document.querySelector("input[data-netkey-exclude]"), "question about the network"); if (b.checked) b.click(); return true })()`)
		await act(`(async () => { (await A.until(() => document.querySelector("[data-netkey-do]:enabled"), "revoke")).click() })()`, t("access.revokedDone"))
		await page(`A.until(() => ${rows}.length === 0, "both are gone")`)
	})

	/** Opens "Connect a device" below the list of nodes, with its advanced part (the connection code). */
	const connectForm = async () => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		if (!await page<boolean>(`!!document.querySelector("[data-connect-device]")`)) await page(`A.click(${q(t("nodes.connectDevice"))})`)
		await page(`A.until(() => document.querySelector("[data-connect-device]"), "form connect a device")`)
		const open = await page<boolean>(`(() => { try { return !!A.field(${q(t("nodes.invitation"))}) } catch { return false } })()`)
		if (!open) await page(`A.click(${q(t("wizard.advanced"))}, document.querySelector("[data-connect-device]"))`)
		await page(`A.until(() => { try { return !!A.field(${q(t("nodes.invitation"))}) } catch { return false } }, "field connection code")`)
	}
	for (const n of nodes) {
		await step(`Knoten ${n.lang} über das Netz ohne Berechtigung: abgewiesen`, async () => {
			await connectForm()
			await page(`A.set(${q(t("nodes.invitation"))}, "")`)
			const advanced = await page<boolean>(`(() => { try { return !!A.field(${q(t("nodes.ticket"))}) } catch { return false } })()`)
			if (!advanced) await page(`A.click(${q(t("wizard.advanced"))})`)
			await page(`A.set(${q(t("nodes.ticket"))}, ${q(n.ticket.split(" ")[0])})`)
			await page(`A.set(${q(t("nodes.appKey"))}, ${q(APP_KEY)})`)
			await page(`A.set(${q(t("nodes.tokens"))}, "")`)
			await page(`A.radio(${q(t(profile === "pq" ? "wizard.profilePq" : "wizard.profileClassic"))})`)
			const from = await page<number>("A.mark()")
			await page(`A.click(${q(t("nodes.connect"))})`)
			const started = Date.now()
			const got = await page<string>(`A.expect(${from}, [${q(t("network.connectFailed"))}], [${q(head("nodes.connected"))}], 180000)`)
			console.log(`    abgewiesen nach ${Date.now() - started} ms`)
			const cause = t("error.notAdmitted", { to: "X" }).split(": ")[1].slice(0, 30)
			assert.ok(got.includes(cause), `no clear reason: ${got}`)
		})
		await step(`Knoten ${n.lang} mit der Einladung verbinden: admin.status ja, admin.roots.* 403${n.lang === "ts" ? ", hello ja" : ""}`, async () => {
			await connectForm()
			await page(`A.set(${q(t("nodes.invitation"))}, ${q(n.ticket)})`)
			await page(`A.until(() => A.text().includes(${q(head("nodes.found"))}), "invitation recognized")`)
			await act(`A.click(${q(t("nodes.connect"))})`, head("nodes.connected"))
			await select(n, "network")
			const status = await callMethod("admin.status", "[]")
			assert.ok(status.ok && status.text.includes("peer"), `admin.status: ${status.text}`)
			const roots = await callMethod("admin.roots.ls", "[]")
			assert.ok(!roots.ok && roots.text.includes("403"), `admin.roots.ls: ${roots.text}`)
			if (n.lang === "ts") {
				const hello = await callMethod("hello", `["Alligator"]`)
				assert.ok(hello.ok && hello.text.includes("hi Alligator"), `hello: ${hello.text}`)
				await helpShot(profile, "try")
			}
		})
	}

	// 5. revoke: "Entziehen" in Access signs the revocation and hands it to every connected node
	await step("Zone des Knotens und die drei Rechte dieser App entziehen (Zugang → Entziehen)", async () => {
		await workspace("workspace.access")
		await page(`A.until(() => document.querySelector("[data-device-kind=device] [data-access=valid]"), "who may do what")`)
		await helpShot(profile, "revoke")
		// the zone of the TypeScript node too: in the next profile it would stand among the devices
		for (const section of ["node", ...nodes.map(() => "device")]) {
			await page(`A.click(${q(t("access.revoke"))}, document.querySelector("[data-device-kind=${section}]"))`)
			// only the rights: this app stays in the network, the next steps still call the nodes
			await page(`(async () => { const b = await A.until(() => document.querySelector("input[data-netkey-exclude]"), "question about the network"); if (b.checked) b.click(); return true })()`)
			await act(`(async () => { (await A.until(() => document.querySelector("[data-netkey-do]:enabled"), "revoke")).click() })()`, t("access.revokedDone"))
			await sleep(300)
		}
		const left = await page<number>(`[...document.querySelectorAll("[data-access-section=devices] button")].filter((b) => A.visible(b) && b.innerText.includes(${q(t("access.revoke"))})).length`)
		assert.equal(left, 0, "still something to revoke")
		// each node is connected twice, here and over the network: it counts once, and here it tells its master keys
		assert.equal(await page<number>(`document.querySelectorAll("[data-access-others]").length`), 0, "nobody else gives access")
		// the revoked ones on request
		await page(`(() => { const s = [...document.querySelectorAll("input[role=switch]")].find((i) => A.visible(i) && i.closest("label, div")?.innerText.includes(${q(head("access.showOld"))})); if (s && !s.checked) s.click(); return true })()`)
		await page(`A.until(() => document.querySelector("[data-access-section=devices]")?.innerText.includes(${q(t("access.revoked"))}), "revoked in the list")`)
	})
	for (const n of nodes) {
		await step(`Knoten ${n.lang} nach dem Entziehen über das Netz: 403`, async () => {
			await select(n, "network")
			const status = await callMethod("admin.status", "[]")
			assert.ok(!status.ok && status.text.includes("403"), `admin.status after revocation: ${status.text}`)
			if (n.lang === "ts") {
				const hello = await callMethod("hello", `["Alligator"]`)
				assert.ok(!hello.ok && hello.text.includes("403"), `hello after revocation: ${hello.text}`)
			}
		})
	}

	// 6. the overview with everything running
	await step("Übersicht: Kennzahlen, Netz-Graph, Knotenliste, Statuszeile", async () => {
		await workspace("workspace.overview")
		await page(`A.until(() => document.querySelector("[data-overview=full]"), "overview")`)
		// six connections (local and over the network to three nodes): one point per node
		const points = await page<number>(`A.until(() => { const n = document.querySelectorAll("[data-graph=node]").length; return n >= 3 && n }, "nodes in the graph")`)
		assert.equal(points, 3, "one point per node")
		const tile = await page<string>(`document.querySelector(${q(`[data-tile="${t("overview.tile.connected")}"]`)}).innerText`)
		assert.ok(/\b6\b/.test(tile), `connected tile: ${tile}`)
		// the restarts for the settings do not count as further nodes
		const runs = await page<string>(`document.querySelector(${q(`[data-tile="${t("overview.tile.running")}"]`)}).innerText`)
		assert.ok(runs.includes("3/3"), `started tile: ${runs}`)
		const rows = await page<number>(`document.querySelectorAll("[data-node-row]").length`)
		assert.equal(rows, 6, "one line per connection")
		const bar = await page<string>(`document.querySelector("[data-status=nodes]").innerText`)
		assert.ok(bar.includes(t("statusbar.nodes", { n: 6, r: 3 })), `status bar: ${bar}`)
	})

	await step("Protokoll: App und Knoten zusammen, Filter nach Warnungen", async () => {
		await workspace("workspace.log")
		await page(`A.until(() => document.querySelector("[data-log-view]"), "log view")`)
		const connected = t("network.connected", { to: "" })
		await page(`A.until(() => [...document.querySelectorAll("[data-log-row=app]")].some((r) => r.innerText.includes(${q(connected)})), "app entry for a connect")`)
		await page(`A.until(() => document.querySelector("[data-log-row=node]"), "node entries")`)
		// in the nodes' logs as warnings: the refused admin.roots.ls calls, and that this app lost its access (8.10)
		await page(`document.querySelector("[data-log-view] [data-level=warning]").click()`)
		const inNodes = (kind: "log.kind.forbidden" | "log.kind.rejected", what: string) =>
			page(`A.until(() => [...document.querySelectorAll("[data-log-row=node]")].some((r) => r.innerText.includes(${q(t(kind))})), ${q(what)})`)
		await inNodes("log.kind.forbidden", "refused call as a warning")
		await inNodes("log.kind.rejected", "lost access as a warning")
		await helpShot(profile, "log")
		const quiet = await page<number>(`[...document.querySelectorAll("[data-log-row]")].filter((r) => r.innerText.includes(${q(connected)})).length`)
		assert.equal(quiet, 0, "infos hidden with the warnings filter")
	})

	await step("Lastverteilung: Auslastung melden einschalten (Neustart), dann farbige Werte", async () => {
		await workspace("workspace.overview")
		await page(`A.until(() => document.querySelector("[data-load-switch]"), "nodes without load")`)
		await act(`A.click(${q(t("overview.loadOn"))}, document.querySelector("[data-load-switch]"))`, t("overview.loadOnRestarted"))
		await page(`A.until(() => document.querySelector("[data-overview-load] [data-load-row] [role=meter]"), "load of the restarted node", 60000)`)
		await helpShot(profile, "load", `document.querySelector("[data-overview-load]")`)
	})

	await step("Knoten und Zugang: Die Mitte scrollt mit dem Mausrad bis ganz unten", async () => {
		for (const key of ["workspace.network", "workspace.access"]) {
			await workspace(key)
			const at = await page<{ x: number, y: number, more: number }>(`A.until(() => {
				const c = document.querySelector("[data-center-scroll]"), r = c?.getBoundingClientRect(), more = c ? c.scrollHeight - c.clientHeight : 0
				return more > 50 && { x: r.x + r.width / 2, y: r.y + 20, more }
			}, "longer than the area: ${key}")`)
			await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: at.more + 2000 })
			await page(`A.until(() => { const c = document.querySelector("[data-center-scroll]"); return c.scrollTop > 0 && c.scrollTop + c.clientHeight >= c.scrollHeight - 2 }, "scrolled to the end: ${key}", 5000)`)
		}
	})

	// 7. tidy up
	await step("Hilfe: „?“ bei Gruppen öffnet die Anleitung, Suche, „Hingehen“; Meine Knoten ohne doppelte Zeilen", async () => {
		// every node is one row, even when the app reaches it here and over the network
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		const peers = await page<string[]>(`[...document.querySelectorAll("[role=option][data-node]")].filter(A.visible).map((o) => o.querySelector("[data-id]")?.getAttribute("data-id") ?? "")`)
		assert.equal(new Set(peers.filter(Boolean)).size, peers.filter(Boolean).length, "no node twice in My nodes")
		await workspace("workspace.access")
		await page(`A.until(() => document.querySelector("[data-help=groups]"), "? at groups").then((b) => b.click())`)
		await page(`A.until(() => document.querySelector("[data-help-guide=groups]"), "guide on groups")`)
		await page(`(() => { const el = document.querySelector("[data-help-view] nav input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${q(t("help.invite.title"))}); el.dispatchEvent(new Event("input", { bubbles: true })) })()`)
		await page(`A.until(() => document.querySelector("[data-help-item=invite]") && !document.querySelector("[data-help-item=load]"), "search finds the invite guide only among related")`)
		await page(`document.querySelector("[data-help-item=invite]").click()`)
		await page(`A.until(() => document.querySelector("[data-help-guide=invite]"), "guide on inviting")`)
		await page(`A.click(${q(t("help.go"))}, document.querySelector("[data-help-guide=invite]"))`)
		await page(`A.until(() => document.querySelector("[data-access-section=groups]"), "went to Access")`)
	})

	await step("Alles trennen, Knoten stoppen, Hauptschlüssel sperren", async () => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		await page(`(async () => { for (let i = 0; i < 20; i++) { const b = [...document.querySelectorAll("button[aria-label]")].find((b) => A.visible(b) && b.getAttribute("aria-label") === ${q(t("nodes.disconnect"))}); if (!b) break; b.click(); await A.sleep(300) } })()`)
		for (const n of nodes) await act(`(async () => { const o = await ${row(n, "here")}; await A.click(${q(t("run.stop"))}, o) })()`, t("run.stopped"))
		await workspace("workspace.access")
		await page(`A.details(${q(t("details.keys"))})`)
		await act(`A.click(${q(t("signing.lock"))})`, t("signing.locked"))
	})
}

/** Selects a method in the panel "Methods"; the built-in ones are folded until opened. */
async function chooseMethod(method: string): Promise<void> {
	await page(`A.panel(${q(t("methods.title"))})`)
	await page(`(async () => {
		const find = () => [...document.querySelectorAll("[role=listbox] [role=option]")].find((x) => A.visible(x) && A.norm(x.innerText).split(" ")[0] === ${q(method)})
		if (!find()) {
			const fold = await A.until(() => [...document.querySelectorAll("button[aria-expanded]")].find((b) => A.visible(b) && A.norm(b.innerText).startsWith(${q(head("methods.builtIn"))})), "built-in methods")
			if (fold.getAttribute("aria-expanded") !== "true") fold.click()
		}
		const o = await A.until(find, "method ${method}")
		o.click()
	})()`)
	await sleep(150)
}

/** Calls a method on the selected node in the panel "Methods"; the result text, or the error. */
async function callMethod(method: string, args: string): Promise<{ ok: boolean, text: string }> {
	await chooseMethod(method)
	await formArgs(method, JSON.parse(args) as unknown[])
	const from = await page<number>("A.mark()")
	await page(`A.click(${q(t("methods.call"))})`)
	const started = Date.now()
	const got = await page<string>(`A.expect(${from}, [${q(t("methods.result"))}, ${q(t("methods.callFailed"))}], [])`)
	if (process.env.ACCEPTANCE_TIMES) console.log(`    ${method}: ${Date.now() - started} ms – ${got.slice(0, 120)}`)
	return { ok: !got.includes(t("methods.callFailed")), text: got }
}

// ---------------------------------------------------------------------------------------------

if (appRunning()) {
	console.error("Die App läuft schon – bitte beenden (sonst fehlt der DevTools-Port).")
	process.exit(2)
}
if (!argv.includes("--no-build")) build()
for (const f of [APP, GO_ENGINE]) assert.ok(existsSync(f), `missing ${f}`)
const base = mkdtempSync(join(tmpdir(), "alligator-acceptance-"))
// the app registers the scheme `alligator` for itself; put back what was there
const scheme = saveScheme(base)
let failed = false
try {
	await startApp()
	await appReady()
	await setLook()
	for (const p of profiles) await acceptance(p, base)
	console.log(`\nAbnahme der App bestanden (${profiles.join(", ")}, ${stepNo} Schritte)`)
} catch (e) {
	failed = true
	console.error(`\n${(e as Error).message}`)
} finally {
	stopApp()
	await sleep(500)
	restoreScheme(scheme)
	if (!failed) rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
	else console.error(`Dateien der Abnahme: ${base}`)
}
process.exit(failed ? 1 : 0)
