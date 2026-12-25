/**
 * The inside of run.ts for a protocol of our own (PLANUNG QU5), next to TCP and UDX in Node.js and
 * TCP and QUIC in Rust: in a container without a network.
 */
import { execFile, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { bottleneck, BURSTS, bytes, bytesSent, client, condition, f, hold, ip, main, many, median, OVERTAKING, queue, repeat, rules, slightlyOvertaking, say, start, stop, weather, withServer } from "./net.ts";
import { chosen, isQuic } from "./jobs.ts";

const [part = "check", which = "0", only = ""] = process.argv.slice(2);
const JOBS = chosen(only);
const NODE = JOBS.filter(([lang, t]) => lang === "node" && t !== "udx");
const OWN = ["own", "ownc", "owne", "ownk0", "ownk1"];
/** A stream of QUIC gets 4 MB of window, as in the protocol of our own. */
const kind = (t: string) => `-transport ${t}${isQuic(t) ? " -window 4" : ""}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Arguments of the server for this transport. */
const more = (lang: string, t: string) => (isQuic(t) ? [...(t.startsWith("quiche") ? ["-quiche"] : t.startsWith("s2n") ? ["-s2n"] : []), ...(t.endsWith("b") ? ["-bbr"] : [])] : lang === "node" && t !== "udx" ? ["-only", "own"] : []);

/** Memory of a program in MB. */
const memory = (p: ChildProcess) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p.pid}/status`, "utf8"))![1]) / 1024;
/** Processor time in seconds: of a running program, or of all that have ended here. */
function cpu(pid: number | "self"): number {
	const n = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ").map(Number);
	return (pid === "self" ? n[13] + n[14] : n[11] + n[12]) / 100;
}

// ---- check

async function calls(what: string, port: number): Promise<void> {
	await Promise.all(
		["classic", "pq"].map(async (profile, i) => {
			const at = `10.2.0.2:${port + i}`;
			await withServer("node", profile, async () => {
				for (const t of OWN) {
					const r = await client("node", `-transport ${t} -profile ${profile} -bench echo -parallel 8 -seconds 1.5 -size 3000`, at);
					say(r.count > 0, `${t} ${profile}, ${what}: ${r.count} echoes, longest ${f(r.max)} ms`);
				}
			}, at, "server", ["-only", "own"]);
		}),
	);
}

/** The client goes on from another port, and from another address. */
async function moves(): Promise<void> {
	ip("-n client addr add 10.1.0.3/24 dev client");
	await withServer("node", "pq", async () => {
		for (const [what, local] of [["port", "10.1.0.2"], ["address", "10.1.0.3"]]) {
			const r = await client("node", `-transport own -bench move -seconds 3 -local ${local}`);
			say(r.max < 1000, `another ${what} in an open connection: longest echo ${f(r.max)} ms (median ${f(r.p50)})`);
		}
	}, undefined, "server", ["-only", "own"]);
}

const run = promisify(execFile);
const stranger = async (args: string[]): Promise<{ sent: number; back: number }> => JSON.parse((await run("ip", ["netns", "exec", "stranger", "node", "--no-warnings", join(import.meta.dirname, "node", "own", "stranger.ts"), ...args])).stdout);

/** Packets of somebody else while a connection is open; the first round only warms up the program. */
async function strangers(): Promise<void> {
	await Promise.all(
		["forged", "repeated", "begin"].map(async (what, i) => {
			const at = `10.2.0.2:${4300 + i}`;
			const s = await start("server", "node", ["serve", "-listen", at, "-only", "own"]);
			const h = await hold("node", at, 25, "own");
			const given = { forged: h.numbers.cid!, repeated: h.numbers.packet!, begin: "-" }[what]!;
			const line: string[] = [];
			let grown = Infinity;
			for (let round = 0; round < 3; round++) {
				const before = memory(s);
				const r = await stranger([what, `10.2.0.2:${6300 + i}`, given, "100000"]);
				await sleep(300);
				grown = memory(s) - before;
				line.push(`${f(grown)} MB, ${r.back} bytes back for ${f(r.sent / 1e6, 0)} MB`);
			}
			const r = await h.result;
			say(r.ok, `stranger, ${what}: 100000 packets take ${line.join("; ")}; the connection ${r.ok ? "goes on" : `breaks: ${r.text}`}`);
			await stop(s);
		}),
	);
}

