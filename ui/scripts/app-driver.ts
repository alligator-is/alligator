/**
 * Driving the real app for the acceptance scripts (`acceptance.ts`, `invite-check.ts`): build, start with a
 * DevTools port on 127.0.0.1 (WebView2), run code in the page with helpers that find fields by label and
 * buttons by text like a person would, wait for messages, steps with a screenshot on failure, pictures for
 * the help guides (in the app and on the website).
 */
import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process"
import { mkdirSync, openSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { freePort } from "../../js/src/test-port.ts"
import { TEXTS } from "../src/texts.ts"

export const ui = join(dirname(fileURLToPath(import.meta.url)), "..")
export const repo = join(ui, "..")
export const exe = process.platform === "win32" ? ".exe" : ""
export const APP = join(repo, "target", "debug", `alligator-ui${exe}`)
export const PORT = 9339
/**
 * `ACCEPTANCE_BESIDE=1`: the app under test gets an identifier of its own and with it folders of its own
 * (identity, nodes that start with the app, links). So it can run beside an installed app that is in use.
 */
const BESIDE = process.env.ACCEPTANCE_BESIDE === "1"
const BESIDE_CONFIG = JSON.stringify({ identifier: "dev.alligator.desktop.acceptance" })

// ---------------------------------------------------------------------------------------------
// Build and start

export function build(withGo = true): void {
	const steps: Array<[string, string[], string]> = [
		...(withGo ? [["go", ["build", "-o", `bin/alligator-node${exe}`, "./cmd/alligator-node"], join(repo, "go")] as [string, string[], string]] : []),
		["cargo", ["build", "--quiet", "-p", "alligator-is-cli"], repo],
		// with the frontend inside (a plain cargo build would load it from the dev server)
		[process.execPath, [join(ui, "node_modules", "@tauri-apps", "cli", "tauri.js"), "build", "--debug", "--no-bundle", ...(BESIDE ? ["--config", BESIDE_CONFIG] : [])], ui],
	]
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd, stdio: "inherit" })
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`)
	}
}

/** Is an app running that would be in the way? With `ACCEPTANCE_BESIDE=1` only one built here. */
export function appRunning(): boolean {
	if (process.platform !== "win32") return false
	if (BESIDE) {
		// not Get-Process alligator-ui: that ends with an error if there is none
		const paths = execFileSync("powershell", ["-NoProfile", "-Command", "Get-Process | Where-Object Name -eq alligator-ui | ForEach-Object Path"], { encoding: "utf8" })
		return paths.split(/\r?\n/).some((p) => p.toLowerCase() === APP.toLowerCase())
	}
	const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq alligator-ui.exe", "/NH"], { encoding: "utf8" })
	return out.includes("alligator-ui.exe")
}

let app: ChildProcess | undefined
process.on("exit", () => app?.kill())

/** The app's web part keeps its own settings (layout, remembered paths, issued tokens) for the acceptance, not the user's. */
export const WEB_DATA = join(tmpdir(), "alligator-acceptance-webview")

export async function startApp(webData = WEB_DATA, args: string[] = []): Promise<void> {
	// WebView2 of an earlier run may hold its folder a moment longer
	rmSync(webData, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
	app = spawn(APP, args, {
		env: {
			...process.env,
			// no questions of the system (the script cannot answer them), and no kept connections
			ALLIGATOR_APP_ACCEPTANCE: "1",
			WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT} --remote-allow-origins=http://127.0.0.1`,
			WEBVIEW2_USER_DATA_FOLDER: webData,
		},
		// APP_STDERR=<file>: what the app writes to stderr (panics), for finding a crash
		stdio: ["ignore", "ignore", process.env.APP_STDERR ? openSync(process.env.APP_STDERR, "w") : "ignore"],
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

export let send: (method: string, params?: object) => Promise<{ result?: any, error?: { message: string } }> = () => { throw new Error("not attached") }

