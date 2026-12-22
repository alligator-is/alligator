/**
 * Serves the static export (`out/`) like GitHub Pages does, to check the built site locally:
 * `/path/` → `path/index.html`, `/path` → redirect to `/path/`, otherwise `404.html`.
 *
 *   node scripts/serve.ts [folder=out] [host=127.0.0.1] [port=3211]
 */
import { createReadStream, existsSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, resolve, sep } from "node:path"

const [root = "out", host = "127.0.0.1", port = "3211"] = process.argv.slice(2)
const base = resolve(root)

const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".png": "image/png",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".woff": "font/woff",
}

/** The file for a URL path inside `base`, or undefined. */
function fileFor(path: string): string | undefined {
	const file = resolve(join(base, decodeURIComponent(path)))
	if (file !== base && !file.startsWith(base + sep)) return undefined
	if (!existsSync(file)) return undefined
	return statSync(file).isDirectory() ? (existsSync(join(file, "index.html")) ? join(file, "index.html") : undefined) : file
}

createServer((req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost")
	const path = url.pathname
	const file = fileFor(path)
	if (file && !path.endsWith("/") && file.endsWith(`${sep}index.html`) && !path.endsWith("index.html")) {
		res.writeHead(301, { location: `${path}/${url.search}` }).end()
		return
	}
	const found = file ?? join(base, "404.html")
	res.writeHead(file ? 200 : 404, { "content-type": TYPES[extname(found)] ?? "application/octet-stream" })
	createReadStream(found).pipe(res)
}).listen(Number(port), host, () => console.log(`serving ${root} at http://${host}:${port}/`))