/** Memory of a server for each open connection, after it has cleaned up. */
async function connectionMemory(): Promise<void> {
	const clean = async (p: ChildProcess) => {
		for (let i = 0; i < 3; i++) {
			process.kill(p.pid!, "SIGUSR2");
			await sleep(150);
		}
		return memory(p);
	};
	await Promise.all(
		NODE.map(async ([lang, t], i) => {
			const at = `10.2.0.2:${4400 + i}`;
			const s = await start("server", lang, ["serve", "-listen", at, ...more(lang, t)]);
			await stop(await many(lang, at, 50, t)); // what is only needed once
			const before = await clean(s);
			const c = await many(lang, at, 200, t);
			console.log(`     memory ${lang} ${t}: ${f(((await clean(s)) - before) * 1024 / 200, 0)} KB for each open connection`);
			await stop(c);
			await stop(s);
		}),
	);
}

/** Bytes with the headers of IP, time up to the first answer. */
async function connects(): Promise<void> {
	const all = NODE.flatMap(([lang, t]) => ["classic", "pq"].map((profile) => ({ lang, t, profile, line: [] as string[] })));
	condition(0, "0");
	for (const c of all)
		await withServer(c.lang, c.profile, async () => {
			const before = bytes();
			const r = await client(c.lang, `-bench connect -n 20 -transport ${c.t} -profile ${c.profile}`);
			c.line.push(`${Math.round((bytes() - before) / 20)} bytes`, `${f(r.p50)} ms at 0 ms`);
		}, undefined, "server", more(c.lang, c.t));
	for (const [delay, percent] of [[10, "0"], [10, "5"]] as const) {
		condition(delay, percent);
		await Promise.all(
			all.map((c, i) => {
				const at = `10.2.0.2:${4500 + i}`;
				return withServer(c.lang, c.profile, async () => {
					const r = await client(c.lang, `-bench connect -n 40 -transport ${c.t} -profile ${c.profile}`, at);
					c.line.push(`${f(r.p50)} ms (p95 ${f(r.p95)}) at 20 ms and ${percent} % loss`);
				}, at, "server", more(c.lang, c.t));
			}),
		);
	}
	for (const c of all) console.log(`     connect ${c.lang} ${c.profile} ${c.t}: ${c.line.join(", ")}`);
}

async function check(): Promise<void> {
	await calls("no loss", 4100);
	await strangers();
	await connectionMemory();
	condition(10, "5");
	await calls("5 % loss", 4200);
	rules(10, BURSTS);
	await calls("loss in bursts", 4210);
	rules(10, OVERTAKING);
	await calls("packets overtake", 4220);
	condition(10, "0");
	await moves();
	await connects();
}

// ---- calls and data at 20 ms round trip

type Run = (args: string) => ReturnType<typeof client>;

