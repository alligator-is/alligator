/**
 * Port forwarding across languages (SPEC 12.6, PLANUNG PW): nodes from node.json in TypeScript, Go
 * and Rust (the NAT drivers `nattest`), everything on 127.0.0.1.
 *
 * Every language as the node with the targets and as the caller, directly (9 combinations) and
 * over a relay (6 orders of relay, node and caller). The program and the targets are in this script;
 * the bytes go program → caller → node → target and back:
 * - `sum` answers only after the program has ended its direction: 1 MB, 5 bytes and none at the
 *   same time, each with the right SHA-256
 * - `source` sends 1 MB and ends first
 * - `cut` breaks its connection: the program gets a reset, not a normal end; the caller names 503
 * - the program breaks its connection to `hold`: the target gets a reset, the caller names 499
 * - a name that is not in node.json gives 404, a target nobody listens at 503
 * - a node without the right (directly) gets 403
 *
 *   node interop/forward.ts               (builds the drivers first)
 *   node interop/forward.ts --no-build    (from interop/run.ts, which built them)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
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
const LOOP = "/ip4/127.0.0.1/tcp/0";
/** No answer within this time is an error. */
const WAIT_MS = 30_000;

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

const inTime = <T>(p: Promise<T>, what: string): Promise<T> => {
	let timer: NodeJS.Timeout;
	const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`nothing within ${WAIT_MS / 1000} s: ${what}`)), WAIT_MS)));
	return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

type Line = { peer?: string; forward?: string; end?: string; error?: string };
type Node = { child: ChildProcess; next: () => Promise<Line> };

/** Starts a node; `next` gives its lines one after another. */
async function start(lang: Lang, config: string, ...args: string[]): Promise<Node> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "run", config, ...args], { stdio: ["pipe", "pipe", "inherit"] });
	running.add(child);
	child.once("exit", () => running.delete(child));
	const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
	const next = async (): Promise<Line> => {
		const l = await inTime(lines.next(), `a line of ${lang} ${args.join(" ")}`);
		if (l.done) throw new Error(`${lang} node ended`);
		return JSON.parse(l.value) as Line;
	};
	const n = { child, next };
	await next(); // {"peer": …}
	return n;
}

/** Stops a node cleanly (end of stdin), at the latest after 5 s hard. */
function stop(n: Node): Promise<void> {
	return new Promise((resolve) => {
		if (n.child.exitCode !== null) return resolve();
		const timer = setTimeout(() => n.child.kill(), 5000);
		n.child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
		n.child.stdin!.end();
	});
}

/** A free port that stays the same for a node: its address is needed before it runs. */
async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const { port } = s.address() as AddressInfo;
	await new Promise<void>((r) => s.close(() => r()));
	return port;
}