async function attach(url: string): Promise<void> {
	const ws = new WebSocket(url)
	let n = 0
	const pending = new Map<number, (d: any) => void>()
	let closed = false
	ws.onmessage = (m) => {
		const d = JSON.parse(String(m.data))
		pending.get(d.id)?.(d)
		pending.delete(d.id)
	}
	await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
	// the app ended (or crashed): every open and later call fails instead of waiting forever
	ws.onclose = () => {
		closed = true
		for (const res of pending.values()) res({ error: { message: "the app closed its DevTools connection" } })
		pending.clear()
	}
	send = (method, params = {}) => new Promise((res) => {
		if (closed) return res({ error: { message: "the app closed its DevTools connection" } })
		const id = ++n
		pending.set(id, res)
		ws.send(JSON.stringify({ id, method, params }))
	})
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Runs `code` (an expression, may await) in the page; exceptions come back as errors, an element as `true`. */
export async function page<T = unknown>(code: string): Promise<T> {
	const r = await send("Runtime.evaluate", { expression: `(async () => { while (!document.body) await new Promise((r) => setTimeout(r, 50)); if (!window.__acc) { ${HELPERS} } const A = window.__acc; const v = await (${code}); return v instanceof Node ? true : v })()`, awaitPromise: true, returnByValue: true })
	if (r.error) throw new Error(r.error.message)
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

export let L: Record<string, string> = TEXTS.de
/** A text of the app in its current language, with `{name}` replaced. */
export function t(key: string, params: Record<string, string | number> = {}): string {
	const s = L[key]
	if (s === undefined) throw new Error(`no text ${key}`)
	return s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`))
}
/** The part of a text before its first `{…}` (for texts with a value inside). */
export const head = (key: string) => t(key).split("{")[0].trim()

export const q = JSON.stringify
/** Titles of error notifications ("… fehlgeschlagen"). */
export const FAILED = ["fehlgeschlagen", "failed"]

export async function workspace(key: string): Promise<void> {
	await page(`A.click(${q(t(key))})`)
	await sleep(200)
}

/** Clicks and waits for the success text of the action (an error toast fails the step). */
export async function act(code: string, success: string | string[], failures = FAILED): Promise<string> {
	const from = await page<number>("A.mark()")
	await page(code)
	return page<string>(`A.expect(${from}, ${q([success].flat())}, ${q(failures)})`)
}

/**
 * ACCEPTANCE_HELP_SHOTS: pictures for the guides (pq only). `1`: one per guide for the help workspace of the
 * app, as PNG into ui/public/help (not checked in; the next build takes them). A folder: for the website
 * (`scripts/help-shots.ts`), as WebP, also pictures of single steps (`start-3`: guide start, step 3).
 * `selector`: a part of the page, else the whole window.
 */
const SHOTS = process.env.ACCEPTANCE_HELP_SHOTS ?? ""
const HELP_DIR = SHOTS === "1" ? join(ui, "public", "help") : SHOTS
export async function helpShot(profile: string, id: string, selector?: string): Promise<void> {
	const web = SHOTS !== "1"
	if (!HELP_DIR || profile !== "pq" || (!web && id.includes("-"))) return
	await sleep(400)
	const clip = selector ? await page<{ x: number, y: number, width: number, height: number }>(`(async () => {
		const e = ${selector}
		e.scrollIntoView({ block: "nearest" })
		await A.sleep(300)
		const r = e.getBoundingClientRect()
		return { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: Math.min(innerWidth, r.width + 16), height: Math.min(innerHeight, r.height + 16) }
	})()`) : undefined
	// messages of earlier steps would cover the picture, and the mouse over the window would light up what
	// is below it: both off while it is taken
	await page(`(() => { const s = document.createElement("style"); s.id = "__noToasts"; s.textContent = ".fui-Toast, .fui-Toaster, [data-toaster] { visibility: hidden !important } *, *::before, *::after { pointer-events: none !important }"; document.head.append(s); return 1 })()`)
	await sleep(150)
	const r = await send("Page.captureScreenshot", { format: web ? "webp" : "png", ...(web ? { quality: 85 } : {}), ...(clip ? { clip: { ...clip, scale: 1 } } : {}) })
	await page(`(document.getElementById("__noToasts")?.remove(), 1)`)
	if (!r.result) throw new Error(`picture ${id}: ${r.error?.message}`)
	mkdirSync(HELP_DIR, { recursive: true })
	writeFileSync(join(HELP_DIR, `${id}.${web ? "webp" : "png"}`), Buffer.from(r.result.data, "base64"))
}

export let stepNo = 0
export async function step<T>(name: string, f: () => Promise<T>): Promise<T> {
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
			if (!r.result) return
			const file = join(tmpdir(), `alligator-acceptance-${stepNo}.png`)
			writeFileSync(file, Buffer.from(r.result.data, "base64"))
			console.log(`    screenshot: ${file}`)
		}, () => {})
		throw e
	}
}

/** Waits until the app's page is loaded; the first start after a build loads it once more. */
export async function appReady(): Promise<void> {
	for (let i = 0; ; i++) {
		try {
			await page(`A.until(() => document.readyState === "complete" && document.querySelectorAll("button").length > 5, "app ready", 30000).then(() => true)`)
			await sleep(500)
			await page("true")
			return
		} catch (e) {
			// `cargo test -p alligator-ui` replaces the program by one that wants the development server
			if (await page<boolean>(`location.protocol === "chrome-error:"`).catch(() => false)) throw new Error("this alligator-ui looks for the development server: build the app again (without --no-build)")
			if (i >= 5 || !String((e as Error).message).includes("context")) throw e
			await sleep(1000)
		}
	}
}

/** The language the app shows (German unless only English texts are there). */
export async function detectLang(): Promise<void> {
	L = (await page<boolean>(`A.text().includes(${q(TEXTS.en["workspace.network"])}) && !A.text().includes(${q(TEXTS.de["workspace.network"])})`)) ? TEXTS.en : TEXTS.de
}

/**
 * The app's language and look for a run: ACCEPTANCE_LANG (de, en, fr, it, es), ACCEPTANCE_LIGHT=1 and
 * ACCEPTANCE_HIDE_IDS=1 (IDs masked on the screen: pictures show no peer ID, also not the app's own, which
 * comes from the user's app data folder); without them dark, IDs shown and the language as the system has
 * it (`detectLang`). The app keeps them in its settings (localStorage of the run's WebView folder, prefix
 * `alligator:`) and reads them when it starts: set for each run, so one run's choice does not stay for the
 * next, and the page loaded again when they change.
 */
export async function setLook(): Promise<void> {
	const lang = process.env.ACCEPTANCE_LANG as keyof typeof TEXTS | undefined
	if (lang && !TEXTS[lang]) throw new Error(`ACCEPTANCE_LANG: the app has no texts in ${lang}`)
	const want: Record<string, string | null> = {
		"alligator:lang": lang ? JSON.stringify(lang) : null,
		"alligator:dark": process.env.ACCEPTANCE_LIGHT === "1" ? "false" : null,
		"alligator:hideIds": process.env.ACCEPTANCE_HIDE_IDS === "1" ? "true" : null,
	}
	const changed = await page<boolean>(`(() => {
		const want = ${JSON.stringify(want)}
		let changed = false
		for (const [k, v] of Object.entries(want)) {
			if (localStorage.getItem(k) === v) continue
			if (v === null) localStorage.removeItem(k)
			else localStorage.setItem(k, v)
			changed = true
		}
		return changed
	})()`)
	if (changed) {
		await page(`(() => {
			window.__beforeLook = true
			location.reload()
			return true
		})()`)
		// the old page answers until the new one replaces it
		const end = Date.now() + 30_000
		while (await page<boolean>("!!window.__beforeLook").catch(() => true)) {
			if (Date.now() > end) throw new Error("the app did not load again with the new settings")
			await sleep(200)
		}
		await appReady()
	}
	if (lang) L = TEXTS[lang]
	else await detectLang()
}

const SCHEME_KEY = "HKCU\\Software\\Classes\\alligator"

/**
 * The app registers the scheme `alligator` for itself when no other program has it (deep link, Windows): its registration
 * before a run, exported to a file in `dir`, or undefined when there was none.
 */
export function saveScheme(dir: string): string | undefined {
	if (process.platform !== "win32") return undefined
	const file = join(dir, "scheme.reg")
	try {
		execFileSync("reg", ["export", SCHEME_KEY, file, "/y"], { stdio: "ignore" })
		return file
	} catch {
		return undefined
	}
}

/** Puts back the registration `saveScheme` saw (none: removed). */
export function restoreScheme(saved: string | undefined): void {
	if (process.platform !== "win32") return
	try {
		execFileSync("reg", ["delete", SCHEME_KEY, "/f"], { stdio: "ignore" })
	} catch {
		// not there
	}
	if (saved) execFileSync("reg", ["import", saved], { stdio: "ignore" })
}

/** Ends the app started by `startApp`. */
export function stopApp(): void {
	app?.kill()
}

/** The app of this script, also when it has started itself anew (with a link): process and command line. Windows only. */
export function appProcesses(): Array<{ pid: number, line: string }> {
	const query = "Get-CimInstance Win32_Process -Filter \"Name='alligator-ui.exe'\" | ForEach-Object { \"$($_.ProcessId)|$($_.ExecutablePath)|$($_.CommandLine)\" }"
	const out = execFileSync("powershell", ["-NoProfile", "-Command", query], { encoding: "utf8" })
	return out.split(/\r?\n/).map((l) => l.split("|")).filter((x) => x[1]?.toLowerCase() === APP.toLowerCase())
		.map((x) => ({ pid: Number(x[0]), line: x.slice(2).join("|") }))
}

/** Free ports on 127.0.0.1 (nodes get fixed ports: tickets and invitations need them). */
export async function freePorts(n: number): Promise<number[]> {
	const ports: number[] = []
	while (ports.length < n) ports.push(await freePort())
	return ports
}
