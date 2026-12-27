/**
 * What interop/dht.ts and interop/dht-verify.ts share: nodes from node.json in each language, run by
 * the drivers `dhttest`, and the report. Everything listens only on 127.0.0.1.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createIdentity } from "../js/src/identity.ts";
import { netKey } from "../js/src/mdns.ts";

const tmp = mkdtempSync(join(tmpdir(), "alg-dht-"));
/** All programs started here. */
const children: ChildProcess[] = [];

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
export type Lang = "ts" | "go" | "rust";
export const langs: Lang[] = ["ts", "go", "rust"];
const DRIVERS: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [root + "js/src/bin/dhttest.ts"]],
	go: [root + `go/bin/dhttest${exe}`, []],
	rust: [root + `target/debug/dhttest${exe}`, []],
};
export const APP_KEY = "dht-interop";
export const kNet = netKey(APP_KEY);
export const identityOf = (n: number) => createIdentity(new Uint8Array(32).fill(n), "classic");
export const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/dhttest${exe}`, "./cmd/dhttest"], "go"],
		["cargo", ["build", "--quiet", "-p", "alligator-is", "--bin", "dhttest"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

export type Node = { child: ChildProcess; peer: string; port: number; path: string; address: string; send: (line: string) => Promise<string> };

/** A port that is free for TCP and for UDP: Windows keeps different ranges of each for itself. */
async function freePort(): Promise<number> {
	for (;;) {
		const u = createSocket("udp4");
		await new Promise<void>((r) => u.bind(0, "127.0.0.1", r));
		const { port } = u.address();
		const s = createServer();
		const ok = await new Promise<boolean>((r) => s.once("error", () => r(false)).listen(port, "127.0.0.1", () => r(true)));
		await Promise.all([new Promise<void>((r) => u.close(r)), new Promise<void>((r) => s.close(() => r()))]);
		if (ok) return port;
	}
}

/**
 * Starts a node of this language from a fresh node.json with this `dht`; it publishes its loopback
 * address. `prepare` may put more next to node.json before. With `quic` it also listens for QUIC, on the
 * UDP port that the DHT then shares (SPEC 3.2).
 */
export async function startNode(lang: Lang, dht: unknown, more: object = {}, prepare?: (path: string) => void, quic = false): Promise<Node> {
	const dir = mkdtempSync(join(tmp, `${lang}-`));
	const path = join(dir, "node.json");
	prepare?.(path);
	const port = await freePort();
	const at = [`/ip4/127.0.0.1/tcp/${port}`, ...(quic ? [`/ip4/127.0.0.1/udp/${port}/quic-v1`] : [])];
	writeFileSync(path, JSON.stringify({ v: 1, seed: "node.seed", appKey: APP_KEY, profile: "classic", listen: at, announce: at, mdns: false, local: false, dht, ...more }));
	return serve(lang, path, at.join("+"));
}

/** Runs the node of a node.json; `send` gives it a command and returns its answer. */
export async function serve(lang: Lang, path: string, address: string): Promise<Node> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "serve", path], { stdio: ["pipe", "pipe", "pipe"] });
	children.push(child);
	let errors = "";
	child.stderr!.on("data", (d) => (errors += d));
	const waiting: Array<{ resolve: (line: string) => void; reject: (e: Error) => void }> = [];
	const next = () => new Promise<string>((resolve, reject) => waiting.push({ resolve, reject }));
	createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.resolve(line));
	child.once("close", () => waiting.splice(0).forEach((w) => w.reject(new Error(`${lang} node ended: ${errors.trim()}`))));
	const j = JSON.parse(await next()) as { peer: string; dhtPort: number };
	const send = (line: string) => {
		const answer = next();
		child.stdin!.write(line + "\n");
		return answer;
	};
	return { child, peer: j.peer, port: j.dhtPort, path, address, send };
}

/** Runs the driver of a language to its end; returns what it prints. */
export function run(lang: Lang, args: string[]): Promise<string> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, ...args]);
	children.push(child);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const timer = setTimeout(() => child.kill(), 30_000);
	return new Promise((resolve) => {
		child.on("close", () => {
			clearTimeout(timer);
			resolve(out.trim());
		});
	});
}

export function stop(child: ChildProcess): Promise<void> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) return resolve();
		const timer = setTimeout(() => child.kill(), 5000);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
		child.stdin!.end();
	});
}

export async function until(what: string, ok: () => Promise<boolean>, ms = 20_000): Promise<void> {
	for (const end = Date.now() + ms; !(await ok()); await sleep(100)) if (Date.now() > end) throw new Error(`not in time: ${what}`);
}

/** Every node asks for every other one; the pairs that do not get what they should. */
export async function everyone(all: Member[], command: "lookup" | "call"): Promise<string> {
	const ask = async (from: Member): Promise<string[]> => {
		const wrong: string[] = [];
		for (const to of all) {
			if (to === from) continue;
			const got = await from.node.send(`${command} ${to.node.peer}`);
			if (got !== (command === "lookup" ? to.node.address : `[${to.node.port},true]`)) wrong.push(`${from.name} → ${to.name}: ${got}`);
		}
		return wrong;
	};
	return (await Promise.all(all.map(ask))).flat().join("; ");
}

export type Member = { name: string; lang: Lang; node: Node };

let errors = 0;

/** Number of errors reported so far. */
export const failures = () => errors;

/** One line of the result; `error` empty: ok. */
export function report(what: string, error: string): void {
	if (error) errors++;
	console.log(`${what}${error ? `ERROR ✗  ${error}` : "ok"}`);
}

/** Stops all programs and removes their folders. */
export async function cleanUp(): Promise<void> {
	await Promise.all(children.filter((c) => c.stdin).map(stop));
	rmSync(tmp, { recursive: true, force: true });
}