async function lossy(): Promise<void> {
	const set = () => (which === "bursts" ? rules(10, BURSTS) : which === "overtaking" ? rules(10, OVERTAKING) : which === "slightly" ? slightlyOvertaking() : condition(10, which));
	set();
	const lines = JOBS.map(() => [] as string[]);
	const on = (i: number, group: number, go: (run: Run) => Promise<void>) => {
		const [lang, t] = JOBS[i];
		const at = `10.2.0.2:${4100 + 20 * group + i}`;
		const run: Run = async (a) => {
			for (let left = 2; ; left--)
				try {
					return await repeat(lang, `${kind(t)} ${a}`, at);
				} catch (e) {
					// in a burst that lasts until ten packets are lost, a quiet connection may never begin
					console.log(`HANGS ${which} ${(e as Error).message}`);
					if (!left || t === "udx") return { p50: NaN, p95: NaN, p99: NaN, max: NaN, perSecond: NaN, mbit: NaN, count: NaN };
				}
		};
		return withServer(lang, "pq", () => go(run), at, "server", more(lang, t));
	};
	const small = (i: number) =>
		on(i, 0, async (run) => {
			const one = await run("-bench echo -seconds 5");
			const rate = await run("-bench rate -n 200 -seconds 5 -size 500");
			lines[i].push(`a one call p50 ${f(one.p50)} p99 ${f(one.p99)} max ${f(one.max)}`, `b 200 calls/s p50 ${f(rate.p50)} p95 ${f(rate.p95)} p99 ${f(rate.p99)} max ${f(rate.max)}`);
		});
	const large = (i: number, seconds: number) =>
		on(i, 1, async (run) => {
			const many = await run(`-bench echo -seconds ${seconds} -parallel 64 -size 1000`);
			const [d1, d8] = [await run(`-bench down -seconds ${seconds}`), await run(`-bench down -seconds ${seconds} -parallel 8`)];
			lines[i].push(`c 64 calls p50 ${f(many.p50)} p99 ${f(many.p99)} max ${f(many.max)} (${Math.round(many.perSecond)}/s)`, `d data 1 stream ${f(d1.mbit)} Mbit/s, 8 streams ${f(d8.mbit)}`);
		});
	const all = JOBS.map((_, i) => i);
	await Promise.all(all.map(small));
	// these use the processor: with more at the same time the programs stand still for seconds
	const busy = which === "0" || which === "overtaking" || which === "slightly";
	for (let i = 0; i < all.length; i += busy ? 1 : 2) await Promise.all(all.slice(i, i + (busy ? 1 : 2)).map((j) => large(j, busy ? 2 : 3)));
	// one after another: what is sent for 64 calls at the same time, and for data
	for (const i of all) await on(i, 2, async () => void lines[i].push(`e ${await sentFor(i, 3)}`));
	JOBS.forEach(([lang, t], i) => console.log(`${which} ${lang} ${t}: ${lines[i].toSorted().map((x) => x.slice(2)).join("; ")}`));
}

/** Bytes sent for each byte that the program gets, with all headers, acknowledgments and repetitions. */
async function sentFor(i: number, seconds: number): Promise<string> {
	const [lang, t] = JOBS[i];
	const go = async (a: string, used: (r: Awaited<ReturnType<typeof client>>) => number) => {
		const before = bytesSent();
		const r = await client(lang, `${kind(t)} -profile pq -seconds ${seconds} ${a}`, `10.2.0.2:${4140 + i}`).catch((e: Error) => console.log(`HANGS ${which} ${e.message}`));
		if (!r) return NaN;
		return (bytesSent() - before) / used(r);
	};
	const small = await go("-bench echo -parallel 64 -size 1000", (r) => r.count * 2000);
	const data = await go("-bench down", (r) => r.bytes);
	return `sent for each byte: calls ${f(small, 2)}, data ${f(data, 2)}`;
}

/** Something like a wireless network, see `weather`; every kind of connection in a container of its own. */
async function wlan(): Promise<void> {
	const [[lang, t]] = JOBS;
	const line: string[] = [];
	const end = weather();
	await withServer(lang, "pq", async () => {
		const go = async (what: string, a: string, used: (r: Awaited<ReturnType<typeof client>>) => number) => {
			const before = bytesSent();
			const r = await client(lang, `${kind(t)} -profile pq -seconds 16 ${a}`);
			line.push(`${what} ${r.mbit ? `${f(r.mbit)} Mbit/s` : `p50 ${f(r.p50)} p99 ${f(r.p99)} max ${f(r.max)}`} (sent ${f((bytesSent() - before) / used(r), 2)} for each byte)`);
		};
		await go("one call", "-bench echo", (r) => r.count * 400);
		await go("200 calls/s", "-bench rate -n 200 -size 500", (r) => r.count * 1000);
		await go("64 calls", "-bench echo -parallel 64 -size 1000", (r) => r.count * 2000);
		await go("data 1 stream", "-bench down", (r) => r.bytes);
	}, undefined, "server", more(lang, t));
	end();
	console.log(`wlan ${lang} ${t}: ${line.join("; ")}`);
}

// ---- without delay and loss, and the processor time

