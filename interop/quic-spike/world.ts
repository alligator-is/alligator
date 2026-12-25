/** The inside of run.ts: network, programs and measurements, in a container without a network. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";

const [part = "check", loss = "0"] = process.argv.slice(2);
const LANGS = ["go", "rust"];
const TRANSPORTS = ["tcp", "quic", "quic2"];
type Result = Record<string, number>;

const ip = (cmd: string) => execFileSync("ip", cmd.split(" "), { stdio: "pipe" });
const inNs = (ns: string, cmd: string) => ip(`netns exec ${ns} ${cmd}`);

/** client 10.1.0.2 – router – server 10.2.0.2 */
function network(): void {
	for (const ns of ["client", "router", "server"]) {
		ip(`netns add ${ns}`);
		ip(`-n ${ns} link set lo up`);
	}
	for (const [ns, net] of [["client", "10.1.0"], ["server", "10.2.0"]]) {
		ip(`link add ${ns} netns ${ns} type veth peer name ${ns} netns router`);
		// one packet at a time: the kernel takes larger ones apart before this link
		for (const side of [ns, "router"]) ip(`-n ${side} link set ${ns} gso_max_segs 1`);
		ip(`-n ${ns} addr add ${net}.2/24 dev ${ns}`);
		ip(`-n router addr add ${net}.1/24 dev ${ns}`);
		ip(`-n ${ns} link set ${ns} up`);
		ip(`-n router link set ${ns} up`);
		ip(`-n ${ns} route add default via ${net}.1`);
	}
	inNs("router", "sysctl -qw net.ipv4.ip_forward=1");
}

/** Delay and loss each way, at both exits of the router. */
function condition(delayMs: number, percent: string): void {
	for (const dev of ["client", "server"]) inNs("router", `tc qdisc replace dev ${dev} root netem limit 100000 delay ${delayMs}ms loss ${percent}%`);
}

/** Bytes on the link of the client so far, both directions, with the headers of IP. */
function bytes(): number {
	const line = String(inNs("client", "cat /proc/net/dev")).split("\n").find((l) => l.trim().startsWith("client:"))!;
	const n = line.split(":")[1].trim().split(/\s+/).map(Number);
	return n[0] + n[8] - 14 * (n[1] + n[9]); // without Ethernet
}

const env = (lang: string) => ({ ...process.env, LD_PRELOAD: lang === "rust" ? "/usr/lib/libmimalloc.so" : "", QUIC_GO_DISABLE_RECEIVE_BUFFER_WARNING: "true" });
/** A program in a namespace, as an ordinary user: root could take larger buffers than usual. */
const program = (ns: string, lang: string, args: string[]) => ["netns", "exec", ns, "setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", `/work/spike-${lang}`, ...args];
const running = new Set<ChildProcess>();

/** Starts a program that listens, and waits for its line. */
function start(ns: string, lang: string, args: string[]): Promise<ChildProcess> {
	const p = spawn("ip", program(ns, lang, args), { stdio: ["ignore", "pipe", "inherit"], env: env(lang) });
	running.add(p);
	return new Promise((resolve, reject) => {
		p.stdout!.once("data", () => resolve(p));
		p.once("exit", () => reject(new Error(`${lang} ${args[0]} ended`)));
	});
}

function stop(p: ChildProcess): Promise<void> {
	running.delete(p);
	return new Promise((r) => {
		p.removeAllListeners("exit");
		p.once("exit", () => r());
		p.kill("SIGKILL");
	});
}

function client(lang: string, args: string, to = "10.2.0.2:4100", ns = "client"): Promise<Result> {
	const p = spawn("ip", program(ns, lang, ["client", "-connect", to, ...args.split(" ")]), { env: env(lang) });
	let out = "";
	let err = "";
	p.stdout.on("data", (d) => (out += d));
	p.stderr.on("data", (d) => (err += d));
	return new Promise((resolve, reject) => p.once("close", (c) => (c === 0 ? resolve(JSON.parse(out)) : reject(new Error(err.trim() || `exit ${c}`)))));
}

