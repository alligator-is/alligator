/**
 * Acceptance of phase 5 (PLANUNG 61, step 5.6) in the real app: root → token → managing nodes in
 * TS, Go and Rust, only through the app's own panels. The script starts the app with a DevTools port
 * on 127.0.0.1 (WebView2), clicks and types like a person and reads what the app shows; files are
 * read only where a person would copy a value (root ID file, token file, revocation file).
 *
 * Per profile (pq, then classic), in a fresh temp folder:
 * 1. Signing: a new root file.
 * 2. Run: three new nodes with this root (TS with a module `hello`, Go, Rust); in the editor of
 *    `node.json` `"mdns": false` (no multicast in the test), saved; started; connected locally.
 * 3. Managing over the local transport: roots of the node, a config change.
 * 4. Signing: tickets of the nodes, a token for this app (`admin.` and `hello`).
 * 5. Network: without token no connection; with the token connected, `admin.status` and `hello`
 *    allowed, `admin.roots.*` 403 (takeover protection, SPEC 11.1).
 * 6. Signing: the token revoked; the revocation given to each node (locally); then every call over
 *    the open connections 403 (SPEC 8.10).
 * 7. Everything closed, nodes stopped, root locked.
 *
 *   npm run acceptance                              (builds app, command and Go engine first)
 *   npm run acceptance -- --no-build --profile pq
 *
 * The app must not be running (WebView2 would reuse its browser process without the DevTools port).
 * Nodes listen only on 127.0.0.1.
 */
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
	const r = await send("Runtime.evaluate", { expression: `(async () => { if (!window.__acc) { ${HELPERS} } const A = window.__acc; return (${code}) })()`, awaitPromise: true, returnByValue: true })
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
		for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1 && n.textContent) seen.push(norm(n.textContent))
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
	const buttons = (text, root = document) => [...root.querySelectorAll("button,[role=tab],[role=option]")]
		// Fluent tabs hold their text twice (the second reserves the width of bold text)
		.filter((b) => visible(b) && [norm(b.innerText), norm(b.textContent), b.getAttribute("aria-label")]
			.some((x) => x === text || x === text + text || x === text + " " + text))
	async function click(text, root) {
		const b = await until(() => buttons(text, root).find(enabled), "button " + text)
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
	return { norm, visible, sleep, until, field, set, click, radio, panel, box, mark, expect, text, seen }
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

let stepNo = 0
async function step<T>(name: string, f: () => Promise<T>): Promise<T> {
	stepNo++
	const started = Date.now()
	try {
		const r = await f()
		console.log(`  ✔ ${stepNo}. ${name} (${Date.now() - started} ms)`)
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

/** Clicks into the visible Monaco editor and presses keys (names like `ctrl+End`, `End`, `Up`). */
/** Clicks into the visible editor (its middle: not on the shadow at the top when it is scrolled), then presses the keys. */
async function editorKeys(...keys: string[]): Promise<void> {
	const rect = await page<{ x: number, y: number }>(`(async () => { const e = [...document.querySelectorAll(".monaco-editor")].find(A.visible); e.scrollIntoView({ block: "center" }); await A.sleep(200); const r = e.getBoundingClientRect(); return { x: r.x + 80, y: r.y + r.height / 2 } })()`)
	for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: rect.x, y: rect.y, button: "left", clickCount: 1 })
	const codes: Record<string, [string, number]> = { Home: ["Home", 36], End: ["End", 35], Up: ["ArrowUp", 38], Down: ["ArrowDown", 40], a: ["KeyA", 65], Delete: ["Delete", 46], Backspace: ["Backspace", 8] }
	const mod = process.platform === "darwin" ? 4 : 2
	for (const k of keys) {
		const ctrl = k.startsWith("ctrl+")
		const name = ctrl ? k.slice(5) : k
		const [code, vk] = codes[name]
		const p = { key: name.length === 1 ? name : code.replace("Arrow", "Arrow"), code, windowsVirtualKeyCode: vk, modifiers: ctrl ? mod : 0 }
		await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...p })
		await send("Input.dispatchKeyEvent", { type: "keyUp", ...p })
	}
}

/** Types text into the focused editor (Monaco handles it like typing: indentation, closing brackets). */
async function typeText(text: string): Promise<void> {
	await send("Input.insertText", { text })
	await sleep(300)
}

