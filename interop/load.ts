/**
 * How much a node manages (PLANUNG HL.2): calls per second, times of answers, data per second, new
 * connections per second and memory per open connection, in TypeScript, Go and Rust, over TCP, in Go
 * and Rust over QUIC too, and through a relay; only with `--only https` the same calls over HTTPS with
 * what Node and Go bring along. A relay passes on at most 1 MB per second and direction on purpose
 * (SPEC 9.2), so no stream through it.
 *
 *   node interop/load.ts [--only ts,go,rust,https] [--seconds 4] [--rounds 3] [--json <file>] [--no-build]
 *   node interop/load.ts --what "dial pq"        only what has this in its name: one, many, data, dial,
 *                                                memory, each also with quic, relay, pq, classic
 *   node interop/load.ts --quick     each measurement once and short: does the program still work?
 *
 * Each measurement runs --rounds times, the median counts; behind it stands how far the rounds are
 * apart. The numbers depend on the computer and on what else runs on it: they are no test, nothing
 * fails because a computer is slow. Rust is built with --release, only for --quick without.
 *
 * The nodes are as after `alligator node init`: closed, with a token, audit log and padding. Only the
 * limits for one IP address are higher, as all of them have the same. Both ends are of the same
 * language and on this computer; everything listens only on 127.0.0.1.
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Profile } from "../js/src/identity.ts";
import { APP_KEY, build, cleanUp, computer, createNode, DRIVERS, has, hasQuic, langs, measured, memoryOf, multiaddr, option, quicAddr, serve, sleep, start, stop, tmp, whole, type Lang, type Measured, type Served } from "./load-world.ts";

/** One line of the result: what was measured, in which language, and the value of each round. */
type Row = { lang: string; what: string; rounds: Measured[] };

const quick = has("quick");
const only = option("only")?.split(",");
const wanted = (what: string) => what.includes(option("what") ?? "");
const seconds = Number(option("seconds") ?? (quick ? 0.3 : 4));
/** New connections for at most 2 s: each uses a port for minutes, and Windows has only 16 384 of them. */
const time = (what: string) => String(what === "dial" ? Math.min(seconds, 2) : seconds);
const rounds = Number(option("rounds") ?? (quick ? 1 : 3));
/** So many connections are open for the memory measurement. */
const HELD = quick ? 20 : 500;
/** So many clients at once for what one node manages. */
const CLIENTS = 4;

const rows: Row[] = [];
function record(lang: string, what: string, m: Measured): void {
	let row = rows.find((r) => r.lang === lang && r.what === what);
	if (!row) rows.push((row = { lang, what, rounds: [] }));
	row.rounds.push(m);
	process.stderr.write(".");
}

const CALLS = ["one", "many"] as const;
const WHATS = [...CALLS, "data"] as const;

async function measureLang(lang: Lang): Promise<void> {
	const driver = DRIVERS[lang];
	const run = async (path: string, s: Served, ma: string, what: string) => measured(driver, ["run", path, s.peer, ma, what, time(what)]);
	for (const profile of ["pq", "classic"] as const) {
		const server = await serve(lang, profile);
		const clients = await Promise.all(Array.from({ length: CLIENTS }, () => createNode(profile)));
		for (const [ma, over] of [[multiaddr(server), ""], ...(hasQuic(lang) ? [[quicAddr(server), " quic"]] : [])] as [string, string][]) {
			for (let i = 0; i < rounds; i++) {
				// after the handshake both profiles do the same: calls and data once
				if (profile === "pq") {
					for (const what of WHATS) if (wanted(what + over)) record(lang, what + over, await run(clients[0]!.path, server, ma, what));
					if (!wanted(`many ${CLIENTS}${over}`)) continue;
					const all = await Promise.all(clients.map((c) => run(c.path, server, ma, "many")));
					record(lang, `many ${CLIENTS}${over}`, { perSecond: all.reduce((n, m) => n + m.perSecond!, 0), p50: Math.max(...all.map((m) => m.p50!)), p99: Math.max(...all.map((m) => m.p99!)) });
				}
			}
			for (let i = 0; i < rounds; i++) if (wanted(`dial ${profile}${over}`)) record(lang, `dial ${profile}${over}`, await run(clients[0]!.path, server, ma, "dial"));
		}
		if (profile === "pq") {
			const relay = await serve(lang, profile, { relay: { serve: true } });
			const via = `${multiaddr(relay)}/alg-relay/${relay.peer}`;
			const behind = await serve(lang, profile, { relay: { use: [via] } });
			for (let i = 0; i < rounds; i++) for (const what of CALLS) if (wanted(`${what} relay`)) record(lang, `${what} relay`, await run(clients[0]!.path, behind, via, what));
			await stop(behind.child);
			await stop(relay.child);
		}
		await stop(server.child);
		if (wanted(`memory ${profile}`)) await measureMemory(lang, profile);
		if (hasQuic(lang) && wanted(`memory ${profile} quic`)) await measureMemory(lang, profile, true);
	}
}

