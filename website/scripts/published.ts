/**
 * Puts what goes online into its own folder. With the Impressum set that is the whole export.
 * Without it the site is only a preview and stays offline: only `/`, `/go/` (for `go get`) and
 * the 404 page go online, without scripts, with the files they need. GitHub Pages cannot ask for
 * a password, so everything that is published can be read by everyone.
 *
 *   node scripts/published.ts [from=out] [to=published]
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"
import { preview } from "../lib/legal.ts"

const [from = "out", to = "published"] = process.argv.slice(2)
const PAGES = ["index.html", "go/index.html", "404.html"]
/** Addresses inside the site that a published page may name. */
const ALLOWED = /^\/(go\/|brand\/[\w.-]+|_next\/static\/[\w./-]+\.css)?$/

function put(path: string, content: string | Buffer): void {
	const target = join(to, path)
	mkdirSync(dirname(target), { recursive: true })
	writeFileSync(target, content)
}

function withoutScripts(html: string): string {
	return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "").replace(/<link\b[^>]*\bas="script"[^>]*>/g, "")
}

/** Addresses of this site that a page names, as paths. */
function inside(html: string): string[] {
	const found = [...html.matchAll(/\b(?:href|src)="(https:\/\/alligator\.is)?([^"]*)"/gi)]
	const paths = found.filter((m) => m[1] || (m[2]!.startsWith("/") && !m[2]!.startsWith("//"))).map((m) => m[2] || "/")
	return [...new Set(paths)]
}

function fontsOf(css: string): string[] {
	const urls = [...readFileSync(join(from, css), "utf8").matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((m) => m[1]!)
	return urls.filter((u) => !u.startsWith("data:")).map((u) => (u.startsWith("/") ? u.slice(1) : posix.join(posix.dirname(css), u)))
}

function onlyStart(): number {
	const files = new Set(["CNAME"])
	for (const page of PAGES) {
		const html = withoutScripts(readFileSync(join(from, page), "utf8"))
		for (const path of inside(html)) {
			if (!ALLOWED.test(path)) throw new Error(`${page} names ${path}, which stays offline while the site is a preview`)
			if (!path.endsWith("/")) files.add(path.slice(1))
		}
		put(page, html)
	}
	for (const css of [...files].filter((f) => f.endsWith(".css"))) for (const font of fontsOf(css)) files.add(font)
	for (const file of files) put(file, readFileSync(join(from, file)))
	return PAGES.length + files.size
}

if (!existsSync(join(from, "index.html"))) throw new Error(`${from}/ has no export: run npm run build first`)
rmSync(to, { recursive: true, force: true })
if (preview()) console.log(`published: only the start page, ${onlyStart()} files in ${to}/ (no Impressum yet)`)
else {
	cpSync(from, to, { recursive: true })
	console.log(`published: the whole site in ${to}/`)
}
