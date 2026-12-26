/**
 * What interop/load.ts and interop/load-nodes.ts share: the programs `loadtest` of the three
 * languages, folders of nodes with keys and tokens, and what a process holds in memory.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { toHex } from "../js/src/bytes.ts";
import { createIdentity, peerIdText, type Profile } from "../js/src/identity.ts";
import { heldDir, saveHeld } from "../js/src/node.ts";
import { createRoot, issueToken, rootIdText } from "../js/src/roots.ts";

export type Lang = "ts" | "go" | "rust";
export type Json = Record<string, unknown>;
export const langs: Lang[] = ["ts", "go", "rust"];
export const APP_KEY = "load";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
/** A program and the arguments it always gets. */
export type Driver = [cmd: string, args: string[]];
/** `--quick`: does the program still work? Then Rust as interop/run.ts builds it, that is faster. */
const quick = process.argv.includes("--quick");
/** In a container ALLIGATOR_LOADTEST names the folder with `loadtest-go` and `loadtest-rust`, ALLIGATOR_PRELOAD the allocator for Rust. */
const built = process.env.ALLIGATOR_LOADTEST;
export const DRIVERS: Record<Lang, Driver> = {
	ts: [process.execPath, ["--no-warnings", root + "js/src/bin/loadtest.ts"]],
	go: [built ? join(built, "loadtest-go") : root + `go/bin/loadtest${exe}`, []],
	rust: built ? ["env", [`LD_PRELOAD=${process.env.ALLIGATOR_PRELOAD ?? ""}`, join(built, "loadtest-rust")]] : [root + `target/${quick ? "debug" : "release"}/loadtest${exe}`, []],
};

