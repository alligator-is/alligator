/**
 * The browser library in real browsers (PLANUNG WS.8): nodes in this process (runNode), a test
 * page over `http://127.0.0.1` and over `https://node.test` (test certificate `leaf3`), browsers
 * headless with a fresh profile. The page runs all cases itself and posts its results back;
 * no DevTools protocol and no package needed.
 *
 *   node interop/browser.ts [--browser chrome|edge|firefox]…     (default: all installed)
 *
 * Cases: profile classic and pq (ticket and token text, call, $describe, duplex with 200 items
 * over the credits, cancellation: the node sees the abort), Origin refused, `/ws` to a name
 * other than loopback skipped from `https://` (and dialed from `http://`), relay over `/tls/ws`
 * (https) or `/ws` (http) to a node that is reachable only through it, stored identity in
 * IndexedDB. Chromium gets `--ignore-certificate-errors` and maps node.test to 127.0.0.1;
 * Firefox runs the `http://` page only (no switch for an own test CA without its profile tools).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBrowser } from "../js/src/bin/build-browser.ts";
import { toHex } from "../js/src/bytes.ts";
import { createIdentity, parsePeerIdText, type Profile } from "../js/src/identity.ts";
import { KIND } from "../js/src/manifest.ts";
import { parseMultiaddr } from "../js/src/multiaddr.ts";
import { heldDir, saveHeld } from "../js/src/node.ts";
import { createRoot, issueToken, rootIdText, tokenText } from "../js/src/roots.ts";
import type { ServiceMethod } from "../js/src/rpc.ts";
import { runNode, type RunningNode } from "../js/src/run.ts";
import { ticketText } from "../js/src/ticket.ts";
import type { TokenBundle } from "../js/src/token.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const testdata = join(root, "js", "src", "testdata");
const seed = (b: number) => new Uint8Array(32).fill(b);
const roots = { classic: createRoot(seed(7), "classic"), pq: createRoot(seed(8), "pq") };
const EXP = new Date(Date.now() + 86_400_000);
const RUN_MS = 90_000;

const BROWSERS: Record<string, { paths: string[]; kind: "chromium" | "firefox" }> = {
	chrome: { kind: "chromium", paths: ["C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"] },
	edge: { kind: "chromium", paths: ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/microsoft-edge"] },
	firefox: { kind: "firefox", paths: ["C:/Program Files/Mozilla Firefox/firefox.exe", "/usr/bin/firefox", "/Applications/Firefox.app/Contents/MacOS/firefox"] },
};

// ---------------------------------------------------------------------------
// Nodes

const canceled = new Map<string, number>();
const methods = (name: string): ServiceMethod[] => [
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{
		name: "wait",
		id: 9,
		handler: (_c, signal) =>
			new Promise((_, reject) =>
				signal.addEventListener("abort", () => {
					canceled.set(name, (canceled.get(name) ?? 0) + 1);
					reject(new Error("aborted"));
				}),
			),
	},
	{
		name: "double",
		id: 10,
		kind: KIND.duplex,
		stream: async (_c, input, output) => {
			let n = 0;
			for await (const v of input) {
				await output((v as number) * 2);
				n++;
			}
			return n;
		},
	},
	{ name: "canceled", id: 11, handler: () => canceled.get(name) ?? 0 },
];

const dirs: string[] = [];
const nodes: RunningNode[] = [];

async function node(name: string, profile: Profile, own: number, json: Record<string, unknown>, held: TokenBundle[] = []): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-browser-"));
	dirs.push(dir);
	writeFileSync(join(dir, "node.seed"), toHex(seed(own)) + "\n");
	for (const b of held) saveHeld(heldDir(join(dir, "node.json")), b);
	const cfg = { v: 1, seed: "node.seed", appKey: "test", profile, mdns: false, local: false, roots: [rootIdText(roots[profile].rootId)], limits: { datalogTimeMs: 1000 }, ...json };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	const n = await runNode(join(dir, "node.json"), { methods: methods(name) });
	nodes.push(n);
	return n;
}

const wsPorts = (n: RunningNode) => n.webSockets.map((u) => ({ tls: u.startsWith("wss:"), port: Number(/:(\d+)\//.exec(u)![1]) }));
const tcpPort = (n: RunningNode) => Number(n.addresses[0]!.split(":")[1]);

async function token(profile: Profile, holder: Uint8Array, rights: string[]): Promise<TokenBundle> {
	return (await issueToken(roots[profile], { holder, rights, expires: EXP })) as TokenBundle;
}

// ---------------------------------------------------------------------------
// Page

const PAGE = `<!doctype html><meta charset="utf-8"><title>alligator browser test</title>
<script type="importmap">IMPORTMAP</script>
<script type="module" src="/test.js"></script>
<pre id="out">running</pre>`;

/** Runs in the page: every case, then POST /result. */
const TEST_JS = `
import * as A from "/lib/alligator/browser.js";
const cfg = await (await fetch("/config")).json();
const results = [];
const issue = async (id, profile) => (await (await fetch("/issue", { method: "POST", body: JSON.stringify({ peer: A.identityPeerId(id, profile), profile }) })).json()).tokens;
async function run(name, f) {
	const t0 = performance.now();
	try {
		const detail = await f();
		results.push({ name, ok: true, detail: detail ?? "", ms: Math.round(performance.now() - t0) });
	} catch (e) {
		results.push({ name, ok: false, detail: String(e && e.stack || e), ms: Math.round(performance.now() - t0) });
	}
}
const must = (c, m) => { if (!c) throw new Error(m); };
for (const p of ["classic", "pq"]) {
	await run(p, async () => {
		const id = A.throwawayIdentity();
		const c = await A.connectBrowser({ appKey: "test", ticket: cfg.tickets[p], tokens: await issue(id, p), identity: id });
		try {
			must((await A.invokeName(c, "echo", ["hi"])) === "hi", "echo");
			must(await A.describe(c), "$describe");
			const s = await A.openStreamName(c, "double", []);
			const got = [];
			const reader = (async () => { for (;;) { const r = await A.streamRecv(s); if (r.done) return; got.push(r.value); } })();
			for (let i = 0; i < 200; i++) await A.streamSend(s, i);
			A.streamCloseSend(s);
			await reader;
			must((await A.streamResult(s)) === 200 && got.length === 200 && got[199] === 398, "duplex " + got.length);
			const before = await A.invokeName(c, "canceled", []);
			const ac = new AbortController();
			const w = A.invokeName(c, "wait", [], ac.signal);
			setTimeout(() => ac.abort(), 100);
			const e = await w.then(() => null, (e) => e);
			must(e && e.name === "AbortError", "abort: " + e);
			let after = before;
			for (let i = 0; i < 50 && after === before; i++) { await new Promise((r) => setTimeout(r, 20)); after = await A.invokeName(c, "canceled", []); }
			must(after === before + 1, "the node saw the cancellation");
			return "echo, $describe, 200 items, cancel";
		} finally {
			A.closeRpc(c);
		}
	});
}
await run("origin refused", async () => {
	const id = A.throwawayIdentity();
	const e = await A.connectBrowser({ appKey: "test", ticket: cfg.tickets.strict, tokens: await issue(id, "classic"), identity: id }).then((c) => (A.closeRpc(c), null), (e) => e);
	must(e, "connected although the origin is not allowed");
	return String(e.message);
});
await run(cfg.secure ? "/ws skipped from https" : "/ws dialed from http", async () => {
	const id = A.throwawayIdentity();
	const r = await A.connectBrowser({ appKey: "test", ticket: cfg.tickets.wsOnly, tokens: await issue(id, "classic"), identity: id }).then((c) => (A.closeRpc(c), "connected"), (e) => e.message);
	must(cfg.secure ? /no address a browser can dial/.test(r) : r === "connected", r);
	return r;
});
if (cfg.secure)
	await run("/ws and /tls/ws from https: /tls/ws", async () => {
		const id = A.throwawayIdentity();
		const c = await A.connectBrowser({ appKey: "test", ticket: cfg.tickets.wsAndTls, tokens: await issue(id, "classic"), identity: id });
		must((await A.invokeName(c, "echo", ["tls"])) === "tls", "echo");
		A.closeRpc(c);
	});
await run("relay over " + (cfg.secure ? "/tls/ws" : "/ws"), async () => {
	const id = A.throwawayIdentity();
	const tokens = await issue(id, "classic");
	let c;
	for (let i = 0; i < 100 && !c; i++) c = await A.connectBrowser({ appKey: "test", ticket: cfg.tickets.relay, tokens, identity: id }).catch(() => new Promise((r) => setTimeout(() => r(undefined), 50)));
	must(c, "over the relay");
	must((await A.invokeName(c, "echo", ["relayed"])) === "relayed", "echo");
	A.closeRpc(c);
});
await run("stored identity", async () => {
	await A.forgetIdentity("t");
	const a = await A.storedIdentity("t");
	const b = await A.storedIdentity("t");
	must(A.identityPeerId(a) === A.identityPeerId(b), "same after reading again");
	await A.forgetIdentity("t");
	const c = await A.storedIdentity("t");
	must(A.identityPeerId(c) !== A.identityPeerId(a), "new after forgetting");
	await A.forgetIdentity("t");
});
document.getElementById("out").textContent = JSON.stringify(results, null, 1);
await fetch("/result", { method: "POST", body: JSON.stringify({ ua: navigator.userAgent, results }) });
`;

