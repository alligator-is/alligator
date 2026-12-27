/**
 * Load balancing across languages (PLANUNG 65, step 4e.4; SPEC 12.5): a caller in each
 * language (TS, Go, Rust) distributes calls of `lb.work` over providers in all three languages.
 *
 * - Providers: one test peer per language with `--work <lang> --load` (answers its language,
 *   offers `node.load.get` and `node.load.watch`), a busy one (`--work-fail 429`) and an
 *   unreachable one (a port nobody listens on).
 * - Every caller (`--balance host:port=peer,… --calls 9`, round robin, exactly these providers)
 *   must get 9 answers from ts, go and rust, avoid the busy one after its 429 and pause the
 *   unreachable one after 3 failed dials. The 9 calls do not wait for these dials (PLANUNG SA5), so
 *   the caller goes on until then (`--until-paused <peer>`). The line must be the same in all languages.
 * - Zones (step 4e.6): providers in all three languages hold a token with `group("zone:…")`
 *   (`--held`, its ref goes into HELLO_R): ts and go `zone:ch` from the trusted root, rust
 *   `zone:us`, a fourth (go) `zone:ch` from a root the caller does not trust. Every caller
 *   (`--group zone:ch --root <hex>`) must get its answers only from ts and go.
 * - Scope per root (PLANUNG BR9): the caller also trusts the foreign root, but with a scope
 *   (`--scoped-root <hex>=zone:us`): its zone:ch does not count, answers only from ts and go;
 *   with the scope `zone:ch` the fourth provider answers too.
 * - A check of the rights that takes too long (PLANUNG HL.1, SPEC 8.5): a caller in each language
 *   calls a node in each language with the token `slow` of `vectors/authorizer.json`, whose check
 *   would run for seconds: every node answers `429` `busy` in time, never `403`.
 *
 *   node interop/balance.ts               (builds the peers first)
 *   node interop/balance.ts --no-build    (from interop/run.ts, which built them)
 *
 * Everything listens only on 127.0.0.1.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fromHex } from "../js/src/bytes.ts";
import { createIdentity, peerIdText } from "../js/src/identity.ts";
import { createRoot, issueToken } from "../js/src/roots.ts";
import { toHex } from "../js/src/bytes.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];
const PEERS: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [root + "js/src/bin/peer.ts"]],
	go: [root + `go/bin/peer${exe}`, []],
	rust: [root + `target/debug/peer${exe}`, []],
};
const COMMON = ["--profile", "classic", "--level", "0", "--tokens", "0"];
const seedOf = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const peerOf = (n: number) => peerIdText(createIdentity(fromHex(seedOf(n)), "classic").peerId);

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/peer${exe}`, "./cmd/peer"], "go"],
		["cargo", ["build", "--quiet", "--bins"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

type Provider = { child: ChildProcess; addr: string; peer: string };

async function startProvider(lang: Lang, seed: number, extra: string[]): Promise<Provider> {
	const [cmd, base] = PEERS[lang];
	const child = spawn(cmd, [...base, "--listen", "127.0.0.1:0", "--seed", seedOf(seed), ...COMMON, ...extra], { stdio: ["ignore", "pipe", "inherit"] });
	const line = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", () => reject(new Error(`${lang} provider exited`)));
	});
	const [, addr, peer] = line.split(" ");
	return { child, addr: addr!, peer: peer! };
}

/** A port on 127.0.0.1 that nobody listens on (bound once, then closed). */
async function deadPort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const port = (s.address() as AddressInfo).port;
	await new Promise<void>((r) => s.close(() => r()));
	return port;
}

const runCaller = (lang: Lang, list: string, extra: string[] = []) => runPeer(lang, ["--balance", list, "--calls", "9", ...extra]);

function runPeer(lang: Lang, args: string[]): Promise<{ code: number | null; out: string }> {
	const [cmd, base] = PEERS[lang];
	const child = spawn(cmd, [...base, "--seed", seedOf(1), ...COMMON, ...args]);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const timer = setTimeout(() => child.kill(), 60_000);
	return new Promise((resolve) => {
		// not "exit": it may come before the last line of the output is read
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, out: out.trim() });
		});
	});
}

function stop(child: ChildProcess): Promise<void> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) return resolve();
		child.once("exit", () => resolve());
		child.kill();
	});
}

if (!process.argv.includes("--no-build")) build();