async function withServer(lang: string, profile: string, run: () => Promise<void>, addr = "10.2.0.2:4100", ns = "server"): Promise<void> {
	const p = await start(ns, lang, ["serve", "-listen", addr, "-profile", profile]);
	try {
		await run();
	} finally {
		await stop(p);
	}
}

const f = (n: number, digits = 1) => n.toFixed(digits);
let failed = 0;
function say(ok: boolean, text: string): void {
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
}
/** The attempt has to fail; gives the reason. */
const refused = (r: Promise<Result>) => r.then(() => "", (e: Error) => e.message.split("\n").join(" ").slice(0, 90));

async function check(): Promise<void> {
	condition(0, "0");
	for (const server of LANGS)
		for (const profile of ["classic", "pq"])
			await withServer(server, profile, async () => {
				for (const lang of LANGS) {
					const all: string[] = [];
					for (const t of TRANSPORTS) {
						const r = await client(lang, `-transport ${t} -profile ${profile} -bench echo -parallel 8 -seconds 0.3 -size 3000`);
						all.push(`${t} ${r.count}`);
					}
					say(true, `${lang} -> ${server} ${profile}: echoes ${all.join(", ")}`);
				}
			});
	for (const server of LANGS)
		await withServer(server, "pq", async () => {
			for (const lang of LANGS) {
				const group = await refused(client(lang, "-groups x25519"));
				say(group !== "", `${lang} -> ${server} pq, client with X25519 only is refused: ${group}`);
				const other = await refused(client(lang, "-profile classic"));
				say(other !== "", `${lang} -> ${server} pq, client with classic is refused: ${other}`);
			}
			const m = await start("server", "go", ["mitm", "-listen", "10.2.0.2:4200", "-connect", "10.2.0.2:4100"]);
			for (const lang of LANGS) {
				const r = await refused(client(lang, "", "10.2.0.2:4200"));
				say(r !== "", `${lang} -> somebody in the middle -> ${server}: ${r}`);
			}
			await stop(m);
		});
	for (const server of LANGS)
		await withServer(server, "pq", async () => {
			const d = await client("go", "-bench dht");
			say(d.masked >= 198 && d.today < 80, `port of ${server} shared with the DHT: ${d.today} of ${d.sent} packets with a random nonce arrive, ${d.masked} with the two bits 0; ${d.echo} echoes meanwhile`);
			condition(10, "0");
			for (const lang of LANGS) {
				const m = await client(lang, "-bench move");
				say(Boolean(m.moved), `${lang} -> ${server}, new local port in an open connection: longest echo ${f(m.max)} ms (median ${f(m.p50)})`);
			}
			condition(0, "0");
		});
	// connections: bytes with the headers of IP, time up to the first answer
	for (const lang of LANGS)
		for (const profile of ["classic", "pq"])
			await withServer(lang, profile, async () => {
				for (const t of ["tcp", "quic"]) {
					const line: string[] = [];
					for (const rtt of [0, 20, 100]) {
						condition(rtt / 2, "0");
						const [n, before] = [rtt ? 10 : 30, bytes()];
						const r = await client(lang, `-bench connect -n ${n} -transport ${t} -profile ${profile}`);
						if (!rtt) line.push(`${Math.round((bytes() - before) / n)} bytes`);
						line.push(`${f(r.p50)} ms at ${rtt} ms`);
					}
					console.log(`     connect ${lang} ${profile} ${t}: ${line.join(", ")}`);
				}
			});
}

const median = (a: number[]) => a.toSorted((x, y) => x - y)[Math.floor(a.length / 2)];

/** Three runs, the median of each value. */
async function repeat(lang: string, args: string, to?: string, ns?: string): Promise<Result> {
	const all: Result[] = [];
	for (let i = 0; i < 3; i++) all.push(await client(lang, args, to, ns));
	return Object.fromEntries(Object.keys(all[0]).map((k) => [k, median(all.map((r) => r[k]))]));
}