/** The value behind `--<name>` on the command line. */
export function option(name: string): string | undefined {
	const i = process.argv.indexOf(`--${name}`);
	return i < 0 ? undefined : process.argv[i + 1];
}
export const has = (name: string) => process.argv.includes(`--${name}`);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Builds the programs, Rust with optimization but for `--quick`, unless `--no-build` is given or they are there. */
export function build(): void {
	if (has("no-build") || built) return;
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/loadtest${exe}`, "./cmd/loadtest"], "go"],
		["cargo", ["build", "--quiet", ...(quick ? [] : ["--release"]), "-p", "alligator-is", "--bin", "loadtest"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

export const tmp = mkdtempSync(join(tmpdir(), "alg-load-"));
const children = new Set<ChildProcess>();

/** A running program: `next` is its next line of JSON, `send` writes a line to its stdin. */
export type Program = { child: ChildProcess; next: <T>() => Promise<T>; send: (line: string) => void };

/** Starts a program that prints lines of JSON and runs until its stdin ends. */
export function start([cmd, base]: Driver, args: string[]): Program {
	const child = spawn(cmd, [...base, ...args], { stdio: ["pipe", "pipe", "inherit"] });
	children.add(child);
	const lines: string[] = [];
	const waiting: Array<{ resolve: (line: string) => void; reject: (e: Error) => void }> = [];
	let ended: Error | undefined;
	createInterface({ input: child.stdout! }).on("line", (line) => (waiting.length > 0 ? waiting.shift()!.resolve(line) : lines.push(line)));
	child.once("close", (code) => {
		ended = new Error(`${args[0]} ended with ${code}`);
		for (const w of waiting.splice(0)) w.reject(ended);
	});
	const line = () =>
		new Promise<string>((resolve, reject) => {
			if (lines.length > 0) resolve(lines.shift()!);
			else if (ended) reject(ended);
			else waiting.push({ resolve, reject });
		});
	return { child, next: async <T>() => JSON.parse(await line()) as T, send: (l) => void child.stdin!.write(`${l}\n`) };
}

export function stop(child: ChildProcess): Promise<void> {
	return new Promise((resolve) => {
		children.delete(child);
		if (child.exitCode !== null || child.signalCode !== null) return resolve();
		const timer = setTimeout(() => child.kill(), 5000);
		child.once("exit", () => (clearTimeout(timer), resolve()));
		child.stdin!.end();
	});
}

/** Stops everything started here and removes the folders. */
export async function cleanUp(): Promise<void> {
	await Promise.all([...children].map(stop));
	rmSync(tmp, { recursive: true, force: true });
}

const random = () => crypto.getRandomValues(new Uint8Array(32));
const roots = { classic: createRoot(random(), "classic"), pq: createRoot(random(), "pq") };
let folders = 0;

/** All peers here have the same IP address, so the limits for one are higher. */
export const LIMITS = { handshakeRate: 10_000, connectionsPerIp: 65_536, connections: 4096, keyFetchesPerIp: 10_000, dialsPerIp: 1000, dhtRequestsPerIp: 10_000, dhtStoresPerIp: 10_000 };

/** The folder of a node with its own key and a token for the methods of the measurements and the relay. */
export async function createNode(profile: Profile, more: Json = {}, path = join(tmp, String(folders++), "node.json")): Promise<{ path: string; peer: string }> {
	const id = createIdentity(random(), profile);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(join(dirname(path), "node.seed"), `${toHex(id.seed)}\n`);
	const root = roots[profile];
	const prefixes = ["node.relay.", "node.load.", "node.dht."];
	saveHeld(heldDir(path), await issueToken(root, { holder: id.peerId, rights: ["echo", "data", "wait", "who"], prefixes, expires: new Date(Date.now() + 86_400_000) }));
	const c = { v: 1, seed: "node.seed", appKey: APP_KEY, profile, roots: [rootIdText(root.rootId)], mdns: false, local: false, nat: false, limits: LIMITS, ...more };
	writeFileSync(path, JSON.stringify(c));
	return { path, peer: peerIdText(id.peerId) };
}

/** `quic`: its address for QUIC, if the language has it. */
export type Served = { child: ChildProcess; peer: string; address: string; quic?: string };

export const hasQuic = (lang: string) => lang !== "ts";

/** Runs a node of this language that offers the methods of the measurements. */
export async function serve(lang: Lang, profile: Profile, more: Json = {}): Promise<Served> {
	const quic = hasQuic(lang) ? ["/ip4/127.0.0.1/udp/0/quic-v1"] : [];
	const { path } = await createNode(profile, { listen: ["/ip4/127.0.0.1/tcp/0", ...quic], ...more });
	const p = start(DRIVERS[lang], ["serve", path]);
	const first = await p.next<{ peer: string; addresses: string[]; quic?: string[] }>();
	return { child: p.child, peer: first.peer, address: first.addresses[0]!, quic: first.quic?.[0] };
}

const portOf = (address: string) => address.split(":")[1];
export const multiaddr = (s: Served) => `/ip4/127.0.0.1/tcp/${portOf(s.address)}`;
export const quicAddr = (s: Served) => `/ip4/127.0.0.1/udp/${portOf(s.quic!)}/quic-v1`;

/** What one measurement yields; see js/src/bin/loadtest.ts. */
export type Measured = { perSecond?: number; p50?: number; p99?: number; mbPerSecond?: number; ok?: number; busy?: number; other?: number };

/** Runs one measurement to its end. */
export async function measured(driver: Driver, args: string[]): Promise<Measured> {
	const p = start(driver, args);
	const m = await p.next<Measured>();
	await stop(p.child);
	return m;
}

/** What a process holds in memory, in bytes. */
export function memoryOf(pid: number): number {
	if (process.platform === "linux") return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024;
	if (process.platform !== "win32") return Number(spawnSync("ps", ["-o", "rss=", "-p", String(pid)]).stdout.toString()) * 1024;
	const line = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]).stdout.toString();
	return Number(line.trim().split('","').at(-1)!.replace(/\D/g, "")) * 1024;
}

/** The computer and the day, as one line for the results. */
export const computer = () => `${cpus()[0]!.model.trim()}, ${cpus().length} threads, ${Math.round(totalmem() / 2 ** 30)} GB, ${process.platform}, Node ${process.versions.node}, ${new Date().toISOString().slice(0, 10)}`;

export const whole = (n: number) => Math.round(n).toLocaleString("en-US").replaceAll(",", " ");

/** A port that is free for TCP and for UDP: Windows keeps different ranges of each for itself. */
export async function freePort(): Promise<number> {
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
