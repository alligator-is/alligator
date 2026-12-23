/**
 * The own DHT across languages (SPEC 2.3, PLANUNG 69 step 4d.3): real nodes from node.json in each
 * language (TS, Go, Rust), asked by a server of the DHT in each language (9 combinations).
 *
 * - `ping`, `store` (new, the same again, with a changed `seq`), `find_value` and `find_node` until
 *   the asked node has checked the asking one with its own `ping` and names it. Then each language
 *   reads from each node the entries that all three have stored there. The lines must be the
 *   same for all combinations.
 * - Per node with bare packets: the answer to each request has at most three times its size
 *   (measured); a repeated packet, one with another `appKey` and one that is too old get no answer.
 * - Per language: a node without `"dht"` has no UDP socket, with `"dht"` it has one (Windows:
 *   netstat, Linux: ss; elsewhere this part is left out).
 *
 *   node interop/dht.ts               (builds the drivers first)
 *   node interop/dht.ts --no-build    (from interop/run.ts, which built them)
 *
 * Everything listens only on 127.0.0.1.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createDhtEntry, dhtPacketKey, dhtTarget } from "../js/src/dht-entry.ts";
import { decodeDhtMessage, encodeDhtRequest, openDhtPacket, sealDhtPacket, type DhtQuery } from "../js/src/dht-message.ts";
import { createIdentity, peerIdText } from "../js/src/identity.ts";
import { netKey } from "../js/src/mdns.ts";
import { parseMultiaddr } from "../js/src/multiaddr.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];
const DRIVERS: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [root + "js/src/bin/dhttest.ts"]],
	go: [root + `go/bin/dhttest${exe}`, []],
	rust: [root + `target/debug/dhttest${exe}`, []],
};
const APP_KEY = "dht-interop";
const kNet = netKey(APP_KEY);
const identityOf = (n: number) => createIdentity(new Uint8Array(32).fill(n), "classic");
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/dhttest${exe}`, "./cmd/dhttest"], "go"],
		["cargo", ["build", "--quiet", "-p", "alligator-is", "--bin", "dhttest"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

type Node = { child: ChildProcess; peer: string; port: number };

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

/** Starts a node of this language from a fresh node.json with this `dht`. */
async function startNode(lang: Lang, dht: unknown): Promise<Node> {
	const dir = mkdtempSync(join(tmp, `${lang}-`));
	const path = join(dir, "node.json");
	writeFileSync(path, JSON.stringify({ v: 1, seed: "node.seed", appKey: APP_KEY, profile: "classic", listen: [`/ip4/127.0.0.1/tcp/${await freePort()}`], mdns: false, local: false, dht }));
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "serve", path], { stdio: ["pipe", "pipe", "inherit"] });
	children.push(child);
	const line = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", () => reject(new Error(`${lang} node exited`)));
	});
	const j = JSON.parse(line) as { peer: string; dhtPort: number };
	return { child, peer: j.peer, port: j.dhtPort };
}

function stop(child: ChildProcess): Promise<void> {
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

function ask(lang: Lang, n: number, to: Node, peers: string[] = []): Promise<string> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "ask", APP_KEY, String(n), `127.0.0.1:${to.port}`, to.peer, ...peers]);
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

/** Sends bare packets to a node; returns what is wrong, empty if nothing. */
async function bare(to: Node): Promise<{ errors: string[]; sizes: string }> {
	const socket = createSocket("udp4");
	const got: Uint8Array[] = [];
	socket.on("message", (b) => got.push(new Uint8Array(b)));
	await new Promise<void>((r) => socket.bind(0, "127.0.0.1", r));
	const send = (p: Uint8Array) => new Promise((r) => socket.send(p, to.port, "127.0.0.1", r));
	const packet = (query: DhtQuery, key = kNet, age = 0) => sealDhtPacket(dhtPacketKey(key), encodeDhtRequest({ txid: random(8), t: Math.floor(Date.now() / 1000) - age, query, sender: null }), random(12));
	const answers = async (n: number, ms: number) => {
		for (const end = Date.now() + ms; got.length < n && Date.now() < end; ) await sleep(10);
		return got.length;
	};
	const errors: string[] = [];
	const sizes: string[] = [];
	try {
		const now = Date.now();
		const entry = createDhtEntry(identityOf(0x70), kNet, [parseMultiaddr("/ip4/192.0.2.112/tcp/4100")], 3600, now, Math.floor(now / 86_400_000), random(12));
		const target = dhtTarget(entry.blindKey);
		let first: Uint8Array | undefined;
		for (const query of [{ kind: "ping" }, { kind: "find_node", target }, { kind: "store", entry }, { kind: "find_value", target }] as DhtQuery[]) {
			const p = packet(query);
			first ??= p;
			const n = got.length;
			await send(p);
			if ((await answers(n + 1, 3000)) !== n + 1) {
				errors.push(`${query.kind}: no answer`);
				continue;
			}
			const a = got[n]!;
			const m = decodeDhtMessage(openDhtPacket(dhtPacketKey(kNet), a));
			if (!("answer" in m) || m.answer.reply.kind !== query.kind) errors.push(`${query.kind}: wrong answer`);
			if (a.length > 3 * p.length) errors.push(`${query.kind}: ${a.length} bytes for ${p.length}`);
			sizes.push(`${query.kind} ${p.length}→${a.length}`);
		}
		const n = got.length;
		await send(first!);
		await send(packet({ kind: "ping" }, netKey("dht-other")));
		await send(packet({ kind: "ping" }, kNet, 90));
		if ((await answers(n + 1, 500)) !== n) errors.push("an answer to a repeated, foreign or old packet");
		await send(packet({ kind: "ping" }));
		if ((await answers(n + 1, 3000)) !== n + 1) errors.push("silent after bad packets");
	} finally {
		socket.close();
	}
	return { errors, sizes: sizes.join(", ") };
}