async function speed(): Promise<void> {
	console.log(`load of the computer before: ${readFileSync("/proc/loadavg", "utf8").split(" ")[0]}`);
	for (const dev of ["client", "server"]) ip(`netns exec router tc qdisc del dev ${dev} root`);
	for (const [where, ns] of [["lo", "server"], ["1500 bytes", "client"], ["1500 bytes, 20 ms", "client"]]) {
		if (where.includes("20 ms")) condition(10, "0");
		for (const [lang, t] of JOBS) {
			const p = await start("server", lang, ["serve", "-listen", "10.2.0.2:4100", "-profile", "pq", ...more(lang, t)]);
			const go = (a: string) => client(lang, `${kind(t)} -profile pq ${a}`, undefined, ns);
			const line: string[] = [];
			if (!where.includes("20 ms")) {
				const [one, many] = [await repeat(lang, `${kind(t)} -bench echo -seconds 0.5`, undefined, ns), await repeat(lang, `${kind(t)} -bench echo -parallel 64 -seconds 0.5`, undefined, ns)];
				line.push(`one call p50 ${f(one.p50, 3)} ms`, `64 calls ${Math.round(many.perSecond)}/s`);
			}
			await go("-bench down -seconds 1"); // warm
			const runs: Array<[mbit: number, sender: number, receiver: number]> = [];
			const idle = median(await each(3, async () => {
				const before = cpu("self");
				await go("-bench echo -seconds 0.01");
				return cpu("self") - before;
			}));
			for (let i = 0; i < 3; i++) {
				const [s0, c0] = [cpu(p.pid!), cpu("self")];
				const r = await go("-bench down -seconds 2");
				const gb = r.bytes / 1e9;
				runs.push([r.mbit, (cpu(p.pid!) - s0) / gb, (cpu("self") - c0 - idle) / gb]);
			}
			const [mbit, sender, receiver] = [0, 1, 2].map((k) => median(runs.map((r) => r[k])));
			line.push(`1 stream ${Math.round(mbit)} Mbit/s, processor ${f(sender, 2)} + ${f(receiver, 2)} s for each GB`);
			console.log(`speed ${where} ${lang} ${t}: ${line.join("; ")}`);
			await stop(p);
		}
	}
}

async function each<T>(n: number, make: () => Promise<T>): Promise<T[]> {
	const all: T[] = [];
	for (let i = 0; i < n; i++) all.push(await make());
	return all;
}

// ---- a full line: 50 Mbit/s, 20 ms

const MBIT = 50;
/** `long`: the large buffer once more, for a minute. */
const SECONDS = which === "long" ? 60 : 20;
/** Half a round trip and ten of them. */
const BUFFERS: Record<string, number> = { small: 62_500, large: 1_250_000, long: 1_250_000 };

async function full(): Promise<void> {
	const [[lang, t]] = JOBS;
	bottleneck(MBIT, BUFFERS[which], 20);
	const at = (i: number) => `10.2.0.2:${4100 + i}`;
	const servers = [await start("server", lang, ["serve", "-listen", at(0), "-profile", "pq", ...more(lang, t)]), await start("server", "node", ["serve", "-listen", at(1), "-profile", "pq", "-only", "own"])];
	/** Data for some seconds from each of these at the same time. */
	const flows = async (what: string, all: Array<[string, string, number]>) => {
		const [before, bytesBefore] = [queue(), bytesSent()];
		const waiting: number[] = [];
		const timer = setInterval(() => waiting.push((queue().backlog * 8) / MBIT / 1000), 50);
		const got = await Promise.all(all.map(([l, x, i]) => client(l, `${kind(x)} -profile pq -bench down -seconds ${SECONDS}`, at(i))));
		clearInterval(timer);
		const after = queue();
		waiting.sort((a, b) => a - b);
		const lost = (after.drops - before.drops) / (after.drops - before.drops + after.packets - before.packets);
		console.log(`full ${which} ${lang} ${t}, ${what}: ${got.map((r) => f(r.mbit)).join(" + ")} Mbit/s; waiting ${f(waiting[waiting.length >> 1], 0)} ms, p95 ${f(waiting[Math.floor(waiting.length * 0.95)], 0)} ms; lost ${f(lost * 100, 2)} %; sent ${f((bytesSent() - bytesBefore) / got.reduce((n, r) => n + r.bytes, 0), 2)} for each byte`);
	};
	if (which !== "long") await flows("alone", [[lang, t, 0]]);
	await flows("next to TCP", [[lang, t, 0], ["node", "tcp", 1]]);
	if (which !== "long") await flows("two of them", [[lang, t, 0], [lang, t, 0]]);
	for (const s of servers) await stop(s);
}

await main({ check, loss: lossy, wlan, speed, full }[part]!, `${part} ${which}`);
