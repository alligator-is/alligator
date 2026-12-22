/**
 * Builds the browser library (PLANUNG WS21): follows the runtime imports of src/browser.ts,
 * strips the types of every module (Node's `stripTypeScriptTypes`, no bundler, SPEC A.1) and
 * writes them as `.js`; the files of the @noble packages that are reached are copied next to
 * them. A page loads them with the import map `importmap.json` (bare `@noble/…` → `vendor/`).
 *
 *   node src/bin/build-browser.ts [--out dist-browser]     (npm run build:browser)
 *
 * Output: `<out>/alligator/*.js`, `<out>/vendor/@noble/<package>/…`, `<out>/importmap.json`
 * (paths relative to `<out>`) and `<out>/LICENSES.txt` with the licenses of the packages.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const js = fileURLToPath(new URL("../..", import.meta.url));
const IMPORT = /^((?:import|export)\s[^;]*?\sfrom\s*)(["'])([^"']+)\2/gms;
const SIDE = /^import\s*(["'])([^"']+)\1/gm;

/** Runtime specifiers of a module (lines with only types are gone after stripping). */
function specifiers(code: string): string[] {
	return [...code.matchAll(IMPORT)].filter((m) => !/^(?:import|export)\s+type\s/.test(m[0])).map((m) => m[3]!).concat([...code.matchAll(SIDE)].map((m) => m[2]!));
}

/** Path of a bare `@noble/<pkg>/<sub>` in node_modules (their exports map every file to itself). */
function noblePath(spec: string): { pkg: string; file: string } {
	const m = /^@noble\/([a-z-]+)(?:\/(.+))?$/.exec(spec);
	if (!m) throw new Error(`build-browser: package outside @noble: ${spec}`);
	const pkg = m[1]!;
	return { pkg, file: join(js, "node_modules", "@noble", pkg, m[2] ?? "index.js") };
}

export function buildBrowser(out: string): { modules: number; vendor: number } {
	rmSync(out, { recursive: true, force: true });
	const ours = new Set<string>();
	const vendor = new Set<string>();
	const pkgs = new Set<string>();
	const todo = [join(js, "src", "browser.ts")];
	while (todo.length) {
		const f = todo.pop()!;
		if (ours.has(f)) continue;
		ours.add(f);
		const code = stripTypeScriptTypes(readFileSync(f, "utf8"), { mode: "strip" });
		for (const s of specifiers(code)) {
			if (s.startsWith("node:")) throw new Error(`build-browser: ${relative(js, f)} imports ${s} (WS21)`);
			if (s.startsWith(".")) todo.push(resolve(dirname(f), s));
			else {
				const n = noblePath(s);
				pkgs.add(n.pkg);
				vendor.add(n.file);
			}
		}
		const target = join(out, "alligator", relative(join(js, "src"), f).replace(/\.ts$/, ".js"));
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, code.replace(IMPORT, (all, head: string, q: string, s: string) => (s.startsWith(".") ? `${head}${q}${s.replace(/\.ts$/, ".js")}${q}` : all)));
	}
	// the noble files that are reached, with their own relative and bare imports
	const seen = new Set<string>();
	const vtodo = [...vendor];
	while (vtodo.length) {
		const f = vtodo.pop()!;
		if (seen.has(f)) continue;
		seen.add(f);
		const code = readFileSync(f, "utf8");
		for (const s of specifiers(code)) {
			if (s.startsWith(".")) vtodo.push(resolve(dirname(f), s));
			else {
				const n = noblePath(s);
				pkgs.add(n.pkg);
				vtodo.push(n.file);
			}
		}
		const target = join(out, "vendor", relative(join(js, "node_modules"), f));
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(f, target);
	}
	const imports: Record<string, string> = {};
	const licenses: string[] = [];
	for (const p of [...pkgs].sort()) {
		imports[`@noble/${p}/`] = `./vendor/@noble/${p}/`;
		const lic = join(js, "node_modules", "@noble", p, "LICENSE");
		const version = (JSON.parse(readFileSync(join(js, "node_modules", "@noble", p, "package.json"), "utf8")) as { version: string }).version;
		licenses.push(`@noble/${p} ${version}\n\n${existsSync(lic) ? readFileSync(lic, "utf8").trim() : "(no LICENSE file)"}\n`);
	}
	writeFileSync(join(out, "importmap.json"), JSON.stringify({ imports }, null, 2) + "\n");
	writeFileSync(join(out, "LICENSES.txt"), licenses.join("\n---\n\n"));
	return { modules: ours.size, vendor: seen.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const i = process.argv.indexOf("--out");
	const out = resolve(i > 0 ? process.argv[i + 1]! : join(js, "dist-browser"));
	const r = buildBrowser(out);
	console.log(`${out}: ${r.modules} modules, ${r.vendor} files from @noble`);
}
