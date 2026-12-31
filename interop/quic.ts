/**
 * QUIC between Go and Rust (PLANUNG QU4.3 and QU4.4, SPEC 3.2, 5.5 and 5.6), on 127.0.0.1. TypeScript has
 * no QUIC yet. The drivers are the test peers (go/cmd/peer/quic.go, rust/src/bin/peer/quic.rs).
 *
 * - Connect: all four combinations in `classic` and `pq`: messages on the first stream, 64 streams at
 *   once, one stream of the side that listens, 20 MB there and back on one stream. The client also
 *   listens; the server must see its calls come from that port.
 * - Calls: the flows of interop/run.ts once more over QUIC, in all four combinations: simple calls, 50 at
 *   once, calls back, streams, NOTIFY, cancellation, limits.
 * - Wrong `appKey`, wrong peer ID: refused without a word.
 * - Garbage: 4000 packets of a stranger while others connect; no answer is longer than three times
 *   what was sent (RFC 9000 8.1).
 * - Half open: 40 dialing addresses that never get an answer. From the sixteenth on the server wants to
 *   see first that an address is real (`Retry`), and a newcomer still gets in.
 *
 *   node interop/quic.ts               (builds the drivers first)
 *   node interop/quic.ts --no-build    (from interop/run.ts, which built them)
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createIdentity, peerIdText } from "../js/src/identity.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
type Lang = "go" | "rust";
type Profile = "classic" | "pq";
const langs: Lang[] = ["go", "rust"];
const profiles: Profile[] = ["classic", "pq"];
const PEER: Record<Lang, string> = { go: `${root}go/bin/peer${exe}`, rust: `${root}target/debug/peer${exe}` };
/** From this number of half open connections on both languages want a Retry. */
const RETRY_FROM = 16;
const DIALING = 40;
/** A place stays taken at least this long (in ms); then the handshake runs out and somebody else gets it. */
const HELD = 4000;

