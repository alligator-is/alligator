/**
 * WebSocket across languages (PLANUNG WS.6, SPEC 3.1): nodes from node.json in TypeScript, Go
 * and Rust (the NAT drivers `nattest`, node folders from `nattest init`), everything on
 * 127.0.0.1 and without TLS.
 *
 * - Direct (9 combinations): the server listens on `/ws` with short ping and dead times
 *   (1.5 s each), the client dials `/ip4/127.0.0.1/tcp/<port>/ws`, calls echo and
 *   `admin.status` (token with `right_prefix("admin.")`), stays quiet for 3.5 s (the server
 *   pings, the client must answer, otherwise the server closes after 3 s of silence), calls
 *   echo again and closes gently: the Close handshake must end well before the 2 s of the
 *   timeout. A TCP proxy in between counts the frames: Pongs of the client, and every Ping of
 *   the server answered except at most the last one, which may cross the client's Close (after
 *   its Close a side sends nothing more, also no Pong).
 * - Relay over WebSocket (6 orders of relay, target and caller): the relay listens only on
 *   `/ws`, the target reserves over `…/ws/alg-relay/<relay>`, the caller dials it over the same
 *   address and calls echo and `admin.status` through the relay.
 *
 *   node interop/websocket.ts               (builds the drivers first)
 *   node interop/websocket.ts --no-build    (from interop/run.ts, which built them)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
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
/**
 * Ping and dead time of the server, 1.5 s each: a node on a loaded machine stalls for more
 * than a second (the first GC cycle of the Go driver took up to 1.4 s in the handshake with
 * 40 busy threads on 20 cores); with 300 ms each the server closed after 600 ms of silence
 * (PLANUNG OF1).
 */
const IDLE_MS = 1500;
/** Longer than ping and dead time together: the connection lives on only if the server counts the Pongs. */
const QUIET_MS = 3500;
/** A gentle close must take clearly less than the 2 s timeout of the drivers. */
const CLOSE_MAX_MS = 1500;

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

type Node = { child: ChildProcess; peer: string; ws: string[] };

/** `ws://127.0.0.1:1234/` → `/ip4/127.0.0.1/tcp/1234/ws` */
function wsMultiaddr(url: string): string {
	const u = new URL(url);
	if (u.pathname !== "/") throw new Error(`unexpected path in ${url}`);
	return `/ip4/${u.hostname}/tcp/${u.port}/ws`;
}

/** Writes node.json of `name` anew: listen entries and relay settings. */
function configure(dir: string, name: string, listen: string[], relay?: object): string {
	const file = join(dir, name, "node.json");
	const json = JSON.parse(readFileSync(file, "utf8"));
	json.listen = listen;
	json.limits = { ...json.limits, datalogTimeMs: 1000 };
	delete json.relay;
	if (relay) json.relay = relay;
	writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
	return file;
}

/** Starts a serving node; resolves with its first line. */
async function serve(lang: Lang, config: string, env: Record<string, string> = {}): Promise<Node> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "run", config], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
	running.add(child);
	child.once("exit", () => running.delete(child));
	const line = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", (code) => reject(new Error(`${lang} node exited (${code})`)));
	});
	const first = JSON.parse(line) as { peer: string; webSockets?: string[] };
	return { child, peer: first.peer, ws: first.webSockets ?? [] };
}

/** Stops a serving node cleanly (end of stdin), at the latest after 5 s hard. */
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

type Dial = { connected?: boolean; echo?: boolean; admin?: boolean; quietEcho?: boolean; closeMs?: number; relayed?: boolean; seenAs?: string };

/** Dials `peer` over `ma` from the node in `config`; the JSON line of the dial. */
function dial(lang: Lang, config: string, peer: string, ma: string, env: Record<string, string> = {}): Promise<{ result?: Dial; out: string }> {
	const [cmd, base] = DRIVERS[lang];
	const child = spawn(cmd, [...base, "run", config, "dial", peer, ma], { env: { ...process.env, ...env } });
	running.add(child);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const timer = setTimeout(() => child.kill(), 60_000);
	return new Promise((resolve) => {
		// not "exit": it may come before the last line of the output is read
		child.once("close", () => {
			clearTimeout(timer);
			running.delete(child);
			const lines = out.trim().split(/\r?\n/);
			try {
				resolve({ result: JSON.parse(lines[lines.length - 1]!) as Dial, out: out.trim() });
			} catch {
				resolve({ out: out.trim() });
			}
		});
	});
}

/**
 * Counts WebSocket control frames (SPEC 3.1) in a byte stream after the HTTP head:
 * Ping (0x9) and Pong (0xA). Frames of the client are masked, those of the server are not.
 */
function frameCounter(): { feed: (b: Buffer) => void; pings: () => number; pongs: () => number } {
	let buf = Buffer.alloc(0);
	let head = true;
	let pings = 0;
	let pongs = 0;
	const feed = (b: Buffer) => {
		buf = Buffer.concat([buf, b]);
		if (head) {
			const end = buf.indexOf("\r\n\r\n");
			if (end < 0) return;
			buf = buf.subarray(end + 4);
			head = false;
		}
		for (;;) {
			if (buf.length < 2) return;
			const op = buf[0]! & 0x0f;
			const masked = (buf[1]! & 0x80) !== 0;
			let len = buf[1]! & 0x7f;
			let at = 2;
			if (len === 126) {
				if (buf.length < 4) return;
				len = buf.readUInt16BE(2);
				at = 4;
			} else if (len === 127) {
				if (buf.length < 10) return;
				len = Number(buf.readBigUInt64BE(2));
				at = 10;
			}
			at += masked ? 4 : 0;
			if (buf.length < at + len) return;
			if (op === 0x9) pings++;
			if (op === 0xa) pongs++;
			buf = buf.subarray(at + len);
		}
	};
	return { feed, pings: () => pings, pongs: () => pongs };
}