type Result = { ua: string; results: Array<{ name: string; ok: boolean; detail: string; ms: number }> };

function body(req: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		let s = "";
		req.setEncoding("utf8");
		req.on("data", (c: string) => (s += c));
		req.on("end", () => resolve(s));
	});
}

const TYPES: Record<string, string> = { ".js": "text/javascript", ".json": "application/json", ".html": "text/html" };

function site(lib: string, importmap: string, config: () => unknown, onResult: (r: Result) => void) {
	return async (req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", "http://x");
		const send = (code: number, type: string, text: string | Buffer) => {
			res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
			res.end(text);
		};
		if (url.pathname === "/") return send(200, "text/html", PAGE.replace("IMPORTMAP", importmap));
		if (url.pathname === "/test.js") return send(200, "text/javascript", TEST_JS);
		if (url.pathname === "/config") return send(200, "application/json", JSON.stringify(config()));
		if (url.pathname === "/issue" && req.method === "POST") {
			const { peer, profile } = JSON.parse(await body(req)) as { peer: string; profile: Profile };
			const t = await token(profile, parsePeerIdText(peer), ["echo", "wait", "double", "canceled", "node.relay.connect"]);
			return send(200, "application/json", JSON.stringify({ tokens: [tokenText(t)] }));
		}
		if (url.pathname === "/result" && req.method === "POST") {
			onResult(JSON.parse(await body(req)) as Result);
			return send(204, "text/plain", "");
		}
		if (url.pathname.startsWith("/lib/")) {
			const f = normalize(join(lib, url.pathname.slice(5)));
			if (f.startsWith(lib) && existsSync(f)) return send(200, TYPES[extname(f)] ?? "application/octet-stream", readFileSync(f));
		}
		send(404, "text/plain", "not found");
	};
}

