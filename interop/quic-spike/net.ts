/** What world.ts, udx-world.ts and own-world.ts share: the network of the trial and the programs in it. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

export type Result = Record<string, number>;

export const ip = (cmd: string) => execFileSync("ip", cmd.split(" "), { stdio: "pipe" });
export const inNs = (ns: string, cmd: string) => ip(`netns exec ${ns} ${cmd}`);

/** client 10.1.0.2 – router – server 10.2.0.2; a stranger at 10.3.0.2 sees nothing of the two */
export function network(): void {
	for (const ns of ["client", "router", "server", "stranger"]) {
		ip(`netns add ${ns}`);
		ip(`-n ${ns} link set lo up`);
	}
	for (const [ns, net] of [["client", "10.1.0"], ["server", "10.2.0"], ["stranger", "10.3.0"]]) {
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
export function condition(delayMs: number, percent: string): void {
	for (const dev of ["client", "server"]) inNs("router", `tc qdisc replace dev ${dev} root netem limit 100000 delay ${delayMs}ms loss ${percent}%`);
}

/** Loses packets in bursts: on average 10 in a row, 1 % of all (the model of Gilbert). */
export const BURSTS = "loss gemodel 0.1% 10%";
/**
 * One packet in 20 does not wait for the delay and overtakes all that are on their way. One that does so
 * both ways is back a hundred times faster than the others, which no real line can do.
 */
export const OVERTAKING = "reorder 5%";

/** As `condition`, with other rules of netem. */
export function rules(delayMs: number, more: string): void {
	for (const dev of ["client", "server"]) inNs("router", `tc qdisc replace dev ${dev} root netem limit 100000 delay ${delayMs}ms ${more}`);
}

/** One packet in 20 is 3 ms faster than the others: 7 of the 10 ms are waited for before the router. */
export function slightlyOvertaking(): void {
	for (const side of ["client", "server"]) {
		inNs(side, `tc qdisc replace dev ${side} root netem limit 100000 delay 7ms`);
		inNs("router", `tc qdisc replace dev ${side} root netem limit 100000 delay 3ms ${OVERTAKING}`);
	}
}

/** A slowest link towards the client: rate and buffer there, the whole round trip on the way back. */
export function bottleneck(mbit: number, bufferBytes: number, rttMs: number): void {
	for (const dev of ["client", "server"]) inNs("router", `tc qdisc del dev ${dev} root`);
	inNs("router", `tc qdisc add dev client root tbf rate ${mbit}mbit burst 4000 limit ${bufferBytes}`);
	inNs("router", `tc qdisc add dev server root netem limit 100000 delay ${rttMs}ms`);
}

/**
 * A network that changes like a wireless one, the same for everybody: every 50 ms another delay for
 * each way (mostly 5 to 12 ms, one time in ten 20 to 50), nothing overtakes, losses in bursts, and
 * every 4 s nothing gets through for 300 ms. 100 Mbit/s. Gives the function that ends it.
 */
export function weather(): () => void {
	let [seed, step] = [7, 0];
	const chance = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
	const tc = spawn("ip", ["netns", "exec", "router", "tc", "-batch", "-"], { stdio: ["pipe", "ignore", "inherit"] });
	const next = () => {
		const out = step++ % 80 >= 74;
		for (const dev of ["client", "server"]) {
			const delay = chance() < 0.1 ? 20 + 30 * chance() : 5 + 7 * chance();
			// with a rate netem keeps the order
			tc.stdin.write(`qdisc replace dev ${dev} root netem limit 1000 delay ${delay.toFixed(1)}ms rate 100mbit ${out ? "loss 100%" : BURSTS}\n`);
		}
	};
	next();
	const timer = setInterval(next, 50);
	return () => {
		clearInterval(timer);
		tc.stdin.end();
	};
}

/** What waits at the slowest link, and what it has carried and thrown away so far. */
export function queue(): { backlog: number; packets: number; drops: number } {
	const [q] = JSON.parse(String(inNs("router", "tc -s -j qdisc show dev client")));
	return { backlog: q.backlog, packets: q.packets, drops: q.drops };
}

/** Bytes on the link of the client (or the server) so far, with the headers of IP: received and sent. */
function traffic(ns: string): [received: number, sent: number] {
	const line = String(inNs(ns, "cat /proc/net/dev")).split("\n").find((l) => l.trim().startsWith(`${ns}:`))!;
	const n = line.split(":")[1].trim().split(/\s+/).map(Number);
	return [n[0] - 14 * n[1], n[8] - 14 * n[9]]; // without Ethernet
}
export const bytes = () => traffic("client")[0] + traffic("client")[1];
/** What client and server have sent so far, before anything was lost. */
export const bytesSent = () => traffic("client")[1] + traffic("server")[1];

const env = { ...process.env, QUIC_GO_DISABLE_RECEIVE_BUFFER_WARNING: "true" };
const COMMAND: Record<string, string[]> = {
	go: ["/work/spike-go"],
	"go-udx": ["/work/spike-go-udx"],
	rust: ["env", `LD_PRELOAD=${process.env.MIMALLOC}`, "/work/spike-rust"],
	node: ["node", "--no-warnings", "--expose-gc", join(import.meta.dirname, "node", "main.ts")],
};
/** A program in a namespace, as an ordinary user: root could take larger buffers than usual. */
const program = (ns: string, lang: string, args: string[]) => ["netns", "exec", ns, "setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", ...COMMAND[lang], ...args];
const running = new Set<ChildProcess>();

/** Starts a program that listens, and waits for its line. */
export function start(ns: string, lang: string, args: string[]): Promise<ChildProcess> {
	const p = spawn("ip", program(ns, lang, args), { stdio: ["ignore", "pipe", "inherit"], env });
	running.add(p);
	return new Promise((resolve, reject) => {
		p.stdout!.once("data", () => resolve(p));
		p.once("exit", () => reject(new Error(`${lang} ${args[0]} ended`)));
	});
}

export function stop(p: ChildProcess): Promise<void> {
	running.delete(p);
	if (p.exitCode !== null || p.signalCode) return Promise.resolve(); // ended by itself
	return new Promise((r) => {
		p.removeAllListeners("exit");
		p.once("exit", () => r());
		p.kill("SIGKILL");
	});
}

/** Opens n connections and gives the program, when they are open. */
export function many(lang: string, to: string, n: number, transport: string): Promise<ChildProcess> {
	const p = spawn("ip", program("client", lang, ["client", "-connect", to, "-transport", transport, "-bench", "many", "-n", String(n), "-seconds", "60"]), { stdio: ["ignore", "pipe", "inherit"], env });
	running.add(p);
	return new Promise((resolve, reject) => {
		p.stdout!.once("data", () => resolve(p));
		p.once("exit", () => reject(new Error("many ended")));
	});
}

export function client(lang: string, args: string, to = "10.2.0.2:4100", ns = "client"): Promise<Result> {
	const p = spawn("ip", program(ns, lang, ["client", "-connect", to, ...args.split(" ")]), { env });
	const timer = setTimeout(() => p.kill("SIGKILL"), 100_000); // it hangs
	return ended(p).then((r) => {
		clearTimeout(timer);
		if (!r.ok) throw new Error(`${r.text} (${lang} ${args} to ${to})`);
		return JSON.parse(r.text);
	});
}

/** How a program ends: its last line, or the error. */
type Ended = { ok: boolean; text: string };

function ended(p: ChildProcess): Promise<Ended> {
	let out = "";
	let err = "";
	p.stdout!.on("data", (d) => (out += d));
	p.stderr!.on("data", (d) => (err += d));
	p.once("close", () => err.includes("STOOD STILL") && console.error(err.trim()));
	return new Promise((resolve) => p.once("close", (c) => resolve(c === 0 ? { ok: true, text: out.trim().split("\n").at(-1)! } : { ok: false, text: (err.trim() || `exit ${c}`).split("\n").join(" ").slice(0, 300) })));
}

/** Any program of the trial with these arguments, on the side of the client. */
export const raw = (lang: string, args: string[]) => ended(spawn("ip", program("client", lang, args), { env }));

/** Opens a connection for some seconds, with an echo every 50 ms; over UDX and our own protocol it tells its numbers. */
export async function hold(lang: string, to: string, seconds: number, transport = "udx"): Promise<{ numbers: { client: number; server: number; cid?: string; packet?: string }; result: Promise<Ended> }> {
	const p = spawn("ip", program("client", lang, ["client", "-connect", to, "-transport", transport, "-bench", "hold", "-seconds", String(seconds)]), { env });
	const result = ended(p);
	if (transport !== "udx" && transport !== "own") return { numbers: { client: 0, server: 0 }, result };
	const line = await new Promise<string>((resolve, reject) => {
		p.stdout.once("data", (d) => resolve(String(d).split("\n")[0]));
		p.once("close", () => reject(new Error(`${lang} hold ended`)));
	});
	return { numbers: JSON.parse(line), result };
}

export async function withServer(lang: string, profile: string, run: () => Promise<void>, addr = "10.2.0.2:4100", ns = "server", more: string[] = []): Promise<void> {
	const p = await start(ns, lang, ["serve", "-listen", addr, "-profile", profile, ...more]);
	try {
		await run();
	} finally {
		await stop(p);
	}
}

export const f = (n: number, digits = 1) => n.toFixed(digits);
let failed = 0;
export function say(ok: boolean, text: string): void {
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
}
/** The attempt has to fail; gives the reason. */
export const refused = (r: Promise<Result>) => r.then(() => "", (e: Error) => e.message.split("\n").join(" ").slice(0, 90));

export const median = (a: number[]) => a.toSorted((x, y) => x - y)[Math.floor(a.length / 2)];

/** Three runs, the median of each value. */
export async function repeat(lang: string, args: string, to?: string, ns?: string): Promise<Result> {
	const all: Result[] = [];
	for (let i = 0; i < 3; i++) all.push(await client(lang, args, to, ns));
	return Object.fromEntries(Object.keys(all[0]).map((k) => [k, median(all.map((r) => r[k]))]));
}

/** Builds the network, runs a part, stops all programs and ends. */
export async function main(run: () => Promise<void>, name: string): Promise<never> {
	try {
		network();
		condition(0, "0");
		await run();
	} catch (e) {
		say(false, `${name}: ${(e as Error).message}`);
	}
	for (const p of running) p.kill("SIGKILL");
	process.exit(failed ? 1 : 0);
}
