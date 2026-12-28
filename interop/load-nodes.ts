/**
 * Too much load, and many nodes (PLANUNG HL.3), in TypeScript, Go and Rust.
 *
 *   node interop/load-nodes.ts [overload] [nodes] [--only ts,go,rust] [--nodes 100] [--seconds 5]
 *                              [--idle <minutes>] [--no-build] [--quick: Rust without optimization]
 *
 * overload: a peer keeps 1000 calls open at once, each for 500 ms and with 16 KiB, though a node allows
 *   64 (in TypeScript, the libraries themselves wait for a place). It must get 429 for the others and
 *   nothing else; a second peer goes on calling meanwhile. What the node holds in memory stays limited,
 *   and afterwards everything is as before.
 * nodes: a hundred nodes in three processes, one per language, that know only each other's peer IDs
 *   and three addresses of the DHT. Each calls ten others; then one of each language distributes 3000
 *   calls over thirty nodes, in turn and by cost. With --idle under Linux: what they send while nobody
 *   does anything (all bytes of the loopback interface, meant for a container).
 *
 * Fails if a call ends in another way than it should, never because a computer is slow. Everything
 * listens only on 127.0.0.1.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build, cleanUp, computer, createNode, DRIVERS, langs, measured, memoryOf, multiaddr, option, serve, sleep, start, stop, tmp, whole, type Json, type Lang, type Program } from "./load-world.ts";
import { freePort } from "../js/src/test-port.ts";

const only = option("only")?.split(",");
const seconds = Number(option("seconds") ?? 5);
const parts = process.argv.slice(2).filter((a) => a === "overload" || a === "nodes");
const wanted = (part: string) => parts.length === 0 || parts.includes(part);
let failed = 0;

function check(ok: boolean, what: string, detail: Json): void {
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}  ${JSON.stringify(detail)}`);
}

const MIB = 2 ** 20;
const round = (n: number, digits = 2) => Number(n.toFixed(digits));

async function overload(lang: Lang): Promise<void> {
	const server = await serve(lang, "pq");
	const [loud, calm] = [await createNode("pq"), await createNode("pq")];
	const run = (path: string, what: string, s: number, by: Lang = lang) => measured(DRIVERS[by], ["run", path, server.peer, multiaddr(server), what, String(s)]);
	const memory = () => round(memoryOf(server.child.pid!) / MIB, 0);
	const before = await run(calm.path, "one", 2);
	const held = { before: memory(), most: 0, after: 0 };
	let over = false;
	const watching = (async () => {
		while (!over) {
			held.most = Math.max(held.most, memory());
			await sleep(200);
		}
	})();
	const attack = run(loud.path, "flood", seconds, "ts");
	await sleep(500);
	const during = await run(calm.path, "one", Math.max(1, seconds - 2));
	const flood = await attack;
	over = true;
	await watching;
	const after = await run(calm.path, "one", 2);
	held.after = memory();
	const times = (m: { p50?: number; p99?: number }) => `${round(m.p50!)}/${round(m.p99!)}`;
	check(flood.ok! > 0 && flood.busy! > 0 && flood.other === 0, `overload ${lang}: 429 for what is too much, nothing else`, flood);
	check(true, `overload ${lang}: another peer meanwhile, median/99 % ms`, { before: times(before), during: times(during), after: times(after) });
	check(held.most - held.before < 256, `overload ${lang}: memory in MiB`, held);
	await stop(server.child);
}

type Found = { cmd: "find"; i: number; found: number; ms: number[]; errors: string[] };
type Spread = { cmd: "spread"; i: number; counts: Record<string, number>; errors: string[] };
type Status = { cmd: "status"; ready: number; least: number };

async function manyNodes(count: number): Promise<void> {
	const use = langs.filter((l) => !only || only.includes(l));
	const ports = await Promise.all(Array.from({ length: count }, freePort));
	const bootstrap = ports.slice(0, 3).map((p) => `/ip4/127.0.0.1/udp/${p}`);
	const homes = use.map((lang) => ({ lang, dir: join(tmp, `many-${lang}`), size: 0 }));
	for (const [i, port] of ports.entries()) {
		const home = homes[i % homes.length]!;
		const at = [`/ip4/127.0.0.1/tcp/${port}`];
		const more = { listen: at, announce: at, load: true, connect: { lookup: false }, dht: { mode: "server", bootstrap: bootstrap.filter((_, k) => k !== i) } };
		await createNode("classic", more, join(home.dir, String(home.size++), "node.json"));
	}
	const from = performance.now();
	const running: Array<{ lang: Lang; p: Program; peers: string[] }> = await Promise.all(
		homes.map(async ({ lang, dir }) => {
			const p = start(DRIVERS[lang], ["nodes", dir]);
			return { lang, p, peers: (await p.next<{ peers: string[] }>()).peers };
		}),
	);
	const all = running.flatMap((r) => r.peers);
	let status: Status[] = [];
	const settled = async () => {
		for (const r of running) r.p.send("status");
		status = await Promise.all(running.map((r) => r.p.next<Status>()));
		return status.reduce((n, s) => n + s.ready, 0) === count && status.every((s) => s.least >= Math.min(20, count - 1));
	};
	while (!(await settled()) && performance.now() - from < 120_000) await sleep(500);
	check(all.length === count && status.reduce((n, s) => n + s.ready, 0) === count, `nodes: ${count} are ready`, { seconds: round((performance.now() - from) / 1000, 1), fewestContacts: Math.min(...status.map((s) => s.least)) });
	// the first ones have published while there were few servers: they do it again after a minute
	await sleep(65_000);

	const someOthers = (own: string) => {
		const others = all.filter((p) => p !== own);
		return Array.from({ length: Math.min(10, others.length) }, () => others.splice(Math.floor(Math.random() * others.length), 1)[0]!);
	};
	const found = (
		await Promise.all(
			running.map(async (r) => {
				for (const [i, p] of r.peers.entries()) r.p.send(`find ${i} ${someOthers(p).join(",")}`);
				return Promise.all(r.peers.map(() => r.p.next<Found>()));
			}),
		)
	).flat();
	const ms = found.flatMap((f) => f.ms).sort((a, b) => a - b);
	const calls = count * Math.min(10, count - 1);
	check(ms.length === calls, "nodes: each calls ten others only with their peer ID, all at once", {
		found: `${ms.length}/${calls}`,
		medianMs: round(ms[ms.length >> 1] ?? 0, 0),
		p99Ms: round(ms[Math.floor(ms.length * 0.99)] ?? 0, 0),
		errors: [...new Set(found.flatMap((f) => f.errors))].slice(0, 5),
	});

	const providers = running.flatMap((r) => r.peers.slice(1, 11));
	for (const mode of ["roundRobin", "cost"]) {
		for (const r of running) {
			r.p.send(`spread 0 3000 ${mode} ${providers.join(",")}`);
			const s = await r.p.next<Spread>();
			const counts = providers.map((p) => s.counts[p] ?? 0);
			const total = counts.reduce((a, b) => a + b, 0);
			const fair = 3000 / providers.length;
			const perLang = Object.fromEntries(running.map((x) => [x.lang, x.peers.reduce((n, p) => n + (s.counts[p] ?? 0), 0)]));
			// in turn each gets the same but for the calls that start at the same time
			const even = mode === "cost" || (Math.min(...counts) >= fair - 16 && Math.max(...counts) <= fair + 16);
			check(total === 3000 && even && s.errors.length === 0, `nodes: ${r.lang} distributes 3000 calls over ${providers.length} nodes, ${mode}`, { least: Math.min(...counts), most: Math.max(...counts), ...(mode === "cost" ? { to: perLang } : {}), errors: s.errors });
		}
	}

	const minutes = Number(option("idle") ?? 0);
	if (minutes > 0) {
		await sleep(5000);
		const start = loopbackBytes();
		await sleep(minutes * 60_000);
		const [b0, p0] = start;
		const [b1, p1] = loopbackBytes();
		check(true, `nodes: idle for ${minutes} min, one node on average`, { bytesPerSecond: round((b1 - b0) / count / (minutes * 60), 1), packetsPerMinute: round((p1 - p0) / count / minutes, 1) });
	}
	for (const r of running) await stop(r.p.child);
}

/** Bytes and packets sent over the loopback interface so far, with IP headers (Linux). */
function loopbackBytes(): [bytes: number, packets: number] {
	const line = readFileSync("/proc/net/dev", "utf8").split("\n").find((l) => l.trim().startsWith("lo:"))!;
	const n = line.slice(line.indexOf(":") + 1).trim().split(/\s+/).map(Number);
	return [n[8]!, n[9]!];
}

build();
try {
	console.log(computer());
	if (wanted("overload")) for (const lang of langs) if (!only || only.includes(lang)) await overload(lang);
	if (wanted("nodes")) await manyNodes(Number(option("nodes") ?? 100));
} finally {
	await cleanUp();
}
console.log(failed === 0 ? "all ok" : `${failed} errors`);
process.exit(failed === 0 ? 0 : 1);
