/**
 * The app key from a file across languages (`appKeyFile`, SPEC 11.4, PLANUNG AK3): nodes from
 * node.json in TypeScript, Go and Rust (the NAT drivers `nattest`), everything on 127.0.0.1.
 *
 * - Each language as server and as client, each once with `appKey` in node.json and once with the same
 *   key in a file (with the line end of Unix or of Windows): all 36 combinations connect and call echo.
 * - A client whose file holds another key gets no connection, one per language.
 *
 *   node interop/app-key.ts               (builds the drivers first)
 *   node interop/app-key.ts --no-build    (from interop/run.ts, which built them)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];
const DRIVERS: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [join(root, "js/src/bin/nattest.ts")]],
	go: [join(root, `go/bin/nattest${exe}`), []],
	rust: [join(root, `target/debug/nattest${exe}`), []],
};
const forms = ["value", "file"] as const;
type Form = (typeof forms)[number];

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/nattest${exe}`, "./cmd/nattest"], "go"],
		["cargo", ["build", "--quiet", "--bins"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

const running = new Set<ChildProcess>();
process.on("exit", () => {
	for (const c of running) c.kill();
});

const work = mkdtempSync(join(tmpdir(), "alligator-appkey-"));
let folders = 0;

/** A copy of the folder `name` with the key in node.json or in a file; the path of its node.json. */
function configure(name: string, form: Form, listen: string[], key?: string): string {
	const dir = join(work, `${name}-${++folders}`);
	cpSync(join(work, name), dir, { recursive: true });
	const file = join(dir, "node.json");
	const { appKey, ...json } = JSON.parse(readFileSync(file, "utf8"));
	delete json.relay;
	const given = key ?? appKey;
	if (form === "file") writeFileSync(join(dir, "app.key"), given + (folders % 2 ? "\n" : "\r\n"));
	writeFileSync(file, JSON.stringify({ ...json, listen, ...(form === "file" ? { appKeyFile: "app.key" } : { appKey: given }) }));
	return file;
}

/** Starts a serving node; resolves with the port of its WebSocket listener. */
async function serve(lang: Lang, config: string): Promise<{ child: ChildProcess; port: string }> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "run", config], { stdio: ["pipe", "pipe", "inherit"] });
	running.add(child);
	child.once("exit", () => running.delete(child));
	const line = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", (code) => reject(new Error(`${lang} node exited (${code})`)));
	});
	return { child, port: new URL((JSON.parse(line) as { webSockets: string[] }).webSockets[0]!).port };
}

/** Stops a serving node cleanly (end of stdin), at the latest after 5 s hard. */
function stop(child: ChildProcess): Promise<void> {
	return new Promise((resolve) => {
		if (child.exitCode !== null) return resolve();
		const timer = setTimeout(() => child.kill(), 5000);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
		child.stdin!.end();
	});
}

/** Dials once; true if it is connected and echo answers. */
function dial(lang: Lang, config: string, peer: string, port: string): Promise<{ ok: boolean; out: string }> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "run", config, "dial", peer, `/ip4/127.0.0.1/tcp/${port}/ws`], { env: { ...process.env, ALLIGATOR_DIAL_TRIES: "1" } });
	running.add(child);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const timer = setTimeout(() => child.kill(), 30_000);
	return new Promise((resolve) => {
		// not "exit": it may come before the last line of the output is read
		child.once("close", () => {
			clearTimeout(timer);
			running.delete(child);
			resolve({ ok: /"connected": ?true/.test(out) && /"echo": ?true/.test(out), out: out.trim() });
		});
	});
}

if (!process.argv.includes("--no-build")) build();

let failed = 0;
try {
	const init = spawnSync(DRIVERS.rust[0], ["init", work], { encoding: "utf8" });
	if (init.status !== 0) throw new Error(`nattest init: ${init.stderr}`);
	const target = (JSON.parse(init.stdout) as { peers: Record<string, string> }).peers.b!;
	const report = (ok: boolean, line: string, out: string) => {
		if (!ok) failed++;
		console.log(`${line.padEnd(28)}${ok ? "ok" : `ERROR ✗  ${out}`}`);
	};
	console.log("App key in node.json (value) or in a file: server, client");
	const servers = langs.flatMap((lang) => forms.map((form) => ({ lang, form })));
	const lines = await Promise.all(
		servers.map(async (s) => {
			const node = await serve(s.lang, configure("b", s.form, ["/ip4/127.0.0.1/tcp/0/ws"]));
			const out: Array<Parameters<typeof report>> = [];
			try {
				for (const lang of langs) {
					for (const form of forms) {
						const r = await dial(lang, configure("a", form, []), target, node.port);
						out.push([r.ok, `${s.lang} ${s.form}`.padEnd(12) + `${lang} ${form}`, r.out]);
					}
				}
				if (s.form === "file") {
					const r = await dial(s.lang, configure("a", "file", [], "another-network"), target, node.port);
					out.push([!r.ok && !/"connected": ?true/.test(r.out), `${s.lang} ${s.form}`.padEnd(12) + `${s.lang} other key`, `connected: ${r.out}`]);
				}
			} finally {
				await stop(node.child);
			}
			return out;
		}),
	);
	for (const l of lines.flat()) report(...l);
	const n = lines.flat().length;
	console.log(failed === 0 ? `App key: all ${n} checks passed (${n - langs.length} combinations, ${langs.length} with another key)` : `App key: ${failed} errors`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
