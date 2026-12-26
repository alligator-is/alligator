/**
 * Nodes over QUIC across languages (PLANUNG QU4.5, SPEC 3.2 and 12.1): nodes from node.json in Go, Rust
 * and TypeScript (the drivers `nattest`), everything on 127.0.0.1. TypeScript has no QUIC and must get
 * along without noticing the addresses for it.
 *
 * - Both ways, the address for TCP first: Go and Rust come over QUIC, TypeScript over TCP.
 * - UDP blocked (a UDP port that never answers) and TCP on the same IP address: everybody comes over TCP,
 *   Go and Rust 250 ms later.
 * - QUIC alone: Go and Rust get through, TypeScript says at once that it cannot dial this.
 * - `"connect": {"quic": false}`: Go and Rust come over TCP.
 * - Relay with an address for TCP and one for QUIC, UDP free and blocked: the target reserves over both,
 *   the caller dials both. Relays are in Go and Rust, targets and callers in every language.
 *
 *   node interop/quic-nodes.ts               (builds the drivers first)
 *   node interop/quic-nodes.ts --no-build    (from interop/run.ts, which built them)
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// quic-go tells on stderr that Linux gives a socket less memory than it wants; that is no result.
process.env.QUIC_GO_DISABLE_RECEIVE_BUFFER_WARNING = "true";
const exe = process.platform === "win32" ? ".exe" : "";
type Lang = "go" | "rust" | "ts";
const LANGS: Lang[] = ["go", "rust", "ts"];
const WITH_QUIC: Lang[] = ["go", "rust"];
const DRIVERS: Record<Lang, [string, string[]]> = {
	go: [join(root, `go/bin/nattest${exe}`), []],
	rust: [join(root, `target/debug/nattest${exe}`), []],
	ts: [process.execPath, [join(root, "js/src/bin/nattest.ts")]],
};
const BOTH = ["/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/udp/0/quic-v1"];
/** So much later the second attempt begins (SPEC 12.1). */
const HEAD_START_MS = 250;

const running = new Set<ChildProcess>();
process.on("exit", () => {
	for (const c of running) c.kill();
});

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/nattest${exe}`, "./cmd/nattest"], "go"],
		["cargo", ["build", "--quiet", "-p", "alligator-is", "--bin", "nattest"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

if (!process.argv.includes("--no-build")) build();
const work = mkdtempSync(join(tmpdir(), "alligator-quic-"));
const init = spawnSync(DRIVERS.rust[0], ["init", work], { encoding: "utf8" });
if (init.status !== 0) throw new Error(`nattest init: ${init.stderr}`);
const PEERS = (JSON.parse(init.stdout) as { peers: Record<string, string> }).peers;

let copies = 0;
/** An own copy of the folder of node `name` with these entries, so that checks can run side by side. */
function configure(name: string, entries: object): string {
	const dir = join(work, `${name}-${copies++}`);
	cpSync(join(work, name), dir, { recursive: true });
	const file = join(dir, "node.json");
	const { relay: _, connect: __, ...json } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	writeFileSync(file, `${JSON.stringify({ ...json, limits: { datalogTimeMs: 1000 }, ...entries }, null, 2)}\n`);
	return file;
}

type Node = { child: ChildProcess; tcp: string; quic: string };

const port = (addresses: string[] | undefined) => addresses?.[0]?.split(":").pop();

/** Starts a node that serves until the end of stdin. */
async function serve(lang: Lang, config: string): Promise<Node> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "run", config], { stdio: ["pipe", "pipe", "inherit"] });
	running.add(child);
	child.once("exit", () => running.delete(child));
	const line = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", (code) => reject(new Error(`${lang} node exited (${code})`)));
	});
	const first = JSON.parse(line) as { addresses?: string[]; quic?: string[] };
	return { child, tcp: `/ip4/127.0.0.1/tcp/${port(first.addresses)}`, quic: `/ip4/127.0.0.1/udp/${port(first.quic)}/quic-v1` };
}

/** Stops a node cleanly, at the latest after 5 s hard. */
async function stop(n: Node): Promise<void> {
	if (n.child.exitCode !== null) return;
	const timer = setTimeout(() => n.child.kill(), 5000);
	const over = once(n.child, "exit");
	n.child.stdin!.end();
	await over;
	clearTimeout(timer);
}

type Dial = { connected: boolean; transport?: string; connectMs?: number; echo?: boolean; admin?: boolean; error?: string; failMs?: number };

/** Dials peer `to` from a node of its own; the JSON line of the dial. */
async function dial(lang: Lang, config: string, to: string, addrs: string[], tries: number): Promise<{ d?: Dial; out: string }> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "run", config, "dial", to, addrs.join(",")], { env: { ...process.env, ALLIGATOR_DIAL_TRIES: String(tries) } });
	running.add(child);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const timer = setTimeout(() => child.kill(), 60_000);
	await once(child, "close");
	clearTimeout(timer);
	running.delete(child);
	try {
		return { d: JSON.parse(out.trim().split(/\r?\n/).pop()!) as Dial, out: out.trim() };
	} catch {
		return { out: out.trim() };
	}
}

let failed = 0;
let passed = 0;
function report(what: string, ok: boolean, r: { d?: Dial; out: string }): void {
	if (ok) passed++;
	else failed++;
	const how = r.d?.connected ? `${r.d.transport} after ${r.d.connectMs} ms` : r.d?.error;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}: ${ok ? how : r.out}`);
}