/** Memory for each open connection: `HELD` peers connect, ask for the methods and stay. */
async function measureMemory(lang: Lang, profile: Profile, quic = false): Promise<void> {
	const server = await serve(lang, profile, { roots: undefined, mode: "open" });
	const holders = [];
	// who holds them does not matter, but TypeScript has no QUIC
	const [holder, at] = quic ? [DRIVERS.rust, quicAddr(server)] : [DRIVERS.ts, server.address];
	// the first ones fill caches and pools of the node; only the later ones count
	const hold = async (n: number) => {
		const p = start(holder, ["hold", profile, APP_KEY, server.peer, at, String(n)]);
		holders.push(p);
		const { open } = await p.next<{ open: number }>();
		if (open !== n) throw new Error(`only ${open} of ${n} connections are open`);
	};
	await hold(Math.ceil(HELD / 5));
	await sleep(quick ? 100 : 2000);
	const before = memoryOf(server.child.pid!);
	await hold(HELD);
	await sleep(quick ? 100 : 2000);
	const after = memoryOf(server.child.pid!);
	memory.push({ lang, profile, over: quic ? "QUIC" : "TCP", total: after, each: (after - before) / HELD });
	for (const h of holders) await stop(h.child);
	await stop(server.child);
	process.stderr.write(".");
}
const memory: { lang: string; profile: Profile; over: string; total: number; each: number }[] = [];

async function measureHttps(): Promise<void> {
	const [cert, key] = [join(tmp, "cert.pem"), join(tmp, "key.pem")];
	const r = spawnSync(DRIVERS.go[0], ["cert", cert, key], { stdio: "inherit" });
	if (r.status !== 0) throw new Error("no certificate");
	for (const lang of ["ts", "go"] as const) {
		const { child, next } = start(DRIVERS[lang], ["http-serve", cert, key]);
		const { port } = await next<{ port: number }>();
		for (let i = 0; i < rounds; i++)
			for (const version of ["1", "2"])
				for (const what of [...WHATS, "dial"]) if (wanted(what)) record(`https/${version} ${lang}`, what, await measured(DRIVERS[lang], ["http-run", cert, String(port), version, what, time(what)]));
		await stop(child);
	}
}

const median = (v: number[]): number => v.toSorted((a, b) => a - b)[Math.floor(v.length / 2)]!;

function report(): void {
	const TITLES: Record<string, string> = {
		one: "one call after the other",
		many: "64 calls at once",
		[`many ${CLIENTS}`]: `64 calls at once from each of ${CLIENTS} peers`,
		data: "stream, items of 60 KiB",
		"one relay": "one call after the other, relay",
		"many relay": "64 calls at once, relay",
		"dial pq": "new connection, `pq`",
		"dial classic": "new connection, `classic`",
		dial: "new connection",
	};
	for (const [what, title] of Object.entries(TITLES)) TITLES[`${what} quic`] = `${title}, QUIC`;
	console.log(`\n${computer()}`);
	console.log(`${rounds} rounds of ${seconds} s, the median counts; new connections at most 2 s\n`);
	console.log("| What | Node | per second | median ms | 99 % ms | rounds apart |\n|---|---|---|---|---|---|");
	for (const what of [...new Set(rows.map((r) => r.what))]) {
		for (const r of rows.filter((x) => x.what === what)) {
			const rates = r.rounds.map((m) => m.perSecond ?? m.mbPerSecond!);
			const rate = median(rates);
			const ms = (k: "p50" | "p99") => (r.rounds[0]![k] === undefined ? "" : median(r.rounds.map((m) => m[k]!)).toFixed(2));
			console.log(`| ${TITLES[what] ?? what} | ${r.lang} | ${whole(rate)}${r.rounds[0]!.mbPerSecond === undefined ? "" : " MB"} | ${ms("p50")} | ${ms("p99")} | ${Math.round(((Math.max(...rates) - Math.min(...rates)) / rate) * 100)} % |`);
		}
	}
	if (memory.length > 0) {
		console.log(`\n| Memory with ${HELD + Math.ceil(HELD / 5)} open connections | Node | each connection | process |\n|---|---|---|---|`);
		for (const m of memory) console.log(`| \`${m.profile}\`, ${m.over} | ${m.lang} | ${whole(m.each / 1024)} KiB | ${whole(m.total / 2 ** 20)} MiB |`);
	}
}

build();
try {
	for (const lang of langs) if (!only || only.includes(lang)) await measureLang(lang);
	if (only?.includes("https")) await measureHttps();
	report();
	const file = option("json");
	if (file) writeFileSync(file, JSON.stringify({ rows, memory }, null, "\t"));
} finally {
	await cleanUp();
}