const providers: Provider[] = [];
let failed = 0;
try {
	const seeds: Record<Lang, number> = { ts: 0x21, go: 0x22, rust: 0x23 };
	for (const lang of langs) providers.push(await startProvider(lang, seeds[lang], ["--work", lang, "--load"]));
	const busy = await startProvider("go", 0x24, ["--work", "busy", "--work-fail", "429"]);
	providers.push(busy);
	const down = { addr: `127.0.0.1:${await deadPort()}`, peer: peerOf(0x25) };
	const list = [...providers, down].map((p) => `${p.addr}=${p.peer}`).join(",");
	const states = [
		...providers.slice(0, 3).map((p) => `${p.peer}:ok`),
		`${busy.peer}:avoid`,
		`${down.peer}:paused`,
	].sort();
	const want = `balance ok=9 answered=go,rust,ts states=${states.join(",")}`;
	console.log("Load balancing (4e.4): caller, result");
	for (const lang of langs) {
		const r = await runCaller(lang, list, ["--until-paused", down.peer]);
		const ok = r.code === 0 && r.out === want;
		if (!ok) failed++;
		console.log(`${lang.padEnd(6)}${ok ? "ok" : `ERROR ✗  ${r.out}`}`);
	}
	console.log(failed === 0 ? `Load balancing: all ${langs.length} callers passed (providers ts, go, rust; busy avoided, unreachable paused)` : `Load balancing: ${failed} errors`);

	// Zones (4e.6): only groups proven with a token of the caller's root count
	const trusted = createRoot(fromHex(seedOf(7)), "classic");
	const foreign = createRoot(fromHex(seedOf(8)), "classic");
	const EXP = new Date(Date.now() + 86_400_000);
	const zoneToken = async (root: typeof trusted, seed: number, zone: string) => toHex((await issueToken(root, { holder: createIdentity(fromHex(seedOf(seed)), "classic").peerId, groups: [zone], expires: EXP })).token);
	const zoned: Array<[Lang, number, typeof trusted, string]> = [
		["ts", 0x31, trusted, "zone:ch"],
		["go", 0x32, trusted, "zone:ch"],
		["rust", 0x33, trusted, "zone:us"],
		["go", 0x34, foreign, "zone:ch"],
	];
	const zp: Provider[] = [];
	for (const [lang, seed, root, zone] of zoned) {
		const p = await startProvider(lang, seed, ["--work", `${lang}-${seed.toString(16)}`, "--held", await zoneToken(root, seed, zone)]);
		providers.push(p);
		zp.push(p);
	}
	const zlist = zp.map((p) => `${p.addr}=${p.peer}`).join(",");
	const zwant = `balance ok=9 answered=go-32,ts-31 states=${zp.map((p) => `${p.peer}:ok`).sort().join(",")}`;
	let zfailed = 0;
	console.log("\nZones (4e.6): caller, result");
	for (const lang of langs) {
		const r = await runCaller(lang, zlist, ["--group", "zone:ch", "--root", toHex(trusted.rootId)]);
		const ok = r.code === 0 && r.out === zwant;
		if (!ok) zfailed++;
		console.log(`${lang.padEnd(6)}${ok ? "ok" : `ERROR ✗  ${r.out}`}`);
	}
	console.log(zfailed === 0 ? `Zones: all ${langs.length} callers passed (zone:ch from ts and go, not zone:us, not from a foreign root)` : `Zones: ${zfailed} errors`);
	failed += zfailed;

	// Scope per root (BR9): a foreign root counts only for the groups in its scope
	let sfailed = 0;
	const swide = `balance ok=9 answered=go-32,go-34,ts-31 states=${zp.map((p) => `${p.peer}:ok`).sort().join(",")}`;
	console.log("\nScope per root (BR9): caller, scope of the foreign root, result");
	for (const lang of langs) {
		for (const [scope, want] of [["zone:us", zwant], ["zone:ch", swide]] as const) {
			const r = await runCaller(lang, zlist, ["--group", "zone:ch", "--root", toHex(trusted.rootId), "--scoped-root", `${toHex(foreign.rootId)}=${scope}`]);
			const ok = r.code === 0 && r.out === want;
			if (!ok) sfailed++;
			console.log(`${lang.padEnd(6)}${scope.padEnd(9)}${ok ? "ok" : `ERROR ✗  ${r.out}`}`);
		}
	}
	console.log(sfailed === 0 ? `Scope per root: all ${langs.length} callers passed (foreign zone:ch only with zone:ch in its scope)` : `Scope per root: ${sfailed} errors`);
	failed += sfailed;

	// A check that takes too long (HL.1): 429 busy, never 403
	let bfailed = 0;
	const vectors = JSON.parse(readFileSync(new URL("../spec/vectors/authorizer.json", import.meta.url), "utf8")) as { tokens: Record<string, { token: string }> };
	console.log("\nCheck that takes too long (HL.1): node, caller, result");
	for (const lang of langs) {
		const p = await startProvider(lang, 0x05, ["--root", toHex(trusted.rootId), "--admission-ms", "300"]);
		providers.push(p);
		for (const caller of langs) {
			const from = performance.now();
			const r = await runPeer(caller, ["--connect", p.addr, "--remote", p.peer, "--token", vectors.tokens["slow"]!.token]);
			const ok = r.code !== 0 && /429\b.*busy/s.test(r.out) && !r.out.includes("403") && performance.now() - from < 10_000;
			if (!ok) bfailed++;
			console.log(`${lang.padEnd(6)}${caller.padEnd(6)}${ok ? "ok" : `ERROR ✗  ${r.out}`}`);
		}
		await stop(p.child);
	}
	console.log(bfailed === 0 ? `Check that takes too long: all ${langs.length * langs.length} pairs passed (429 busy, not 403)` : `Check that takes too long: ${bfailed} errors`);
	failed += bfailed;
} finally {
	await Promise.all(providers.map((p) => stop(p.child)));
}
process.exit(failed === 0 ? 0 : 1);
