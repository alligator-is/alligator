/** The inside of run.ts for UDX, next to TCP and QUIC: in a container without a network. */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bytes, client, condition, f, hold, ip, main, raw, repeat, say, start, stop, withServer } from "./net.ts";

const [part = "check", loss = "0"] = process.argv.slice(2);
const JOBS = [
	["rust", "tcp"],
	["rust", "quic2"],
	["rust", "quicb"], // as quic2, with BBR as UDX has it
	["rust", "udx"],
	["rust", "udx1"], // all calls in one stream, as over TCP
	["node", "tcp"],
	["node", "udx"],
	["node", "udx1"],
];
const bbr = (t: string) => (t === "quicb" ? ["-bbr"] : []);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Bytes without Noise there and back, every language with every other. */
async function rawAll(langs: string[], what: string, port: number): Promise<void> {
	const pairs = langs.flatMap((server) => langs.map((from) => [from, server]));
	await Promise.all(
		pairs.map(async ([from, server], i) => {
			const [a, b] = [`10.1.0.2:${port + i}`, `10.2.0.2:${port + i}`];
			const s = await start("server", server, ["raw-serve", "-listen", b, "-connect", a]);
			const began = performance.now();
			const r = await raw(from, ["raw", "-listen", a, "-connect", b, "-size", "1000000"]);
			const same = (from === "go-udx") === (server === "go-udx");
			say(r.ok === same, `raw ${from} -> ${server}, ${what}: ${r.ok ? `1 MB there and back in ${f((performance.now() - began) / 1000)} s` : `refused: ${r.text}`}`);
			await stop(s);
		}),
	);
}

async function noiseAll(what: string, port: number): Promise<void> {
	const servers = ["rust", "node"].flatMap((lang) => ["classic", "pq"].map((profile) => ({ lang, profile })));
	await Promise.all(
		servers.map(({ lang, profile }, i) => {
			const at = `10.2.0.2:${port + i}`;
			return withServer(
				lang,
				profile,
				async () => {
					await Promise.all(
						["rust", "node"].map(async (from) => {
							const run = (t: string) => client(from, `-transport ${t} -profile ${profile} -bench echo -parallel 8 -seconds 2 -size 3000`, at).then((r) => `${t} ${r.count} (longest ${f(r.max)} ms)`);
							const line = [await run("tcp"), await run("udx"), await run("udx1")];
							say(true, `noise ${from} -> ${lang} ${profile}, ${what}: echoes ${line.join(", ")}`);
						}),
					);
				},
				at,
			);
		}),
	);
}

