/**
 * Acceptance of phase 5 (PLANUNG 61, step 5.6) in the real app: root → token → managing nodes in
 * TS, Go and Rust, only through the app's own panels. The script starts the app with a DevTools port
 * on 127.0.0.1 (WebView2), clicks and types like a person and reads what the app shows; files are
 * read only where a person would copy a value (root ID file, token file, revocation file).
 *
 * Per profile (pq, then classic), in a fresh temp folder:
 * 1. Access → Manage master keys: a new root file.
 * 2. Nodes → New: three nodes with this root on 127.0.0.1 (the app writes `"mdns": false` for them);
 *    TS (module `hello`) and Go stopped and started again with their engine; each connects by itself.
 * 3. Managing over the local transport (details in the middle): roots, a config change; streams with
 *    files on TS; the QR ticket.
 * 4. Access: per node a group "verwalten" (prefix `admin.`) and an invitation for this app with it
 *    (and `hello` on TS), copied from the dialog.
 * 5. Connect a device: without permission refused; with the invitation connected, `admin.status`
 *    and `hello` allowed, `admin.roots.*` 403 (takeover protection, SPEC 11.1).
 * 6. Access → Revoke: the three permissions; then every call over the open connections 403 (SPEC 8.10).
 * 7. The overview; everything closed, nodes stopped, root locked.
 *
 *   npm run acceptance                              (builds app, command and Go engine first)
 *   npm run acceptance -- --no-build --profile pq
 *   ACCEPTANCE_HELP_SHOTS=1 npm run acceptance   (pictures for the help guides into ui/public/help, then build again)
 *
 * The app must not be running (WebView2 would reuse its browser process without the DevTools port).
 * Nodes listen only on 127.0.0.1.
 */
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { TEXTS } from "../src/texts.ts"

const ui = join(dirname(fileURLToPath(import.meta.url)), "..")
const repo = join(ui, "..")
const exe = process.platform === "win32" ? ".exe" : ""
const APP = join(repo, "target", "debug", `alligator-ui${exe}`)
const GO_ENGINE = join(repo, "go", "bin", `alligator-node${exe}`)
const TS_ENGINE = join(repo, "js", "src", "bin", "node.ts")
const PORT = 9339
const PASSPHRASE = "abnahme-passphrase-5.6"
const APP_KEY = "abnahme"

const argv = process.argv.slice(2)
const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const profiles = (opt("--profile") ? [opt("--profile")] : ["pq", "classic"]) as Array<"pq" | "classic">

// ---------------------------------------------------------------------------------------------
// Build and start

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/alligator-node${exe}`, "./cmd/alligator-node"], join(repo, "go")],
		["cargo", ["build", "--quiet", "-p", "alligator-cli"], repo],
		// with the frontend inside (a plain cargo build would load it from the dev server)
		[process.execPath, [join(ui, "node_modules", "@tauri-apps", "cli", "tauri.js"), "build", "--debug", "--no-bundle"], ui],
	]
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd, stdio: "inherit" })
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`)
	}
}

function appRunning(): boolean {
	if (process.platform !== "win32") return false
	const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq alligator-ui.exe", "/NH"], { encoding: "utf8" })
	return out.includes("alligator-ui.exe")
}

let app: ChildProcess | undefined
process.on("exit", () => app?.kill())

/** The app's web part keeps its own settings (layout, remembered paths, issued tokens) for the acceptance, not the user's. */
const WEB_DATA = join(tmpdir(), "alligator-acceptance-webview")

async function startApp(): Promise<void> {
	rmSync(WEB_DATA, { recursive: true, force: true })
	app = spawn(APP, [], {
		env: {
			...process.env,
			WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT} --remote-allow-origins=http://127.0.0.1`,
			WEBVIEW2_USER_DATA_FOLDER: WEB_DATA,
		},
		stdio: "ignore",
	})
	app.once("exit", (code) => { if (code !== null && code !== 0) console.error(`app ended with ${code}`) })
	const end = Date.now() + 60_000
	while (Date.now() < end) {
		try {
			const pages = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json() as Array<{ type: string, url: string, webSocketDebuggerUrl: string }>
			const page = pages.find((p) => p.type === "page" && !p.url.startsWith("about:"))
			if (page) return await attach(page.webSocketDebuggerUrl)
		} catch {
			// not up yet
		}
		await sleep(250)
	}
	throw new Error("the app did not open a DevTools port")
}