const works = (r: { d?: Dial }, transport: string) => !!r.d && r.d.connected && r.d.transport === transport && r.d.echo === true && r.d.admin === true;

/** A UDP port that never answers, as behind a firewall that drops UDP. */
async function silentUdp(): Promise<{ socket: Socket; addr: string }> {
	const socket = createSocket("udp4");
	socket.bind(0, "127.0.0.1");
	await once(socket, "listening");
	return { socket, addr: `/ip4/127.0.0.1/udp/${socket.address().port}/quic-v1` };
}

async function direct(server: Lang, blocked: string): Promise<void> {
	const b = await serve(server, configure("b", { listen: BOTH }));
	try {
		// one after another: they are the same peer, of which a node keeps only one connection (SPEC 5.2)
		for (const client of LANGS) {
			const from = `${client} → ${server}`;
			const own = client === "ts" ? BOTH.slice(0, 1) : BOTH;
			const best = client === "ts" ? "tcp" : "quic";
			const go = (addrs: string[], more: object = {}) => dial(client, configure("a", { listen: own, ...more }), PEERS.b!, addrs, 1);
			const both = await go([b.tcp, b.quic]);
			report(`${from}, both ways`, works(both, best), both);
			const without = await go([blocked, b.tcp]);
			const waited = (without.d?.connectMs ?? 0) >= HEAD_START_MS - 10;
			report(`${from}, UDP blocked`, works(without, "tcp") && (client === "ts" || waited), without);
			const alone = await go([b.quic]);
			const said = alone.d?.connected === false && /not dialable/.test(alone.d.error ?? "") && (alone.d.failMs ?? 1e9) < 2000;
			report(`${from}, QUIC alone`, client === "ts" ? said : works(alone, "quic"), alone);
			if (client === "ts") continue;
			const off = await go([b.quic, b.tcp], { connect: { quic: false } });
			report(`${from}, "quic": false`, works(off, "tcp"), off);
		}
	} finally {
		await stop(b);
	}
}

async function relayed(relay: Lang, target: Lang, caller: Lang, blocked?: string): Promise<void> {
	const r = await serve(relay, configure("r", { listen: BOTH, relay: { serve: true } }));
	let b: Node | undefined;
	try {
		const addrs = [r.tcp, blocked ?? r.quic].map((a) => `${a}/alg-relay/${PEERS.r}`);
		b = await serve(target, configure("b", { listen: BOTH.slice(0, 1), relay: { use: addrs } }));
		// the caller dials again and again until the target's reservation holds
		const x = await dial(caller, configure("a", { listen: [] }), PEERS.b!, addrs, 100);
		report(`${caller} → ${target} over the relay in ${relay}${blocked ? ", UDP blocked" : ""}`, works(x, "relay"), x);
	} finally {
		if (b) await stop(b);
		await stop(r);
	}
}

const { socket, addr: blocked } = await silentUdp();
try {
	await Promise.all(WITH_QUIC.map((server) => direct(server, blocked)));
	await Promise.all([
		relayed("go", "rust", "ts"),
		relayed("rust", "go", "ts"),
		relayed("go", "ts", "rust"),
		relayed("rust", "ts", "go"),
		relayed("go", "rust", "go", blocked),
		relayed("rust", "go", "rust", blocked),
	]);
} finally {
	socket.close();
	for (const c of running) c.kill();
	rmSync(work, { recursive: true, force: true });
}
console.log(failed === 0 ? `QUIC between nodes: all ${passed} checks passed` : `QUIC between nodes: ${failed} of ${passed + failed} checks failed`);
process.exit(failed === 0 ? 0 : 1);