const running = new Set<ChildProcess>();
process.on("exit", () => {
	for (const c of running) c.kill();
});

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/peer${exe}`, "./cmd/peer"], "go"],
		["cargo", ["build", "--quiet", "-p", "alligator-is", "--bin", "peer"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

function start(lang: Lang, args: string[]): ChildProcess {
	const child = spawn(PEER[lang], args, { stdio: ["ignore", "pipe", "pipe"] });
	running.add(child);
	child.once("exit", () => running.delete(child));
	return child;
}

type Server = { child: ChildProcess; port: number; peer: string; lines: string[] };

async function startServer(lang: Lang, profile: Profile, listen = ["--quic-listen"]): Promise<Server> {
	const child = start(lang, [...listen, "127.0.0.1:0", "--seed", "02".repeat(32), "--profile", profile]);
	child.stderr!.pipe(process.stderr);
	const lines: string[] = [];
	const input = createInterface({ input: child.stdout! });
	const first = new Promise<string>((resolve, reject) => {
		input.once("line", resolve);
		child.once("exit", () => reject(new Error(`${lang} server exited`)));
	});
	const [, addr, peer] = (await first).split(" ");
	input.on("line", (l) => lines.push(l));
	return { child, port: Number(addr!.split(":").pop()), peer: peer!, lines };
}

async function client(lang: Lang, profile: Profile, port: number, peer: string, extra: string[] = [], connect = ["--quic-connect"]): Promise<{ ok: boolean; out: string }> {
	const child = start(lang, [...connect, `127.0.0.1:${port}`, "--remote", peer, "--seed", "01".repeat(32), "--profile", profile, ...extra]);
	let out = "";
	child.stdout!.on("data", (d) => (out += d));
	child.stderr!.on("data", (d) => (out += d));
	const timer = setTimeout(() => {
		out += " (no end within 2 minutes)";
		child.kill();
	}, 120_000); // whoever makes no progress ends itself after 10 s
	const [code] = await once(child, "close");
	clearTimeout(timer);
	return { ok: code === 0 && out.startsWith("ok "), out: out.trim() };
}

let failed = 0;
function report(ok: boolean, what: string): void {
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
}

/** Waits up to 5 s until `ready` holds. */
async function until(ready: () => boolean): Promise<boolean> {
	for (let i = 0; i < 100 && !ready(); i++) await sleep(50);
	return ready();
}

async function connects(server: Lang, from: Lang, profile: Profile, s: Server): Promise<void> {
	const r = await client(from, profile, s.port, s.peer);
	const own = r.out.split(" ")[1];
	// the server saw the port the client listens at, and its own stream came back
	const seen = r.ok && (await until(() => s.lines.includes(`conn ${own}`) && s.lines.includes(`served ${own}`)));
	report(seen, `${from} → ${server}, ${profile}: ${r.out}${r.ok && !seen ? `; the server says ${s.lines.join(", ")}` : ""}`);
}

async function calls(server: Lang): Promise<void> {
	await Promise.all(
		profiles.map(async (profile) => {
			const s = await startServer(server, profile, ["--quic", "--listen"]);
			for (const from of langs) {
				for (const flow of [[], ["--phase2"]]) {
					const r = await client(from, profile, s.port, s.peer, flow, ["--quic", "--connect"]);
					report(r.ok, `${from} → ${server}, ${profile}: ${flow.length ? "streams, NOTIFY, cancellation, limits" : "calls"}: ${r.out}`);
				}
			}
			s.child.kill();
		}),
	);
}

async function refused(server: Lang, from: Lang, profile: Profile, s: Server): Promise<void> {
	const other = peerIdText(createIdentity(new Uint8Array(32).fill(3), profile).peerId);
	const began = Date.now();
	const [key, peer] = await Promise.all([client(from, profile, s.port, s.peer, ["--app-key", "other"]), client(from, profile, s.port, other)]);
	const quick = Date.now() - began < 5000;
	report(!key.ok && !peer.ok && quick && [key, peer].every((r) => r.out.startsWith("handshake: ")), `${from} → ${server}, ${profile}: wrong appKey and wrong peer: ${key.out} / ${peer.out}`);
}

async function udp(): Promise<Socket> {
	const s = createSocket("udp4");
	s.bind(0, "127.0.0.1");
	await once(s, "listening");
	return s;
}

/** Packets of a stranger: short ones, first ones of QUIC, any version, anything. */
async function garbage(s: Server): Promise<string | undefined> {
	const socket = await udp();
	let sent = 0;
	let got = 0;
	socket.on("message", (m) => (got += m.length));
	for (let i = 0; i < 4000; i++) {
		const p = randomBytes(1 + (i * 7) % 1400);
		if (i % 4 === 0) p[0]! |= 0x40;
		if (i % 4 === 1) Buffer.from([0xc3, 0, 0, 0, 1]).copy(p);
		if (i % 4 === 2) p[0]! |= 0x80;
		sent += p.length;
		socket.send(p, s.port, "127.0.0.1");
		if (i % 50 === 0) await sleep(5);
	}
	await sleep(200);
	socket.close();
	return got > 3 * sent ? `${got} bytes in answer to ${sent}` : undefined;
}

async function garbageAt(server: Lang, s: Server): Promise<void> {
	const [bad, ...runs] = await Promise.all([garbage(s), ...langs.map((l) => client(l, "classic", s.port, s.peer))]);
	report(!bad && runs.every((r) => r.ok), `${server}: 4000 packets of garbage while others connect: ${bad ?? runs.map((r) => (r.ok ? "ok" : r.out)).join(", ")}`);
}

/** Loses, doubles and delays packets, a tenth each: whoever comes later is overtaken. */
function badWay(send: () => void): void {
	const chance = Math.random();
	if (chance < 0.1) return;
	if (chance < 0.2) return void setTimeout(send, 15);
	if (chance < 0.3) send();
	send();
}

/** Fast data (SPEC 5.7) in datagrams, straight and over a bad line. */
async function fast(server: Lang): Promise<void> {
	let overtaken = 0;
	await Promise.all(
		profiles.map(async (profile) => {
			const s = await startServer(server, profile, ["--quic", "--listen"]);
			const line = await relay(s.port, false, badWay);
			for (const from of langs) {
				for (const [port, how] of [[s.port, "fast data"], [line.port, "fast data over a bad line"]] as const) {
					const r = await client(from, profile, port, s.peer, ["--fast"], ["--quic", "--connect"]);
					const [missing, pieces, late, paced] = (/^ok fast datagrams=true missing=(\d+) pieces=(\d+) late=(\d+) paced=(\d+)$/.exec(r.out)?.slice(1) ?? [NaN, NaN, NaN, NaN]).map(Number) as [number, number, number, number];
					overtaken += late;
					// of a burst of 24 more than the 16 without `queue`; with `streamPace` all of them, over the stream
					report(r.ok && paced === 200 && (port === s.port ? missing >= 0 && pieces > 16 : missing > 0 && pieces > 0), `${from} → ${server}, ${profile}: ${how}: ${r.out}`);
				}
			}
			await sleep(50); // delayed packets
			s.child.kill();
			line.close();
		}),
	);
	report(overtaken > 0, `fast data to ${server} with ordered: false: ${overtaken} items arrived after a later one`);
}

type Relay = { port: number; retries: number; answered: Map<number, number>; close: () => void };

/** Passes packets on to the server, from a port for each address; counts `Retry` packets and notes the first answer to each. */
async function relay(to: number, silent: boolean, pass = (send: () => void) => send()): Promise<Relay> {
	const front = await udp();
	const ways = new Map<number, Promise<Socket>>();
	let open = true; // a packet that `pass` delays may come up after the end
	const r: Relay = {
		port: front.address().port,
		retries: 0,
		answered: new Map(),
		close: () => {
			open = false;
			front.close();
			for (const w of ways.values()) void w.then((s) => s.close());
		},
	};
	const way = async (from: number): Promise<Socket> => {
		const back = await udp();
		back.on("message", (m) => {
			if (m[0]! >> 4 === 0xf) r.retries++;
			else if (!r.answered.has(from)) r.answered.set(from, performance.now());
			if (!silent) pass(() => open && front.send(m, from, "127.0.0.1"));
		});
		return back;
	};
	front.on("message", (m, { port }) => {
		if (!ways.has(port)) ways.set(port, way(port));
		void ways.get(port)!.then((s) => pass(() => open && s.send(m, to, "127.0.0.1")));
	});
	return r;
}

/** The most first answers within `HELD`: on a slow computer places become free while others still wait. */
function mostAtOnce(r: Relay): number {
	const times = [...r.answered.values()];
	return Math.max(0, ...times.map((from) => times.filter((t) => t >= from && t < from + HELD).length));
}

async function halfOpen(server: Lang, dialing: Lang): Promise<void> {
	const s = await startServer(server, "classic");
	const quiet = await relay(s.port, true);
	const flood = start(dialing, ["--quic-connect", `127.0.0.1:${quiet.port}`, "--quic-half-open", String(DIALING), "--remote", s.peer, "--seed", "01".repeat(32), "--profile", "classic"]);
	await once(flood.stdout!, "data");
	const full = await until(() => quiet.retries >= DIALING - RETRY_FROM);
	const through = await relay(s.port, false);
	const r = await client(dialing, "classic", through.port, s.peer);
	const answered = mostAtOnce(quiet);
	const held = performance.now() - Math.min(...quiet.answered.values()) < HELD;
	const limited = full && answered <= RETRY_FROM && quiet.answered.size >= RETRY_FROM;
	report(limited && r.ok && (through.retries === 1 || !held), `${dialing} → ${server}: ${DIALING} half open: ${answered} got an answer, the others a Retry; a newcomer after ${through.retries} Retry: ${r.ok ? "ok" : r.out}`);
	flood.kill();
	s.child.kill();
	quiet.close();
	through.close();
}

if (!process.argv.includes("--no-build")) build();
console.log("QUIC between Go and Rust (PLANUNG QU3, QU4.3, QU4.4)");
await Promise.all(langs.map(calls));
await Promise.all(langs.map(fast));
await Promise.all(
	profiles.flatMap((profile) =>
		langs.map(async (server) => {
			const s = await startServer(server, profile);
			for (const from of langs) await connects(server, from, profile, s);
			await Promise.all(langs.map((from) => refused(server, from, profile, s)));
			if (profile === "classic") await garbageAt(server, s);
			s.child.kill();
		}),
	),
);
await Promise.all(langs.flatMap((server) => langs.map((dialing) => halfOpen(server, dialing))));
console.log(failed ? `${failed} failed` : "all ok");
process.exit(failed ? 1 : 0);