/** With a time for the rights as in all tests: at the default of 5 ms a busy machine answers `429` `busy` (SPEC 8.5). */
function configure(dir: string, name: string, more: object): string {
	const file = join(dir, name, "node.json");
	const json = JSON.parse(readFileSync(file, "utf8"));
	delete json.relay;
	writeFileSync(file, JSON.stringify({ ...json, limits: { datalogTimeMs: 1000 }, ...more }, null, 2) + "\n");
	return file;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const big = randomBytes(1_000_000);

/** All bytes until the end, or the code of the error. */
function readAll(s: Socket): Promise<Buffer | string> {
	const parts: Buffer[] = [];
	return new Promise((resolve) => {
		s.on("data", (b: Buffer) => parts.push(b));
		s.once("end", () => resolve(Buffer.concat(parts)));
		s.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
	});
}

/** The pairs run at the same time: `hold` gets a word of the program first and hands over the end here. */
const held = new Map<string, (end: Buffer | string) => void>();

async function target(on: (s: Socket) => void): Promise<string> {
	const s = createServer({ allowHalfOpen: true }, on);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	s.unref();
	return `127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const TARGETS = {
	sum: await target((s) => void readAll(s).then((b) => (typeof b === "string" ? undefined : s.end(sha(b))))),
	source: await target((s) => {
		s.on("error", () => {});
		s.end(big);
		s.resume();
	}),
	cut: await target((s) => {
		s.on("error", () => {});
		s.once("data", () => s.resetAndDestroy());
	}),
	hold: await target((s) => {
		s.once("data", (word: Buffer) => {
			void readAll(s).then((b) => held.get(word.toString())!(b));
			s.write("ready");
		});
	}),
	gone: `127.0.0.1:${await freePort()}`,
};

/** Connects to the caller's port, sends and returns what comes back. */
function ask(at: string, send: Uint8Array): Promise<Buffer | string> {
	const [host, port] = at.split(":");
	const s = connect({ host: host!, port: Number(port), allowHalfOpen: true });
	const got = inTime(readAll(s), at);
	s.end(send);
	return got.finally(() => s.destroy());
}

let failed = 0;
let checks = 0;
function equal(what: string, got: string, want: string): void {
	checks++;
	if (got === want) return;
	failed++;
	console.log(`  ERROR ✗  ${what}: ${got}, expected ${want}`);
}
const shown = (b: Buffer | string) => (typeof b === "string" ? b : b.length > 100 ? sha(b) : b.toString());

/** All cases for one pair of a node with the targets and a caller. */
async function pair(who: string, caller: Lang, config: string, peer: string, ma: string): Promise<void> {
	const over = async (name: string, use: (n: Node, at: string) => Promise<void>) => {
		const n = await start(caller, config, "forward", peer, ma, name);
		try {
			const first = await n.next();
			if (!first.forward) throw new Error(`${who}: ${JSON.stringify(first)}`);
			await use(n, first.forward);
		} finally {
			await stop(n);
		}
	};
	const end = async (n: Node, what: string, want: string) => equal(`${who} ${what}, end`, (await n.next()).end ?? "none", want);
	// one after another: two callers with the same key would displace each other
	await over("sum", async (n, at) => {
		const all = [big, Buffer.from("short"), Buffer.alloc(0)];
		const got = await Promise.all(all.map((b) => ask(at, b)));
		for (const [i, b] of all.entries()) {
			equal(`${who} sum of ${b.length} bytes`, shown(got[i]!), sha(b));
			await end(n, "sum", "ok");
		}
	});
	await over("source", async (n, at) => {
		equal(`${who} source`, shown(await ask(at, Buffer.alloc(0))), sha(big));
		await end(n, "source", "ok");
	});
	await over("cut", async (n, at) => {
		const [host, port] = at.split(":");
		const s = connect({ host: host!, port: Number(port), allowHalfOpen: true });
		const got = inTime(readAll(s), "cut");
		s.write("x");
		equal(`${who} target breaks`, shown(await got), "ECONNRESET");
		await end(n, "target breaks", "503 target connection lost");
	});
	await over("hold", async (n, at) => {
		const [host, port] = at.split(":");
		const s = connect({ host: host!, port: Number(port), allowHalfOpen: true });
		const there = new Promise<Buffer | string>((r) => held.set(who, r));
		s.write(who);
		await inTime(new Promise((r) => s.once("data", r)), "hold");
		s.resetAndDestroy();
		await end(n, "program breaks", "499 connection of the program lost");
		equal(`${who} program breaks, target`, shown(await inTime(there, "the end at the target")), "ECONNRESET");
	});
	for (const [name, want] of [["other", "404 no such target"], ["gone", "503 target not reachable"]] as const) {
		await over(name, async (n, at) => {
			equal(`${who} ${name}`, shown(await ask(at, Buffer.from("x"))), "ECONNRESET");
			await end(n, name, want);
		});
	}
}

if (!process.argv.includes("--no-build")) build();

const work = mkdtempSync(join(tmpdir(), "alligator-forward-"));
/** Own node folders for each run: the runs go at the same time. */
function folders(name: string): { dir: string; peers: Record<string, string> } {
	const dir = join(work, name);
	const init = spawnSync(DRIVERS.rust[0], ["init", dir], { encoding: "utf8" });
	if (init.status !== 0) throw new Error(`nattest init: ${init.stderr}`);
	return { dir, peers: (JSON.parse(init.stdout) as { peers: Record<string, string> }).peers };
}

/** One node with the targets, directly: all callers one after another, then one without the right. */
async function direct(server: Lang): Promise<void> {
	const { dir, peers } = folders(server);
	const port = await freePort();
	const ma = `/ip4/127.0.0.1/tcp/${port}`;
	const node = await start(server, configure(dir, "b", { listen: [ma], forward: TARGETS }));
	try {
		for (const caller of langs) await pair(`${server} ← ${caller}`, caller, configure(dir, "a", { listen: [LOOP] }), peers.b!, ma);
		const other = await start("ts", configure(dir, "h1", { listen: [LOOP] }), "forward", peers.b!, ma, "sum");
		try {
			equal(`${server} without the right`, shown(await ask((await other.next()).forward!, Buffer.from("x"))), "ECONNRESET");
			equal(`${server} without the right, end`, (await other.next()).end ?? "none", "403");
		} finally {
			await stop(other);
		}
	} finally {
		await stop(node);
	}
}

/** One order of relay, node with the targets and caller. */
async function relayed(relay: Lang, server: Lang, caller: Lang): Promise<void> {
	const { dir, peers } = folders(`${relay}-${server}-${caller}`);
	const at = `/ip4/127.0.0.1/tcp/${await freePort()}`;
	const r = await start(relay, configure(dir, "r", { listen: [at], relay: { serve: true } }));
	try {
		const ma = `${at}/alg-relay/${peers.r}`;
		const node = await start(server, configure(dir, "b", { listen: [LOOP], relay: { use: [ma] }, forward: TARGETS }));
		try {
			await pair(`relay ${relay}: ${server} ← ${caller}`, caller, configure(dir, "a", { listen: [LOOP], connect: { punch: false } }), peers.b!, ma);
		} finally {
			await stop(node);
		}
	} finally {
		await stop(r);
	}
}

console.log("Port forwarding (SPEC 12.6): node with the targets ← caller");
try {
	const results = await Promise.allSettled([
		...langs.map(direct),
		relayed("ts", "go", "rust"),
		relayed("ts", "rust", "go"),
		relayed("go", "ts", "rust"),
		relayed("go", "rust", "ts"),
		relayed("rust", "ts", "go"),
		relayed("rust", "go", "ts"),
	]);
	for (const r of results) {
		if (r.status === "fulfilled") continue;
		failed++;
		console.log(`  ERROR ✗  ${r.reason instanceof Error ? r.reason.message : r.reason}`);
	}
	console.log(failed === 0 ? `Port forwarding: ${checks} checks passed, 9 combinations directly and 6 orders over a relay` : `Port forwarding: ${failed} errors`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