// ---------------------------------------------------------------------------------------------
// DevTools

let send: (method: string, params?: object) => Promise<{ result?: any, error?: { message: string } }> = () => { throw new Error("not attached") }

async function attach(url: string): Promise<void> {
	const ws = new WebSocket(url)
	let n = 0
	const pending = new Map<number, (d: any) => void>()
	ws.onmessage = (m) => {
		const d = JSON.parse(String(m.data))
		pending.get(d.id)?.(d)
		pending.delete(d.id)
	}
	await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
	send = (method, params = {}) => new Promise((res) => {
		const id = ++n
		pending.set(id, res)
		ws.send(JSON.stringify({ id, method, params }))
	})
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Runs `code` (an expression, may await) in the page; exceptions come back as errors. */
async function page<T = unknown>(code: string): Promise<T> {
	const r = await send("Runtime.evaluate", { expression: `(async () => { while (!document.body) await new Promise((r) => setTimeout(r, 50)); if (!window.__acc) { ${HELPERS} } const A = window.__acc; return (${code}) })()`, awaitPromise: true, returnByValue: true })
	const ex = r.result?.exceptionDetails
	if (ex) throw new Error(ex.exception?.description?.split("\n")[0] ?? ex.text)
	return r.result?.result?.value as T
}

/** Helpers in the page: fields by label, buttons by text, panels by title, new texts since a mark. */
const HELPERS = String.raw`window.__acc = (() => {
	const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim()
	const visible = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden"
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
	const seen = []
	new MutationObserver((list) => {
		// the log view repeats the messages of the app: not counted as new ones
		for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1 && n.textContent && !n.closest("[data-log-view]")) seen.push(norm(n.textContent))
	}).observe(document.body, { childList: true, subtree: true })
	async function until(f, what, ms = 20000) {
		const end = Date.now() + ms
		let last
		while (Date.now() < end) {
			try { const v = f(); if (v) return v } catch (e) { last = e }
			await sleep(100)
		}
		throw new Error("timeout: " + what + (last ? " (" + last.message + ")" : ""))
	}
	const label = (text) => {
		const ls = [...document.querySelectorAll("label")].filter(visible)
		return ls.find((l) => norm(l.textContent).replace(/ \*$/, "") === text) ?? ls.find((l) => norm(l.textContent).startsWith(text))
	}
	function field(text) {
		const l = label(text)
		if (!l) throw new Error("no field " + text)
		const el = document.getElementById(l.htmlFor) ?? l.closest("div")?.querySelector("input,textarea")
		if (!el) throw new Error("no input for " + text)
		return el
	}
	function set(text, value) {
		const el = field(text)
		const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
		Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value)
		el.dispatchEvent(new Event("input", { bubbles: true }))
	}
	const enabled = (b) => !b.disabled && b.getAttribute("aria-disabled") !== "true"
	const buttons = (text, root = document) => [...root.querySelectorAll("button,[role=tab],[role=option],[role=menuitem]")]
		// Fluent tabs hold their text twice (the second reserves the width of bold text)
		.filter((b) => visible(b) && [norm(b.innerText), norm(b.textContent), b.getAttribute("aria-label")]
			.some((x) => x === text || x === text + text || x === text + " " + text))
	async function click(text, root) {
		const b = await until(() => buttons(text, root).find(enabled), "button " + text)
		b.click()
	}
	/** Clicks the last button with this text (the one in a form below a button of the same name). */
	async function clickLast(text) {
		const b = await until(() => buttons(text).filter(enabled).at(-1), "button " + text)
		b.click()
	}
	async function radio(text) {
		const l = await until(() => label(text), "radio " + text)
		document.getElementById(l.htmlFor).click()
	}
	/** Activates a panel by its title (the dock tab), if it is not shown already. */
	async function panel(title) {
		// a click on the open panel's tab would collapse its dock
		const tab = await until(() => [...document.querySelectorAll("[data-panel-tab]")]
			.find((b) => visible(b) && b.getAttribute("aria-label") === title), "panel " + title)
		if (tab.getAttribute("aria-selected") !== "true") tab.click()
		await until(() => tab.getAttribute("aria-selected") === "true", "panel open " + title, 3000)
		await sleep(150)
	}
	/** Opens a fold-out section ("Details") by its title, if it is closed. */
	async function details(title) {
		const b = await until(() => [...document.querySelectorAll("[data-details] > button[aria-expanded]")].find((b) => visible(b) && norm(b.innerText) === title), "section " + title)
		if (b.getAttribute("aria-expanded") !== "true") b.click()
		await sleep(200)
	}
	/** Ticks a checkbox by its label text, if it is not ticked. */
	async function check(text) {
		const l = await until(() => [...document.querySelectorAll("label")].find((l) => visible(l) && norm(l.textContent) === text), "checkbox " + text)
		const box = document.getElementById(l.htmlFor)
		if (!box.checked) box.click()
	}
	/** The smallest visible element whose text contains all parts. */
	function box(...parts) {
		const all = [...document.querySelectorAll("div")].filter((d) => visible(d) && parts.every((p) => d.innerText.includes(p)))
		if (all.length === 0) throw new Error("nothing shows " + parts.join(", "))
		return all.reduce((a, b) => (b.innerText.length < a.innerText.length ? b : a))
	}
	const mark = () => seen.length
	/** Waits for a new text containing one of the expected ones; on an error toast fails with its text. */
	async function expect(from, wanted, failures = [], ms = 30000) {
		return until(() => {
			const fresh = seen.slice(from)
			const bad = fresh.find((t) => failures.some((f) => t.includes(f)))
			if (bad) throw Object.assign(new Error("app reports: " + bad), { fatal: true })
			return fresh.find((t) => wanted.some((w) => t.includes(w)))
		}, "one of " + JSON.stringify(wanted) + "; new: " + JSON.stringify(seen.slice(from).slice(-4).map((t) => t.slice(0, 160))), ms)
			.catch((e) => { throw e })
	}
	const text = () => document.body.innerText
	return { norm, visible, sleep, until, field, set, click, clickLast, radio, panel, details, check, box, mark, expect, text, seen }
})(); true`

// ---------------------------------------------------------------------------------------------
// Steps in the app

let L: Record<string, string> = TEXTS.de
/** A text of the app in its current language, with `{name}` replaced. */
function t(key: string, params: Record<string, string | number> = {}): string {
	const s = L[key]
	if (s === undefined) throw new Error(`no text ${key}`)
	return s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`))
}
/** The part of a text before its first `{…}` (for texts with a value inside). */
const head = (key: string) => t(key).split("{")[0].trim()

const q = JSON.stringify
/** Titles of error notifications ("… fehlgeschlagen"). */
const FAILED = ["fehlgeschlagen", "failed"]

async function workspace(key: string): Promise<void> {
	await page(`A.click(${q(t(key))})`)
	await sleep(200)
}

/** Clicks and waits for the success text of the action (an error toast fails the step). */
async function act(code: string, success: string | string[], failures = FAILED): Promise<string> {
	const from = await page<number>("A.mark()")
	await page(code)
	return page<string>(`A.expect(${from}, ${q([success].flat())}, ${q(failures)})`)
}

/**
 * ACCEPTANCE_HELP_SHOTS=1: pictures for the guides of the help workspace (pq only), into ui/public/help
 * (not checked in; the next build takes them). `selector`: a part of the page, else the whole window.
 */
const HELP_DIR = process.env.ACCEPTANCE_HELP_SHOTS ? join(ui, "public", "help") : ""
async function helpShot(profile: string, id: string, selector?: string): Promise<void> {
	if (!HELP_DIR || profile !== "pq") return
	await sleep(400)
	const clip = selector ? await page<{ x: number, y: number, width: number, height: number }>(`(async () => {
		const e = ${selector}
		e.scrollIntoView({ block: "nearest" })
		await A.sleep(300)
		const r = e.getBoundingClientRect()
		return { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: Math.min(innerWidth, r.width + 16), height: Math.min(innerHeight, r.height + 16) }
	})()`) : undefined
	// messages of earlier steps would cover the picture: hidden while it is taken
	await page(`(() => { const s = document.createElement("style"); s.id = "__noToasts"; s.textContent = ".fui-Toast, .fui-Toaster, [data-toaster] { visibility: hidden !important }"; document.head.append(s); return 1 })()`)
	await sleep(150)
	const r = await send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) })
	await page(`(document.getElementById("__noToasts")?.remove(), 1)`)
	mkdirSync(HELP_DIR, { recursive: true })
	writeFileSync(join(HELP_DIR, `${id}.png`), Buffer.from(r.result.data, "base64"))
}

let stepNo = 0
async function step<T>(name: string, f: () => Promise<T>): Promise<T> {
	stepNo++
	const started = Date.now()
	try {
		const r = await f()
		console.log(`  ✔ ${stepNo}. ${name} (${Date.now() - started} ms)`)
		if (process.env.ACCEPTANCE_TRACE) console.log(`    tab: ${await page<string>(`[...document.querySelectorAll("[role=tab][aria-selected=true]")].map((t) => t.innerText.trim()).join("|")`)}`)
		return r
	} catch (e) {
		console.log(`  ✖ ${stepNo}. ${name}`)
		await send("Page.captureScreenshot", { format: "png" }).then((r) => {
			const file = join(tmpdir(), `alligator-acceptance-${stepNo}.png`)
			writeFileSync(file, Buffer.from(r.result.data, "base64"))
			console.log(`    screenshot: ${file}`)
		}, () => {})
		throw e
	}
}

type Lang = "ts" | "go" | "rust"
const LANGS: Lang[] = ["ts", "go", "rust"]
type NodeInfo = { lang: Lang, dir: string, json: string, peer: string, addr: string, ticket: string }

const MODULE = `export const methods = [
	{
		name: "hello",
		id: 8,
		describe: { desc: "greets", args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "str" } },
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

/** Free TCP ports on 127.0.0.1 (the nodes get fixed ports: the tickets of the invitations need them). */
async function freePorts(n: number): Promise<number[]> {
	const { createServer } = await import("node:net")
	const servers = await Promise.all(Array.from({ length: n }, () => new Promise<import("node:net").Server>((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => res(s)) })))
	const ports = servers.map((s) => (s.address() as { port: number }).port)
	await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
	return ports
}

const ENGINE_LABEL: Record<Lang, string> = { ts: "Node.js", go: "Go", rust: "Rust" }

async function acceptance(profile: "pq" | "classic", base: string): Promise<void> {
	console.log(`\nProfil ${profile}`)
	const dir = join(base, profile)
	mkdirSync(dir, { recursive: true })
	const rootFile = join(dir, "netz.root")
	writeFileSync(join(dir, "hello.ts"), MODULE)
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
		? `A.until(() => [...document.querySelectorAll("[role=option][data-node]")].find((o) => A.visible(o) && o.innerText.includes(${q(`knoten-${n.lang}`)}) && o.innerText.includes(${q(t("run.state.running"))})), "row knoten-${n.lang}", 60000)`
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
		const nodeDir = join(dir, `knoten-${lang}`)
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
				await pane(t("nodes.startOne"), t("run.path"))
				await page(`A.set(${q(t("run.path"))}, ${q(json)})`)
				await page(`A.radio(${q(ENGINE_LABEL[lang])})`)
				await page(`A.set(${q(t("run.program"))}, ${q(lang === "ts" ? TS_ENGINE : GO_ENGINE)})`)
				if (lang === "ts") await page(`A.set(${q(t("run.modules"))}, ${q(join(dir, "hello.ts"))})`)
				await act(`A.clickLast(${q(t("run.start"))})`, t("run.started"))
				// the stopped run is gone from the list
				await page(`(async () => { const b = [...document.querySelectorAll("button[aria-label]")].find((b) => A.visible(b) && b.getAttribute("aria-label") === ${q(t("run.forget"))}); b?.click(); return true })()`)
			})
		}
		const peer = await step(`Knoten ${lang}: läuft und ist von selbst verbunden`, async () => {
			const id = await page<string>(`(async () => { const o = await ${row({ lang }, "here")}; return A.until(() => o.querySelector("[data-id]")?.dataset.id, "peer of knoten-${lang}") })()`)
			await select({ lang, peer: id }, "here")
			return id
		})
		nodes.push({ lang, dir: nodeDir, json, peer, addr, ticket: "" })
	}

	// 3. managing locally: the node's details in the middle
	for (const n of nodes) {
		await step(`Knoten ${n.lang} lokal verwalten: Hauptschlüssel sichtbar, Einstellung ändern`, async () => {
			await select(n, "here")
			await page(`A.details(${q(t("details.roots"))})`)
			await page(`A.until(() => document.querySelector(${q(`[data-details=roots] [data-id="${rootId}"]`)}) || [...document.querySelectorAll("[data-details=roots]")].some((d) => d.innerText.includes(${q(rootId.slice(0, 10))})), "root of the node")`)
			await page(`A.details(${q(t("details.config"))})`)
			await page(`A.set(${q(t("config.changes"))}, "limits.admissionS=7")`)
			await act(`A.click(${q(t("config.save"))})`, t("config.saved"))
			await page(`A.until(() => /limits\\.admissionS\\s*7/.test(A.text()), "new value in the table")`)
		})
	}

	// 3b. files over streams (a value is at most ~64 KB): upload a file, download into a file
	const ts = nodes.find((n) => n.lang === "ts")!
	await step("Knoten ts lokal: Datei hochladen und herunterladen (Streams)", async () => {
		const data = Buffer.alloc(100_000, 7)
		const inFile = join(dir, "upload.bin"), outFile = join(dir, "download.bin")
		writeFileSync(inFile, data)
		await select(ts, "here")
		await chooseMethod("upload")
		await page(`A.until(() => document.querySelector("[data-stream=upload]"), "stream form")`)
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

	// 3c. the QR ticket of the selected node
	await step("QR-Ticket des Knotens ts (Knopf in der Knoten-Ansicht)", async () => {
		await select(ts, "here")
		await page(`A.click(${q(t("center.qrTicket"))})`)
		const ticket = await page<string>(`A.until(() => [...document.querySelectorAll("[data-long^=alg1]")].find(A.visible)?.dataset.long, "ticket in the dialog")`)
		assert.match(ticket, /^alg1[a-z2-7]+$/)
		await page(`A.until(() => [...document.querySelectorAll("[role=dialog] img")].some(A.visible), "QR code")`)
		await helpShot(profile, "address", `[...document.querySelectorAll("[role=dialog]")].find(A.visible)`)
		await page(`A.click(${q(t("settings.close"))})`)
	})

	// 4. per node a group "verwalten" (prefix admin.) and an invitation for this app (that group, hello on TS)
	for (const n of nodes) {
		n.ticket = await step(`Knoten ${n.lang}: Gruppe „verwalten“ (admin.) und Einladung für diese App`, async () => {
			await select(n, "here")
			await workspace("workspace.access")
			await page(`A.until(() => document.querySelector("[data-access-section=groups]"), "groups section")`)
			// groups belong to the network: the first node's step saves it on all connected nodes
			if (n !== nodes[0]) {
				await page(`A.until(() => document.querySelector('[data-access-section=groups] [data-group="verwalten"]')?.innerText.includes("admin.*"), "group from the first node")`)
			} else {
				await page(`A.click(${q(t("groups.new"))}, document.querySelector("[data-access-section=groups]"))`)
				await page(`A.set(${q(t("groups.name"))}, "verwalten")`)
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
				await page(`A.until(() => document.querySelector("[data-access-section=groups]")?.innerText.includes("verwalten"), "group in the list")`)
				// saved on all connected nodes: no "missing on …"
				await sleep(500)
				assert.equal(await page<number>(`document.querySelectorAll("[data-group-uneven]").length`), 0, "group the same on all nodes")
				await helpShot(profile, "groups", `document.querySelector("[data-access-section=groups]")`)
			}
			await sleep(300)
			await page(`A.click(${q(t("overview.action.invite"))})`)
			// the entry node and its address are shown; loopback nodes get the warning
			await page(`A.until(() => document.querySelector("[data-invite-entry]")?.innerText.includes("127.0.0.1"), "entry node with its address")`)
			assert.ok((await page<string>(`document.querySelector("[data-invite-entry]").innerText`)).includes(t("access.entryOnlyHere").slice(0, 30)), "loopback warning")
			await page(`A.click(${q(t("access.myDevices"))})`)
			await page(`A.click(${q(t("access.thisApp"))})`)
			await page(`A.check("verwalten")`)
			if (n.lang === "ts") await page(`A.check("hello")`)
			if (n === nodes[0]) await helpShot(profile, "invite", `[...document.querySelectorAll("[role=dialog]")].find(A.visible)`)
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

	await step("Berechtigung prüfen: Einladung einfügen, gültig, für diese App, Gruppe „verwalten“", async () => {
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
		assert.ok(result.includes("verwalten"), "group in the result")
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

	/** Opens "Connect a device" below the list of nodes. */
	const connectForm = async () => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		await pane(t("nodes.connectDevice"), t("nodes.invitation"))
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
			if (n === nodes[0]) await helpShot(profile, "connect")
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
	await step("Die drei Rechte dieser App entziehen (Zugang → Entziehen)", async () => {
		await workspace("workspace.access")
		await page(`A.until(() => document.querySelector("[data-access-section=device]"), "who may do what")`)
		await helpShot(profile, "revoke")
		for (let i = 0; i < nodes.length; i++) {
			await act(`A.click(${q(t("access.revoke"))}, document.querySelector("[data-access-section=device]"))`, t("access.revokedDone"))
			await sleep(300)
		}
		const left = await page<number>(`[...document.querySelectorAll("[data-access-section=device] button")].filter((b) => A.visible(b) && b.innerText.includes(${q(t("access.revoke"))})).length`)
		assert.equal(left, 0, "still something to revoke")
		// the revoked ones on request
		await page(`(() => { const s = [...document.querySelectorAll("input[role=switch]")].find((i) => A.visible(i) && i.closest("label, div")?.innerText.includes(${q(head("access.showOld"))})); if (s && !s.checked) s.click(); return true })()`)
		await page(`A.until(() => document.querySelector("[data-access-section=device]")?.innerText.includes(${q(t("access.revoked"))}), "revoked in the list")`)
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
		const rows = await page<number>(`document.querySelectorAll("[data-node-row]").length`)
		assert.equal(rows, 6, "one line per connection")
		const bar = await page<string>(`document.querySelector("[data-status=nodes]").innerText`)
		assert.ok(bar.includes(t("statusbar.nodes", { n: 6, r: 3 })), `status bar: ${bar}`)
		await helpShot(profile, "start")
	})

	await step("Protokoll: App und Knoten zusammen, Filter nach Warnungen", async () => {
		await workspace("workspace.log")
		await page(`A.until(() => document.querySelector("[data-log-view]"), "log view")`)
		const connected = t("network.connected", { to: "" })
		await page(`A.until(() => [...document.querySelectorAll("[data-log-row=app]")].some((r) => r.innerText.includes(${q(connected)})), "app entry for a connect")`)
		await page(`A.until(() => document.querySelector("[data-log-row=node]"), "node entries")`)
		// the refused admin.roots.ls calls are in the nodes' logs as warnings
		await page(`document.querySelector("[data-log-view] [data-level=warning]").click()`)
		await page(`A.until(() => document.querySelector("[data-log-row=node]")?.innerText.includes(${q(t("log.kind.forbidden"))}), "refused call as a warning")`)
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
		await page(`(() => { const el = document.querySelector("[data-help-view] nav input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "einladung"); el.dispatchEvent(new Event("input", { bubbles: true })) })()`)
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
for (const f of [APP, GO_ENGINE, TS_ENGINE]) assert.ok(existsSync(f), `missing ${f}`)
const base = mkdtempSync(join(tmpdir(), "alligator-acceptance-"))
let failed = false
try {
	await startApp()
	await page(`A.until(() => document.readyState === "complete" && document.querySelectorAll("button").length > 5, "app ready", 30000)`)
	await sleep(500)
	L = (await page<boolean>(`A.text().includes(${q(TEXTS.en["workspace.network"])}) && !A.text().includes(${q(TEXTS.de["workspace.network"])})`)) ? TEXTS.en : TEXTS.de
	for (const p of profiles) await acceptance(p, base)
	console.log(`\nAbnahme der App bestanden (${profiles.join(", ")}, ${stepNo} Schritte)`)
} catch (e) {
	failed = true
	console.error(`\n${(e as Error).message}`)
} finally {
	app?.kill()
	await sleep(500)
	if (!failed) rmSync(base, { recursive: true, force: true })
	else console.error(`Dateien der Abnahme: ${base}`)
}
process.exit(failed ? 1 : 0)
