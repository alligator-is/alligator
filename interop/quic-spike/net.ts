/** What world.ts and udx-world.ts share: the network of the trial and the programs in it. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

export type Result = Record<string, number>;

export const ip = (cmd: string) => execFileSync("ip", cmd.split(" "), { stdio: "pipe" });
export const inNs = (ns: string, cmd: string) => ip(`netns exec ${ns} ${cmd}`);

/** client 10.1.0.2 – router – server 10.2.0.2; a stranger at 10.3.0.2 sees nothing of the two */
function network(): void {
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

/** Bytes on the link of the client so far, both directions, with the headers of IP. */
export function bytes(): number {
	const line = String(inNs("client", "cat /proc/net/dev")).split("\n").find((l) => l.trim().startsWith("client:"))!;
	const n = line.split(":")[1].trim().split(/\s+/).map(Number);
	return n[0] + n[8] - 14 * (n[1] + n[9]); // without Ethernet
}

const env = { ...process.env, QUIC_GO_DISABLE_RECEIVE_BUFFER_WARNING: "true" };
const COMMAND: Record<string, string[]> = {
	go: ["/work/spike-go"],
	"go-udx": ["/work/spike-go-udx"],
	rust: ["env", `LD_PRELOAD=${process.env.MIMALLOC}`, "/work/spike-rust"],
	node: ["node", "--no-warnings", join(import.meta.dirname, "node", "main.ts")],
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

export function client(lang: string, args: string, to = "10.2.0.2:4100", ns = "client"): Promise<Result> {
	return ended(spawn("ip", program(ns, lang, ["client", "-connect", to, ...args.split(" ")]), { env })).then((r) => {
		if (!r.ok) throw new Error(r.text);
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
	return new Promise((resolve) => p.once("close", (c) => resolve(c === 0 ? { ok: true, text: out.trim().split("\n").at(-1)! } : { ok: false, text: (err.trim() || `exit ${c}`).split("\n").join(" ").slice(0, 120) })));
}

/** Any program of the trial with these arguments, on the side of the client. */
export const raw = (lang: string, args: string[]) => ended(spawn("ip", program("client", lang, args), { env }));

/** Opens a connection for some seconds, with an echo every 50 ms; over UDX it tells its numbers. */
export async function hold(lang: string, to: string, seconds: number, transport = "udx"): Promise<{ numbers: { client: number; server: number }; result: Promise<Ended> }> {
	const p = spawn("ip", program("client", lang, ["client", "-connect", to, "-transport", transport, "-bench", "hold", "-seconds", String(seconds)]), { env });
	const result = ended(p);
	if (transport !== "udx") return { numbers: { client: 0, server: 0 }, result };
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