async function acceptance(profile: "pq" | "classic", base: string): Promise<void> {
	console.log(`\nProfil ${profile}`)
	const dir = join(base, profile)
	mkdirSync(dir, { recursive: true })
	const rootFile = join(dir, "netz.root")
	const tokenFile = join(dir, "app.token")
	writeFileSync(join(dir, "hello.ts"), MODULE)

	// 1. a fresh root
	const rootId = await step("Root-Datei neu erstellen (Signieren)", async () => {
		await workspace("workspace.sign")
		await page(`A.panel(${q(t("signing.keys"))})`)
		await page(`A.radio(${q(t("signing.modeCreate"))})`)
		await page(`A.set(${q(t("signing.rootFile"))}, ${q(rootFile)})`)
		await page(`A.radio(${q(t(profile === "pq" ? "signing.profilePq" : "signing.profileClassic"))})`)
		await page(`A.set(${q(t("signing.passphrase"))}, ${q(PASSPHRASE)})`)
		await page(`A.set(${q(t("signing.passphraseRepeat"))}, ${q(PASSPHRASE)})`)
		await act(`A.click(${q(t("signing.create"))})`, t("signing.rootCreated"))
		const id = readFileSync(rootFile + ".id", "utf8").trim()
		await page(`A.until(() => A.text().includes(${q(id.slice(0, 14))}), "root in the list")`)
		return id
	})

	// 2. three nodes
	const nodes: NodeInfo[] = []
	for (const lang of LANGS) {
		const nodeDir = join(dir, `knoten-${lang}`)
		const json = join(nodeDir, "node.json")
		await step(`Knoten ${lang}: neu erstellen, mdns im Editor aus, speichern`, async () => {
			await workspace("workspace.run")
			await page(`A.panel(${q(t("run.title"))})`)
			const open = await page<boolean>(`(() => { try { return !!A.field(${q(t("run.dir"))}) } catch { return false } })()`)
			if (!open) await page(`A.click(${q(t("run.newTitle"))})`)
			await page(`A.set(${q(t("run.dir"))}, ${q(nodeDir)})`)
			await page(`A.set(${q(t("run.appKey"))}, ${q(APP_KEY)})`)
			await page(`A.radio(${q(profile)})`)
			await page(`A.set(${q(t("run.listen"))}, "/ip4/127.0.0.1/tcp/0")`)
			await page(`A.set(${q(t("run.roots"))}, ${q(rootId)})`)
			await act(`A.click(${q(t("run.create"))})`, t("run.created"))
			// the new node.json is in the editor
			// in the middle of the workspace (no dock tab): nothing to open
			await sleep(150)
			// the editor loads the new file (the path field shows it), then the text
			await page(`A.until(() => [...document.querySelectorAll("input")].some((i) => A.visible(i) && i.value === ${q(json)})
				&& [...document.querySelectorAll(".monaco-editor")].some((e) => A.visible(e) && e.innerText.includes(${q(profile)})), "editor with the new node.json")`)
			await sleep(400)
			// after the last value (the line before the closing brace) like a person would type it
			const before = readFileSync(json, "utf8")
			assert.match(before, /"access": "access\.datalog"\n}\n?$/, "node.json does not end with access")
			// the editor stays open in the middle: if the new file arrives only after typing, it replaces the text; type again
			for (let attempt = 0; attempt < 3; attempt++) {
				await editorKeys("ctrl+End", ...(before.endsWith("\n") ? ["Up", "Up"] : ["Up"]), "End")
				await typeText(`,\n"mdns": false`)
				await sleep(600)
				const typed = await page<boolean>(`[...document.querySelectorAll(".monaco-editor")].some((e) => A.visible(e) && /"mdns":\\s*false/.test(e.innerText.replace(/\\u00a0/g, " ")))`)
				if (typed) break
			}
			await act(`A.click(${q(t("run.save"))})`, t("run.saved"))
			const saved = JSON.parse(readFileSync(json, "utf8"))
			assert.equal(saved.mdns, false, "mdns not saved as false")
			assert.deepEqual(saved.roots, [rootId])
		})
		const info = await step(`Knoten ${lang}: starten (Engine ${lang === "ts" ? "Node.js mit Modul" : lang === "go" ? "Go" : "Rust"}) und lokal verbinden`, async () => {
			await page(`A.panel(${q(t("run.title"))})`)
			await page(`A.set(${q(t("run.path"))}, ${q(json)})`)
			await page(`A.radio(${q(lang === "ts" ? "Node.js" : lang === "go" ? "Go" : "Rust")})`)
			if (lang === "ts") {
				await page(`A.set(${q(t("run.program"))}, ${q(TS_ENGINE)})`)
				await page(`A.set(${q(t("run.modules"))}, ${q(join(dir, "hello.ts"))})`)
			}
			if (lang === "go") await page(`A.set(${q(t("run.program"))}, ${q(GO_ENGINE)})`)
			await act(`A.click(${q(t("run.start"))})`, t("run.started"))
			const name = `knoten-${lang}`
			const [shown, peer] = await page<[string, string]>(`A.until(() => { const b = A.box(${q(name)}, ${q(t("run.state.running"))}, "127.0.0.1", ${q(t("run.connect"))}); return [b.innerText, b.querySelector("[data-id]")?.dataset.id] }, "${name} running", 60000)`)
			const addr = shown.match(/(?:\/ip4\/)?127\.0\.0\.1(?::|\/tcp\/)(\d+)/)
			assert.ok(addr && peer, `no address or peer in: ${shown}`)
			await act(`(async () => { const b = A.box(${q(name)}, ${q(t("run.state.running"))}, ${q(t("run.connect"))}); await A.click(${q(t("run.connect"))}, b) })()`, t("run.connected"))
			return { lang, dir: nodeDir, json, peer, addr: `/ip4/127.0.0.1/tcp/${addr[1]}`, ticket: "" }
		})
		nodes.push(info)
	}

	/** Selects a connected node in the list "Nodes" (local or over the network). */
	const select = async (n: NodeInfo, kind: "local" | "network") => {
		await page(`A.panel(${q(t("nodes.title"))})`)
		await page(`(async () => {
			const o = await A.until(() => [...document.querySelectorAll("[role=option]")].find((o) => A.visible(o)
				&& o.querySelector(${q(`[data-id="${n.peer}"]`)}) && o.innerText.includes(${q(t("nodes.kind." + kind))})), "node ${n.lang} ${kind}")
			o.click()
		})()`)
		await sleep(300)
	}

	// 3. managing locally
	for (const n of nodes) {
		await step(`Knoten ${n.lang} lokal verwalten: Roots, Konfiguration ändern`, async () => {
			await workspace("workspace.access")
			await select(n, "local")
			await page(`A.panel(${q(t("roots.title"))})`)
			await page(`A.until(() => A.text().includes(${q(rootId.slice(0, 10))}), "root of the node")`)
			await page(`A.panel(${q(t("config.title"))})`)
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
		await workspace("workspace.network")
		await select(ts, "local")
		await page(`A.panel(${q(t("methods.title"))})`)
		await page(`(async () => { const o = await A.until(() => [...document.querySelectorAll("[role=listbox] > *")].find((x) => A.visible(x) && A.norm(x.innerText).split(" ")[0] === "upload"), "method upload"); o.click() })()`)
		await page(`A.until(() => document.querySelector("[data-stream=upload]"), "stream form")`)
		await page(`A.set(${q(t("stream.inFile"))}, ${q(inFile)})`)
		let from = await page<number>("A.mark()")
		await page(`A.click(${q(t("methods.start"))})`)
		const up = await page<string>(`A.expect(${from}, [${q(t("methods.result"))}], [${q(t("methods.callFailed"))}])`)
		assert.ok(up.includes("100000"), `upload result: ${up}`)
		await page(`(async () => { const o = await A.until(() => [...document.querySelectorAll("[role=listbox] > *")].find((x) => A.visible(x) && A.norm(x.innerText).split(" ")[0] === "download"), "method download"); o.click() })()`)
		await page(`A.until(() => document.querySelector("[data-stream=download]"), "stream form")`)
		await formArgs("download", [5500])
		await page(`A.set(${q(t("stream.outFile"))}, ${q(outFile)})`)
		from = await page<number>("A.mark()")
		await page(`A.click(${q(t("methods.start"))})`)
		const down = await page<string>(`A.expect(${from}, [${q(t("methods.result"))}], [${q(t("methods.callFailed"))}])`)
		assert.ok(down.includes("5500"), `download result: ${down}`)
		const got = readFileSync(outFile)
		assert.equal(got.length, 5500)
		assert.equal(got[1000], 1000 % 251)
	})

	// 4. tickets and the token for this app
	for (const n of nodes) {
		n.ticket = await step(`Ticket für Knoten ${n.lang}`, async () => {
			await workspace("workspace.sign")
			await page(`A.panel(${q(t("signing.ticketTitle"))})`)
			await page(`A.set(${q(t("signing.nodeJson"))}, ${q(n.json)})`)
			await page(`A.set(${q(t("signing.addrs"))}, ${q(n.addr)})`)
			await act(`A.click(${q(t("signing.ticketCreate"))})`, t("signing.ticketCreated"))
			// shown shortened; the whole ticket is what the copy button copies
			return page<string>(`A.until(() => [...document.querySelectorAll("[data-long^=alg1]")].find(A.visible)?.dataset.long, "ticket text")`)
		})
	}
	const token = await step("Token für diese App ausstellen (admin. und hello)", async () => {
		// in the middle of the workspace (no dock tab)
		await sleep(150)
		await page(`A.click(${q(t("signing.thisApp"))})`)
		const holder = await page<string>(`A.field(${q(t("signing.holder"))}).value`)
		assert.match(holder, /^[a-z2-7]{20,}$/, "holder is no peer ID")
		await page(`A.set(${q(t("signing.rights"))}, "hello")`)
		await page(`A.set(${q(t("signing.prefixes"))}, "admin.")`)
		await page(`A.set(${q(t("signing.outFile"))}, ${q(tokenFile)})`)
		await act(`A.click(${q(t("signing.issue"))})`, head("signing.issuedInfo"))
		return readFileSync(tokenFile, "utf8").trim()
	})

	// 5. over the network
	const connectNet = async (n: NodeInfo, tokens: string) => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		await page(`A.click(${q(t("nodes.network"))})`)
		await page(`A.set(${q(t("nodes.ticket"))}, ${q(n.ticket)})`)
		await page(`A.set(${q(t("nodes.peer"))}, "")`)
		await page(`A.set(${q(t("nodes.addr"))}, "")`)
		await page(`A.radio(${q(profile)})`)
		await page(`A.set(${q(t("nodes.appKey"))}, ${q(APP_KEY)})`)
		await page(`A.set(${q(t("nodes.tokens"))}, ${q(tokens)})`)
	}
	/** Calls a method on the selected node in the panel "Methods"; the result text, or the error. */
	const callMethod = async (method: string, args: string): Promise<{ ok: boolean, text: string }> => {
		await page(`A.panel(${q(t("methods.title"))})`)
		// the method in the list (name and kind badge), by its name
		await page(`(async () => { const o = await A.until(() => [...document.querySelectorAll("[role=listbox] > *")].find((x) => A.visible(x) && A.norm(x.innerText).split(" ")[0] === ${q(method)}), "method ${method}"); o.click() })()`)
		await formArgs(method, JSON.parse(args) as unknown[])
		const from = await page<number>("A.mark()")
		await page(`A.click(${q(t("methods.call"))})`)
		const started = Date.now()
		const got = await page<string>(`A.expect(${from}, [${q(t("methods.result"))}, ${q(t("methods.callFailed"))}], [])`)
		if (process.env.ACCEPTANCE_TIMES) console.log(`    ${method}: ${Date.now() - started} ms – ${got.slice(0, 120)}`)
		return { ok: !got.includes(t("methods.callFailed")), text: got }
	}
	for (const n of nodes) {
		await step(`Knoten ${n.lang} über das Netz ohne Token: keine Verbindung`, async () => {
			await connectNet(n, "")
			const from = await page<number>("A.mark()")
			await page(`A.click(${q(t("nodes.connect"))})`)
			const started = Date.now()
			const got = await page<string>(`A.expect(${from}, [${q(t("network.connectFailed"))}], [${q(head("nodes.connected"))}], 180000)`)
			console.log(`    abgewiesen nach ${Date.now() - started} ms`)
			const cause = t("error.notAdmitted", { to: "X" }).split(": ")[1].slice(0, 30)
			assert.ok(got.includes(cause), `no clear reason: ${got}`)
		})
		await step(`Knoten ${n.lang} über das Netz mit Token: admin.status ja, admin.roots.* 403${n.lang === "ts" ? ", hello ja" : ""}`, async () => {
			await connectNet(n, tokenFile)
			await act(`A.click(${q(t("nodes.connect"))})`, head("nodes.connected"))
			await select(n, "network")
			const status = await callMethod("admin.status", "[]")
			assert.ok(status.ok && status.text.includes("peer"), `admin.status: ${status.text}`)
			const roots = await callMethod("admin.roots.ls", "[]")
			assert.ok(!roots.ok && roots.text.includes("403"), `admin.roots.ls: ${roots.text}`)
			if (n.lang === "ts") {
				const hello = await callMethod("hello", `["Alligator"]`)
				assert.ok(hello.ok && hello.text.includes("hi Alligator"), `hello: ${hello.text}`)
			}
		})
	}

	// 6. revoke
	const revocation = await step("Token widerrufen (Signieren)", async () => {
		await workspace("workspace.sign")
		await page(`A.panel(${q(t("signing.inspectTitle"))})`)
		await page(`A.set(${q(t("signing.token"))}, ${q(token)})`)
		await act(`A.click(${q(t("signing.check"))})`, t("signing.checked"))
		await page(`A.click(${q(t("signing.revoke"))})`)
		await act(`A.click(${q(t("view.sure"))})`, head("signing.revokedInfo"))
		const rev = readdirSync(dir).filter((f) => f.endsWith(".rev"))
		assert.equal(rev.length, 1, `revocation files: ${rev.join(", ")}`)
		return join(dir, rev[0])
	})
	for (const n of nodes) {
		await step(`Widerruf an Knoten ${n.lang} (lokal), danach über das Netz 403`, async () => {
			await workspace("workspace.access")
			await select(n, "local")
			await page(`A.panel(${q(t("revocations.title"))})`)
			await page(`A.set(${q(t("revocations.file"))}, ${q(revocation)})`)
			await act(`A.click(${q(t("revocations.put"))})`, t("revocations.added"))
			await workspace("workspace.network")
			await select(n, "network")
			const status = await callMethod("admin.status", "[]")
			assert.ok(!status.ok && status.text.includes("403"), `admin.status after revocation: ${status.text}`)
			if (n.lang === "ts") {
				const hello = await callMethod("hello", `["Alligator"]`)
				assert.ok(!hello.ok && hello.text.includes("403"), `hello after revocation: ${hello.text}`)
			}
		})
	}

	// 6b. the overview with everything running
	await step("Übersicht: Kennzahlen, Netz-Graph, Statuszeile, Ausgestellt", async () => {
		await workspace("workspace.overview")
		await page(`A.until(() => document.querySelector("[data-overview=full]"), "overview")`)
		// six connections (local and over the network to three nodes): one point per node
		const points = await page<number>(`A.until(() => { const n = document.querySelectorAll("[data-graph=node]").length; return n >= 3 && n }, "nodes in the graph")`)
		assert.equal(points, 3, "one point per node")
		const tile = await page<string>(`document.querySelector(${q(`[data-tile="${t("overview.tile.connected")}"]`)}).innerText`)
		assert.ok(/\b6\b/.test(tile), `connected tile: ${tile}`)
		const bar = await page<string>(`document.querySelector("[data-status=nodes]").innerText`)
		assert.ok(bar.includes(t("statusbar.nodes", { n: 6, r: 3 })), `status bar: ${bar}`)
		// the issued token, revoked, in the timeline (with expired and revoked ones)
		await workspace("workspace.sign")
		await page(`A.panel(${q(t("issued.title"))})`)
		await page(`(() => { const s = [...document.querySelectorAll("input[role=switch]")].find((i) => A.visible(i) && i.closest("label, div")?.innerText.includes(${q(t("issued.all"))})); if (s && !s.checked) s.click(); return true })()`)
		await page(`A.until(() => document.querySelector("[data-issued=timeline] [data-state=revoked]"), "revoked token in the timeline")`)
	})

	// 7. tidy up
	await step("Alles trennen, Knoten stoppen, Root sperren", async () => {
		await workspace("workspace.network")
		await page(`A.panel(${q(t("nodes.title"))})`)
		await page(`(async () => { for (let i = 0; i < 20; i++) { const b = [...document.querySelectorAll("button[aria-label]")].find((b) => A.visible(b) && b.getAttribute("aria-label") === ${q(t("nodes.disconnect"))}); if (!b) break; b.click(); await A.sleep(300) } })()`)
		await workspace("workspace.run")
		await page(`A.panel(${q(t("run.title"))})`)
		for (const n of nodes) await act(`(async () => { const b = A.box(${q(`knoten-${n.lang}`)}, ${q(t("run.state.running"))}, ${q(t("run.stop"))}); await A.click(${q(t("run.stop"))}, b) })()`, t("run.stopped"))
		await workspace("workspace.sign")
		await page(`A.panel(${q(t("signing.keys"))})`)
		await act(`A.click(${q(t("signing.lock"))})`, t("signing.locked"))
	})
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