/** Memory of a program in MB. */
const memory = (p: ChildProcess) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p.pid}/status`, "utf8"))![1]) / 1024;
const stranger = (args: string[]) => new Promise<void>((r) => spawn("ip", ["netns", "exec", "stranger", "node", "--no-warnings", join(import.meta.dirname, "node", "stranger.ts"), ...args], { stdio: "inherit" }).once("close", () => r()));

/** Forged packets from another address, while a connection is open. */
async function strangers(): Promise<void> {
	const cases = ["rust", "node"].flatMap((lang) => ["destroy, wrong numbers", "destroy, right number", "flood, right number"].map((what) => ({ lang, what })));
	await Promise.all(
		cases.map(async ({ lang, what }, i) => {
			const at = `10.2.0.2:${4300 + i}`;
			const s = await start("server", lang, ["serve", "-listen", at]);
			const h = await hold(lang, at, 6);
			const before = memory(s);
			const [kind, which] = what.split(", ");
			const packets = kind === "flood" ? "100000" : "1000";
			await stranger([kind, `10.2.0.2:${5300 + i}`, String(which === "right number" ? h.numbers.server : 0), packets]);
			await sleep(300);
			const after = memory(s);
			const r = await h.result;
			console.log(`     stranger -> ${lang}, ${what}: the connection ${r.ok ? "goes on" : `breaks: ${r.text}`}${kind === "flood" ? `; ${packets} packets (120 MB) take ${f(after - before, 0)} MB` : ""}`);
			await stop(s);
		}),
	);
}

/** Memory of a server for each open connection; the clients are always the ones in Rust. */
async function connectionMemory(): Promise<void> {
	await Promise.all(
		JOBS.map(async ([lang, t], i) => {
			const at = `10.2.0.2:${4400 + i}`;
			const s = await start("server", lang, ["serve", "-listen", at]);
			await (await hold("rust", at, 1, t)).result; // what is only needed once
			const before = memory(s);
			const all = await Promise.all(Array.from({ length: 20 }, () => hold("rust", at, 4, t)));
			await sleep(2500);
			console.log(`     memory ${lang} ${t}: ${f(((memory(s) - before) * 1024) / 20, 0)} KB for each open connection`);
			await Promise.all(all.map((h) => h.result));
			await stop(s);
		}),
	);
}

/** Bytes with the headers of IP, time up to the first answer. */
async function connects(): Promise<void> {
	const all = JOBS.flatMap(([lang, t]) => ["classic", "pq"].map((profile) => ({ lang, t, profile, line: [] as string[] })));
	condition(0, "0");
	for (const c of all)
		await withServer(c.lang, c.profile, async () => {
			const before = bytes();
			const r = await client(c.lang, `-bench connect -n 20 -transport ${c.t} -profile ${c.profile}`);
			c.line.push(`${Math.round((bytes() - before) / 20)} bytes`, `${f(r.p50)} ms at 0 ms`);
		});
	for (const rtt of [20, 100]) {
		condition(rtt / 2, "0");
		await Promise.all(
			all.map((c, i) => {
				const at = `10.2.0.2:${4500 + i}`; // BBR makes no difference here
				return withServer(c.lang, c.profile, async () => void c.line.push(`${f((await client(c.lang, `-bench connect -n 10 -transport ${c.t} -profile ${c.profile}`, at)).p50)} ms at ${rtt} ms`), at);
			}),
		);
	}
	for (const c of all) console.log(`     connect ${c.lang} ${c.profile} ${c.t}: ${c.line.join(", ")}`);
}

async function check(): Promise<void> {
	await rawAll(["rust", "node", "go-udx"], "no loss", 6000);
	await noiseAll("no loss", 4100);
	await strangers();
	await connectionMemory();
	condition(10, "5");
	await Promise.all([rawAll(["rust", "node"], "5 % loss", 6100), noiseAll("5 % loss", 4200)]);
	await connects();
}

type Run = (args: string) => ReturnType<typeof client>;

async function lossy(): Promise<void> {
	condition(10, loss);
	const lines = JOBS.map(() => [] as string[]);
	const on = (i: number, group: number, run: (run: Run) => Promise<void>) => {
		const [lang, t] = JOBS[i];
		const at = `10.2.0.2:${4100 + 10 * group + i}`;
		return withServer(lang, "pq", () => run((a) => repeat(lang, `-transport ${t} ${a}`, at)), at, "server", bbr(t));
	};
	const calls = (i: number) =>
		on(i, 0, async (run) => {
			const one = await run("-bench echo -seconds 6");
			const rate = await run("-bench rate -n 200 -seconds 6 -size 500");
			const items = await run("-bench items -n 600");
			lines[i].push(`one call p50 ${f(one.p50)} p99 ${f(one.p99)}`, `200 calls/s p50 ${f(rate.p50)} p95 ${f(rate.p95)} p99 ${f(rate.p99)}`, `items p50 ${f(items.p50)} p99 ${f(items.p99)}`);
			if (JOBS[i][1] !== "udx") return; // QUIC with datagrams: world.ts
			const fast = await run("-bench items -n 600 -fast");
			lines[i].push(`as datagrams p50 ${f(fast.p50)} p99 ${f(fast.p99)}, lost ${fast.lost} of 600`);
		});
	const data = (i: number, seconds: number) =>
		on(i, 1, async (run) => {
			const many = await run(`-bench echo -seconds ${seconds} -parallel 64 -size 1000`);
			const [d1, d8] = [await run(`-bench down -seconds ${seconds}`), await run(`-bench down -seconds ${seconds} -parallel 8`)];
			lines[i].push(`64 calls p50 ${f(many.p50)} p99 ${f(many.p99)} (${Math.round(many.perSecond)}/s)`, `data 1 stream ${f(d1.mbit)} Mbit/s, 8 streams ${f(d8.mbit)}`);
		});
	const all = JOBS.map((_, i) => i);
	if (loss === "0") {
		await Promise.all(all.map(calls));
		// these use the processor: one after another, only the two languages at the same time
		await Promise.all(["rust", "node"].map(async (lang) => {
			for (const i of all) if (JOBS[i][0] === lang) await data(i, 2);
		}));
	} else await Promise.all(all.flatMap((i) => [calls(i), data(i, 6)]));
	JOBS.forEach(([lang, t], i) => console.log(`loss ${loss} % ${lang} ${t}: ${lines[i].toSorted().join("; ")}`));
}

async function speed(): Promise<void> {
	for (const dev of ["client", "server"]) ip(`netns exec router tc qdisc del dev ${dev} root`);
	console.log(`load of the computer before: ${readFileSync("/proc/loadavg", "utf8").split(" ")[0]}`);
	for (const [where, ns] of [["lo", "server"], ["1500 bytes", "client"]])
		for (const [lang, t] of JOBS)
			await withServer(lang, "pq", async () => {
				const run = (a: string) => repeat(lang, `-transport ${t} ${a} -seconds 0.5`, undefined, ns);
				const [one, many, d1, d8] = [await run("-bench echo"), await run("-bench echo -parallel 64"), await run("-bench down"), await run("-bench down -parallel 8")];
				console.log(`speed ${where} ${lang} ${t}: one call p50 ${f(one.p50, 3)} ms; 64 calls ${Math.round(many.perSecond)}/s; data 1 stream ${Math.round(d1.mbit)} Mbit/s, 8 streams ${Math.round(d8.mbit)}`);
			}, undefined, undefined, bbr(t));
}

await main({ check, loss: lossy, speed }[part]!, `${part} ${loss}`);