/** Number of UDP sockets of a process; undefined if this system has no way to tell. */
function udpSockets(pid: number): number | undefined {
	const lines = (cmd: string, args: string[]) => (spawnSync(cmd, args, { encoding: "utf8" }).stdout ?? "").split(/\r?\n/);
	if (process.platform === "win32") return ["UDP", "UDPv6"].flatMap((p) => lines("netstat", ["-ano", "-p", p])).filter((l) => l.trim().split(/\s+/).at(-1) === String(pid) && l.trim().startsWith("UDP")).length;
	if (process.platform === "linux") return lines("ss", ["-uanpH"]).filter((l) => l.includes(`pid=${pid},`)).length;
	return undefined;
}

if (!process.argv.includes("--no-build")) build();

const tmp = mkdtempSync(join(tmpdir(), "alg-dht-"));
const children: ChildProcess[] = [];
let failed = 0;
const report = (what: string, error: string) => {
	if (error) failed++;
	console.log(`${what}${error ? `ERROR ✗  ${error}` : "ok"}`);
};
try {
	const nodes = {} as Record<Lang, Node>;
	for (const lang of langs) nodes[lang] = await startNode(lang, { mode: "server" });

	console.log("Own DHT (4d.3): asking → asked, result");
	const own = "ping=ok store=ok,known,invalid value=same node=self";
	const askers = langs.map((_, i) => 0x21 + i);
	const peers = askers.map((n) => peerIdText(identityOf(n).peerId));
	const read = askers.map((n) => `/ip4/192.0.2.${n}/tcp/4100`).join();
	for (const [i, from] of langs.entries()) {
		for (const to of langs) {
			const r = await ask(from, askers[i]!, nodes[to]);
			report(`${`${from} → ${to}`.padEnd(16)}`, r === `${own} read= contacts=1` ? "" : r);
		}
	}
	for (const [i, from] of langs.entries()) {
		for (const to of langs) {
			const r = await ask(from, 0x31 + i, nodes[to], peers);
			report(`${`${from} → ${to}`.padEnd(16)}entries of all  `, r === `${own} read=${read} contacts=1` ? "" : r);
		}
	}

	console.log("\nBare packets: node, sizes, result");
	for (const lang of langs) {
		const { errors, sizes } = await bare(nodes[lang]);
		report(`${lang.padEnd(6)}${sizes}  `, errors.join("; "));
	}

	console.log('\nUDP sockets: node, without "dht", with "dht"');
	for (const lang of langs) {
		const off = await startNode(lang, false);
		const [without, on] = [udpSockets(off.child.pid!), udpSockets(nodes[lang].child.pid!)];
		if (without === undefined) console.log(`${lang.padEnd(6)}not measured on ${process.platform}`);
		else report(`${lang.padEnd(6)}${without} ${on}  `, off.port === 0 && without === 0 && on === 1 ? "" : `port ${off.port}`);
		await stop(off.child);
	}
	console.log(failed === 0 ? "Own DHT: all combinations passed" : `Own DHT: ${failed} errors`);
} catch (e) {
	failed++;
	console.log(`Own DHT: ERROR ✗  ${(e as Error).message}`);
} finally {
	await Promise.all(children.filter((c) => c.stdin).map(stop));
	rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