async function lossy(): Promise<void> {
	condition(10, loss);
	const jobs = LANGS.flatMap((lang) => TRANSPORTS.map((t) => ({ lang, t, line: [] as string[] })));
	const each = (job: (typeof jobs)[number], i: number, run: (run: (a: string) => Promise<Result>) => Promise<void>) => {
		const to = `10.2.0.2:${4100 + i}`;
		return withServer(job.lang, "pq", () => run((a) => repeat(job.lang, `-transport ${job.t} ${a}`, to)), to);
	};
	// a server for each language and transport: they hardly use the processor and run at the same time
	await Promise.all(
		jobs.map((job, i) =>
			each(job, i, async (run) => {
				const one = await run("-bench echo -seconds 6");
				const many = await run("-bench echo -seconds 6 -parallel 64 -size 1000");
				const rate = await run("-bench rate -n 200 -seconds 6 -size 500");
				job.line.push(`one call p50 ${f(one.p50)} p99 ${f(one.p99)}`, `200 calls/s p50 ${f(rate.p50)} p95 ${f(rate.p95)} p99 ${f(rate.p99)}`, `64 calls p50 ${f(many.p50)} p99 ${f(many.p99)} (${Math.round(many.perSecond)}/s)`);
				if (job.t === "quic2") return;
				const items = await run("-bench items -n 600");
				job.line.push(`items p50 ${f(items.p50)} p99 ${f(items.p99)} max ${f(items.max)}`);
				if (job.t === "tcp") return;
				const fast = await run("-bench items -n 600 -fast");
				job.line.push(`as datagrams p50 ${f(fast.p50)} p99 ${f(fast.p99)} max ${f(fast.max)}, lost ${fast.lost} of 600`);
			}),
		),
	);
	const data = (job: (typeof jobs)[number], i: number, seconds: number) =>
		each(job, i, async (run) => {
			const [d1, d8] = [await run(`-bench down -seconds ${seconds}`), await run(`-bench down -seconds ${seconds} -parallel 8`)];
			job.line.push(`data 1 stream ${f(d1.mbit)} Mbit/s, 8 streams ${f(d8.mbit)}`);
			if (loss !== "0" || job.t !== "quic") return;
			const wide = await run(`-bench down -seconds ${seconds} -window 4`);
			job.line.push(`1 stream with a window of 4 MiB ${f(wide.mbit)}`);
		});
	// without loss the data does use the processor: one after another
	if (loss === "0") for (const [i, job] of jobs.entries()) await data(job, i, 2);
	else await Promise.all(jobs.map((job, i) => data(job, i, 6)));
	for (const { lang, t, line } of jobs) console.log(`loss ${loss} % ${lang} ${t}: ${line.join("; ")}`);
}

async function speed(): Promise<void> {
	inNs("router", "tc qdisc del dev client root");
	inNs("router", "tc qdisc del dev server root");
	const load = readFileSync("/proc/loadavg", "utf8").split(" ")[0];
	console.log(`load of the computer before: ${load}`);
	// once in the same namespace (lo, large packets) and once over the router (1500 bytes)
	for (const [where, ns] of [["lo", "server"], ["1500 bytes", "client"]])
		for (const lang of LANGS)
			await withServer(lang, "pq", async () => {
				for (const t of TRANSPORTS) {
					const run = (a: string) => repeat(lang, `-transport ${t} ${a} -seconds 1`, undefined, ns);
					const [one, many, d1, d8] = [await run("-bench echo"), await run("-bench echo -parallel 64"), await run("-bench down"), await run("-bench down -parallel 8")];
					console.log(`speed ${where} ${lang} ${t}: one call p50 ${f(one.p50, 3)} ms; 64 calls ${Math.round(many.perSecond)}/s; data 1 stream ${Math.round(d1.mbit)} Mbit/s, 8 streams ${Math.round(d8.mbit)}`);
				}
			});
}

try {
	network();
	condition(0, "0");
	await { check, loss: lossy, speed }[part]!();
} catch (e) {
	console.log(`FAIL ${part} ${loss}: ${(e as Error).message}`);
	failed++;
}
for (const p of running) p.kill("SIGKILL");
process.exit(failed ? 1 : 0);