type Proxy = { server: Server; port: number; pings: () => number; pongs: () => number };

/** A TCP proxy on 127.0.0.1 in front of `port` that counts Pings of the server and Pongs of the client. */
async function startProxy(port: number): Promise<Proxy> {
	let pings = 0;
	let pongs = 0;
	const server = createServer((c: Socket) => {
		const up = connect(port, "127.0.0.1");
		const down = frameCounter();
		const upward = frameCounter();
		up.on("data", (b: Buffer) => {
			down.feed(b);
			c.write(b);
		});
		c.on("data", (b: Buffer) => {
			upward.feed(b);
			up.write(b);
		});
		const done = () => {
			pings += down.pings();
			pongs += upward.pongs();
		};
		let counted = false;
		const end = () => {
			if (!counted) done();
			counted = true;
		};
		up.on("end", () => c.end());
		c.on("end", () => up.end());
		up.on("close", () => (end(), c.destroy()));
		c.on("close", () => (end(), up.destroy()));
		up.on("error", () => c.destroy());
		c.on("error", () => up.destroy());
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { server, port: (server.address() as AddressInfo).port, pings: () => pings, pongs: () => pongs };
}

if (!process.argv.includes("--no-build")) build();

const work = mkdtempSync(join(tmpdir(), "alligator-ws-"));
const init = spawnSync(DRIVERS.rust[0], ["init", work], { encoding: "utf8" });
if (init.status !== 0) throw new Error(`nattest init: ${init.stderr}`);
const P = (JSON.parse(init.stdout) as { peers: Record<string, string> }).peers;

const LOOP_WS = "/ip4/127.0.0.1/tcp/0/ws";
const LOOP_TCP = "/ip4/127.0.0.1/tcp/0";
let failed = 0;
try {
	// Direct: every language as client against every language as server
	console.log(`WebSocket direct (WS.6, ping/dead ${IDLE_MS} ms at the server, ${QUIET_MS} ms quiet): server, client`);
	const aConf = configure(work, "a", [LOOP_TCP]);
	const bConf = configure(work, "b", [LOOP_WS]);
	for (const server of langs) {
		const b = await serve(server, bConf, { ALLIGATOR_WS_IDLE_MS: String(IDLE_MS) });
		try {
			if (b.ws.length !== 1) throw new Error(`${server}: webSockets ${JSON.stringify(b.ws)}`);
			const port = Number(new URL(b.ws[0]!).port);
			for (const client of langs) {
				// through a proxy that counts Ping and Pong, so the quiet phase proves the answer
				const px = await startProxy(port);
				const r = await dial(client, aConf, P.b!, `/ip4/127.0.0.1/tcp/${px.port}/ws`, { ALLIGATOR_WS_QUIET_MS: String(QUIET_MS) });
				await new Promise<void>((res) => px.server.close(() => res()));
				const d = r.result;
				const pp = `${px.pings()}/${px.pongs()}`;
				const ok =
					!!d && d.connected === true && d.echo === true && d.admin === true && d.quietEcho === true && d.relayed === false && (d.closeMs ?? 1e9) < CLOSE_MAX_MS && px.pongs() >= 1 && px.pings() - px.pongs() <= 1 && /^127\.0\.0\.1:\d+$/.test(d.seenAs ?? "");
				if (!ok) failed++;
				console.log(`${server.padEnd(6)}${client.padEnd(6)}${ok ? `ok (ping/pong ${pp}, seen as ${d!.seenAs}, close ${d!.closeMs} ms)` : `ERROR ✗  ping/pong ${pp}  ${r.out}`}`);
			}
		} finally {
			await stop(b);
		}
	}

	// Relay over WebSocket: every order of relay, target and caller
	console.log("\nRelay over WebSocket (…/ws/alg-relay/<relay>): relay, target, caller");
	const orders: Array<[Lang, Lang, Lang]> = [
		["ts", "go", "rust"],
		["ts", "rust", "go"],
		["go", "ts", "rust"],
		["go", "rust", "ts"],
		["rust", "ts", "go"],
		["rust", "go", "ts"],
	];
	for (const [rl, bl, al] of orders) {
		const r = await serve(rl, configure(work, "r", [LOOP_WS], { serve: true }));
		let b: Node | undefined;
		try {
			const relayAddr = `${wsMultiaddr(r.ws[0]!)}/alg-relay/${P.r}`;
			b = await serve(bl, configure(work, "b", [LOOP_TCP], { use: [relayAddr] }));
			// the caller dials again and again until the target's reservation holds
			const x = await dial(al, configure(work, "a", [LOOP_TCP]), P.b!, relayAddr);
			const d = x.result;
			const ok = !!d && d.connected === true && d.echo === true && d.admin === true && (d.closeMs ?? 1e9) < CLOSE_MAX_MS;
			if (!ok) failed++;
			console.log(`${rl.padEnd(6)}${bl.padEnd(6)}${al.padEnd(6)}${ok ? `ok (close ${d!.closeMs} ms)` : `ERROR ✗  ${x.out}`}`);
		} finally {
			if (b) await stop(b);
			await stop(r);
		}
	}
	console.log(failed === 0 ? `WebSocket: all ${langs.length * langs.length} direct combinations and ${orders.length} relay orders passed` : `WebSocket: ${failed} errors`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