function listen(s: Server): Promise<number> {
	return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

// ---------------------------------------------------------------------------
// Main

const wanted = process.argv.flatMap((a, i) => (process.argv[i - 1] === "--browser" ? [a] : []));
const browsers = Object.entries(BROWSERS)
	.filter(([n]) => wanted.length === 0 || wanted.includes(n))
	.map(([n, b]) => ({ name: n, kind: b.kind, path: b.paths.find((p) => existsSync(p)) }))
	.filter((b): b is { name: string; kind: "chromium" | "firefox"; path: string } => !!b.path);
if (browsers.length === 0) {
	console.log("no browser found");
	process.exit(2);
}

const lib = mkdtempSync(join(tmpdir(), "alligator-browser-lib-"));
dirs.push(lib);
buildBrowser(lib);
const importmap = JSON.stringify({ imports: Object.fromEntries(Object.entries((JSON.parse(readFileSync(join(lib, "importmap.json"), "utf8")) as { imports: Record<string, string> }).imports).map(([k, v]) => [k, v.replace(/^\.\//, "/lib/")])) });

let waiting: ((r: Result) => void) | undefined;
let config: () => unknown = () => ({});
const handler = site(lib, importmap, () => config(), (r) => waiting?.(r));
const http = createHttpServer(handler);
const https = createHttpsServer({ cert: readFileSync(join(testdata, "ws-leaf3.pem")), key: readFileSync(join(testdata, "ws-leaf3-key.pem")) }, handler);
const httpPort = await listen(http);
const httpsPort = await listen(https);
const origins = [`http://127.0.0.1:${httpPort}`, `https://node.test:${httpsPort}`];
const tlsFiles = (dir: string) => {
	writeFileSync(join(dir, "cert.pem"), readFileSync(join(testdata, "ws-leaf3.pem")));
	writeFileSync(join(dir, "key.pem"), readFileSync(join(testdata, "ws-leaf3-key.pem")));
	return { cert: "cert.pem", key: "key.pem" };
};
const listenAll = ["/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0/ws", "/ip4/127.0.0.1/tcp/0/tls/ws"];
const tlsDir = mkdtempSync(join(tmpdir(), "alligator-browser-tls-"));
dirs.push(tlsDir);
const tls = tlsFiles(tlsDir);
const abs = { cert: join(tlsDir, tls.cert), key: join(tlsDir, tls.key) };

const nClassic = await node("classic", "classic", 2, { listen: listenAll, ws: { origins, tls: abs } });
const nPq = await node("pq", "pq", 3, { listen: listenAll, ws: { origins, tls: abs } });
const nStrict = await node("strict", "classic", 4, { listen: listenAll, ws: { origins: ["http://other.example"], tls: abs } });
const relay = await node("relay", "classic", 5, { listen: listenAll, ws: { origins, tls: abs }, relay: { serve: true } });
const relayTcp = `/ip4/127.0.0.1/tcp/${tcpPort(relay)}/alg-relay/${relay.peer}`;
const behind = await node("behind", "classic", 31, { listen: ["/ip4/127.0.0.1/tcp/0"], relay: { use: [relayTcp] } }, [await token("classic", createIdentity(seed(31), "classic").peerId, ["node.relay.reserve", "node.relay.accept"])]);

/** The tickets of one page: http with 127.0.0.1 and /ws, https with node.test and /tls/ws. */
function tickets(secure: boolean) {
	const ws = (n: RunningNode, tls: boolean) => wsPorts(n).find((w) => w.tls === tls)!.port;
	const host = secure ? "/dns/node.test" : "/ip4/127.0.0.1";
	const addr = (n: RunningNode) => (secure ? `${host}/tcp/${ws(n, true)}/tls/ws` : `${host}/tcp/${ws(n, false)}/ws`);
	const t = (n: RunningNode, addrs: string[]) => ticketText({ peerId: n.peerId, addrs: addrs.map(parseMultiaddr) });
	return {
		classic: t(nClassic, [`/ip4/127.0.0.1/tcp/${tcpPort(nClassic)}`, addr(nClassic)]),
		pq: t(nPq, [addr(nPq)]),
		strict: t(nStrict, [addr(nStrict)]),
		wsOnly: t(nClassic, [`/dns/node.test/tcp/${ws(nClassic, false)}/ws`]),
		wsAndTls: t(nClassic, [`/dns/node.test/tcp/${ws(nClassic, false)}/ws`, `/dns/node.test/tcp/${ws(nClassic, true)}/tls/ws`]),
		relay: t(behind, [`${addr(relay)}/alg-relay/${relay.peer}`]),
	};
}

function launch(b: { kind: "chromium" | "firefox"; path: string }, url: string, profile: string): ChildProcess {
	if (b.kind === "chromium") {
		const args = ["--headless=new", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--ignore-certificate-errors", "--host-resolver-rules=MAP node.test 127.0.0.1", url];
		return spawn(b.path, args, { stdio: "ignore" });
	}
	writeFileSync(join(profile, "user.js"), ['user_pref("network.dns.localDomains", "node.test");', 'user_pref("browser.shell.checkDefaultBrowser", false);', 'user_pref("datareporting.policy.dataSubmissionEnabled", false);', 'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);'].join("\n"));
	return spawn(b.path, ["-headless", "-no-remote", "-profile", profile, url], { stdio: "ignore" });
}

/** Ends the browser: its tree, and on Windows every process with our profile folder (Edge restarts itself outside the tree). */
function stop(p: ChildProcess, profile: string): void {
	if (process.platform !== "win32") {
		if (p.exitCode === null) p.kill("SIGKILL");
		return;
	}
	if (p.pid !== undefined && p.exitCode === null) spawnSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" });
	const name = basename(profile).replace(/[^A-Za-z0-9-]/g, "");
	const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${name}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
	spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore" });
}

function remove(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	} catch {
		console.log(`  (could not remove ${dir})`);
	}
}

let failed = 0;
for (const b of browsers) {
	for (const secure of b.kind === "chromium" ? [false, true] : [false]) {
		config = () => ({ secure, tickets: tickets(secure) });
		const url = secure ? `https://node.test:${httpsPort}/` : `http://127.0.0.1:${httpPort}/`;
		const profile = mkdtempSync(join(tmpdir(), "alligator-browser-profile-"));
		const got = new Promise<Result | undefined>((resolve) => {
			waiting = resolve;
			setTimeout(() => resolve(undefined), RUN_MS);
		});
		const p = launch(b, url, profile);
		const r = await got;
		stop(p, profile);
		await new Promise((res) => setTimeout(res, 1500)); // file locks of the profile go with a delay
		remove(profile);
		const label = `${b.name} ${secure ? "https" : "http"}`;
		if (!r) {
			failed++;
			console.log(`✖ ${label}: no result within ${RUN_MS / 1000} s`);
			continue;
		}
		console.log(`${label}: ${r.ua}`);
		for (const x of r.results) {
			if (!x.ok) failed++;
			console.log(`  ${x.ok ? "✔" : "✖"} ${x.name} (${x.ms} ms)${x.detail ? ": " + x.detail.split("\n")[0] : ""}`);
		}
	}
}

for (const n of nodes) await n.close();
http.close();
https.close();
for (const d of dirs) remove(d);
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
