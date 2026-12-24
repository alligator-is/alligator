/**
 * Network of the own DHT (PLANUNG 69 step 4d.6), in network namespaces of one container like
 * nat-world.ts, whose helpers it uses:
 *
 *   core: a router between three public nets, each a switch in it
 *     192.0.2.0/24     servers s11 … s17 (.11 – .17), NAT1 .1
 *     198.51.100.0/24  servers s21 … s27, NAT2 .2, the attackers .101 – .130
 *     203.0.113.0/24   servers s31 … s37, the relay R .10
 *   10.0.1.0/24 behind NAT1 with A .10, 10.0.2.0/24 behind NAT2 with B .10
 *
 * The servers run the drivers `dhttest` in TS, Go and Rust by turns, R, A and B `nattest`. All limits
 * have their default, except the time to check rights (A.5).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { toHex } from "../js/src/bytes.ts";
import { dhtBlindKey, dhtNodeId, dhtTarget } from "../js/src/dht-entry.ts";
import { dhtCommonBits } from "../js/src/dht-table.ts";
import { createIdentity, peerIdText, type Identity } from "../js/src/identity.ts";
import { netKey } from "../js/src/mdns.ts";
import { heldDir, saveHeld } from "../js/src/node.ts";
import { issueToken, rootIdText, type Root } from "../js/src/roots.ts";
import type { Config } from "./dht-attack.ts";
import { kill, netns, ns, nsh, program, rules, sh, sleep, TMP, veth, work, type Engine, type Json, type Kind, type World } from "./nat-world.ts";

/** As in `nattest init`, whose nodes R, A and B are. */
export const APP_KEY = "nattest";
export const NETS = ["192.0.2", "198.51.100", "203.0.113"];
export const LANGS: Engine[] = ["ts", "go", "rust"];
const PER_NET = 7;
export const PORT = 4100;
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
/** What a clock is shifted by for noon of tomorrow, whatever time it is: far from any change of the day. */
export const noonOfTomorrow = () => (Math.floor(Date.now() / DAY) + 1) * DAY + 12 * HOUR - Date.now();

/** A node of the driver `dhttest`; `send` gives it a command and returns its answer. */
export type Server = { name: string; lang: Engine; ip: string; port: number; address: string; id: Identity; peer: string; path: string; proc?: ChildProcess; send: (line: string, ms?: number) => Promise<string> };
export type DhtWorld = World & { servers: Server[]; root?: Root };

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/**
 * Creates the router and its three nets. `root`: every server gets a token of it and `"verify"`.
 * The bridges have a MAC address of their own: otherwise it is the lowest of their ports, changes
 * when a host is added, and the others lose the router until they ask for it again (ML10).
 */
export async function openDhtWorld(id: string, root?: Root): Promise<DhtWorld> {
	const w: DhtWorld = { kind: "eim", id, dir: `${TMP}/${id}`, namespaces: ["core"], procs: [], drivers: [], servers: [], ...(root ? { root } : {}) };
	mkdirSync(w.dir, { recursive: true });
	const core = ns(w, "core");
	await sh(`${netns(core)}ip netns exec ${core} sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.default.rp_filter=0
ip netns exec ${core} sysctl -qw net.bridge.bridge-nf-call-iptables=0 2>/dev/null || true
${NETS.map((net, i) => `ip -n ${core} link add n${i} type bridge; ip -n ${core} link set n${i} address 02:00:00:00:00:0${i + 1}; ip -n ${core} addr add ${net}.254/24 dev n${i}; ip -n ${core} link set n${i} up`).join("\n")}`);
	return w;
}

/** A host in a public net with these IPs. */
export async function addHost(w: DhtWorld, name: string, net: number, hosts: number[]): Promise<void> {
	const [n, core] = [ns(w, name), ns(w, "core")];
	w.namespaces.push(name);
	await sh(`${netns(n)}${veth(`p-${name}`, core, "eth0", n)}ip -n ${core} link set p-${name} master n${net} up
ip -n ${n} link set eth0 up
${hosts.map((h) => `ip -n ${n} addr add ${NETS[net]}.${h}/24 dev eth0`).join("\n")}
ip -n ${n} route add default via ${NETS[net]}.254`);
}

/** A NAT with this public IP and hosts at 10.0.<lan>.10, .11 … behind it. */
export async function addNat(w: DhtWorld, name: string, net: number, host: number, lan: number, kind: Kind, hosts: string[]): Promise<void> {
	await addHost(w, name, net, [host]);
	const nat = ns(w, name);
	// new TCP connections to the NAT itself are dropped, as by home routers (D2)
	let s = `ip netns exec ${nat} sysctl -qw net.ipv4.ip_forward=1
ip -n ${nat} link add lan0 type bridge; ip -n ${nat} addr add 10.0.${lan}.1/24 dev lan0; ip -n ${nat} link set lan0 up
ip netns exec ${nat} iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE${kind === "sym" ? " --random-fully" : ""}
ip netns exec ${nat} iptables -A INPUT -i eth0 -p tcp -m conntrack --ctstate NEW -j DROP\n`;
	hosts.forEach((h, i) => {
		const n = ns(w, h);
		w.namespaces.push(h);
		s += `${netns(n)}${veth(`p-${h}`, nat, "eth0", n)}ip -n ${nat} link set p-${h} master lan0 up
ip -n ${n} addr add 10.0.${lan}.${10 + i}/24 dev eth0; ip -n ${n} link set eth0 up; ip -n ${n} route add default via 10.0.${lan}.1\n`;
	});
	await sh(s);
}

export async function removeHosts(w: DhtWorld, names: string[]): Promise<void> {
	// its end in the router too: with the namespace alone it goes only a moment later
	await sh(names.map((n) => `ip -n ${ns(w, "core")} link del p-${n} 2>/dev/null || true; ip netns del ${ns(w, n)}`).join("\n"));
	w.namespaces = w.namespaces.filter((n) => !names.includes(n));
}

/** node.json of a server; `dht` and `more` change its defaults. */
export type ServerOptions = { lang: Engine; ip: string; port?: number; id?: Identity; dht?: Json; more?: Json; listen?: string; token?: boolean };

/** Writes the folder of a server that runs in this namespace. */
export async function createServer(w: DhtWorld, name: string, o: ServerOptions): Promise<Server> {
	const { lang, ip, port = PORT, id = createIdentity(random(32), "classic") } = o;
	const path = `${w.dir}/${name}-${port}/node.json`;
	const address = `/ip4/${ip}/tcp/${port}`;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${dirname(path)}/node.seed`, `${toHex(id.seed)}\n`);
	const verify = w.root !== undefined && o.token !== false;
	if (verify) saveHeld(heldDir(path), await issueToken(w.root!, { holder: id.peerId, prefixes: ["node.dht."], expires: new Date(Date.now() + 30 * DAY) }));
	const c = {
		v: 1,
		seed: "node.seed",
		appKey: APP_KEY,
		profile: id.profile,
		listen: [o.listen ?? address],
		mdns: false,
		local: false,
		connect: { lookup: false },
		...(w.root ? { roots: [rootIdText(w.root.rootId)] } : { mode: "open" }),
		dht: { mode: "server", bootstrap: startContacts(), ...(verify ? { verify: true } : {}), ...o.dht },
		// the default of 5 ms wall-clock time is too little under load: a wrong 403 (A.5)
		limits: { datalogTimeMs: 1000 },
		...o.more,
	};
	writeFileSync(path, JSON.stringify(c));
	const s: Server = { name, lang, ip, port, address, id, peer: peerIdText(id.peerId), path, send: () => Promise.reject(new Error(`${name} does not run`)) };
	return s;
}

/** The first server of each net. */
export const startContacts = () => NETS.map((net) => `/ip4/${net}.11/udp/${PORT}`);

export function changeConfig(path: string, change: (c: Json) => void): void {
	const c = JSON.parse(readFileSync(path, "utf8")) as Json;
	change(c);
	writeFileSync(path, JSON.stringify(c));
}

/** Runs the driver of a server in its namespace; it is ready when the promise is. */
export async function startServer(w: DhtWorld, s: Server, namespace = s.name): Promise<void> {
	const [cmd, ...pre] = program("dhttest", s.lang);
	const proc = spawn("ip", ["netns", "exec", ns(w, namespace), cmd!, ...pre, "serve", s.path], { stdio: ["pipe", "pipe", "pipe"] });
	w.procs.push(proc);
	proc.stdin.on("error", () => {}); // it ended
	createInterface({ input: proc.stderr }).on("line", (l) => console.error(`     ${s.name} (${s.lang}): ${l}`));
	const waiting: Array<{ resolve: (line: string) => void; reject: (e: Error) => void }> = [];
	createInterface({ input: proc.stdout }).on("line", (line) => waiting.shift()?.resolve(line));
	proc.once("close", () => waiting.splice(0).forEach((x) => x.reject(new Error(`${s.name} (${s.lang}) ended`))));
	const answer = (what: string, ms: number) =>
		new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`${s.name} (${s.lang}): no answer to ${what} within ${ms / 1000} s`)), ms);
			waiting.push({ resolve: (l) => (clearTimeout(timer), resolve(l)), reject: (e) => (clearTimeout(timer), reject(e)) });
		});
	s.proc = proc;
	s.send = (line, ms = 60_000) => {
		const a = answer(line.split(" ")[0]!, ms);
		proc.stdin.write(`${line}\n`);
		return a;
	};
	const first = JSON.parse(await answer("its start", 60_000)) as Json;
	if (first.peer !== s.peer) throw new Error(`${s.name}: another peer ID`);
}

/** Stops a server like a user would: it writes its `dht.cache`. */
export async function stopServer(w: DhtWorld, s: Server): Promise<void> {
	await kill(s.proc!, "clean");
	w.procs = w.procs.filter((p) => p !== s.proc);
}

/** The servers, seven per net, TS, Go and Rust by turns; the first of each net is a start contact. */
export async function startServers(w: DhtWorld, perNet = PER_NET, dht: Json = {}): Promise<void> {
	for (let i = 0; i < NETS.length * perNet; i++) {
		const [net, k] = [Math.floor(i / perNet), i % perNet];
		const name = `s${net + 1}${k + 1}`;
		await addHost(w, name, net, [11 + k]);
		w.servers.push(await createServer(w, name, { lang: LANGS[i % LANGS.length]!, ip: `${NETS[net]}.${11 + k}`, dht }));
	}
	await Promise.all(w.servers.map((s) => startServer(w, s)));
}

export type Status = { state: string; contacts: number; stored: number; published: number; verified?: number };
export async function statusOf(s: Server): Promise<Status> {
	const [state, ...rest] = (await s.send("status")).split(" ");
	return { state, ...Object.fromEntries(rest.map((x) => [x.split("=")[0], Number(x.split("=")[1])])) } as Status;
}

/** Polls until `ok` says so, at most `ms`; returns how long that took. */
export async function reached(what: string, ms: number, ok: () => Promise<boolean>, every = 200): Promise<number> {
	const t0 = Date.now();
	while (!(await ok())) {
		if (Date.now() - t0 > ms) throw new Error(`not within ${ms / 1000} s: ${what}`);
		await sleep(every);
	}
	return Date.now() - t0;
}

/** Shifts the clocks of these servers to `offset` ms from the real time. */
export const setClocks = (list: Server[], offset: number) => Promise.all(list.map((s) => s.send(`clock ${offset}`)));

export type Found = { asked: number; found: number; wrong: string[]; medianMs: number; maxMs: number };
/** Every one of `from` looks for every one of `to` in the DHT, one after the other. */
export async function everyoneFinds(from: Server[], to: Server[]): Promise<Found> {
	const wrong: string[] = [];
	const times: number[] = [];
	await Promise.all(
		from.map(async (a) => {
			for (const b of to) {
				if (a === b) continue;
				const t0 = Date.now();
				const got = await a.send(`lookup ${b.peer}`);
				times.push(Date.now() - t0);
				if (got !== b.address) wrong.push(`${a.name} → ${b.name}: ${got}`);
			}
		}),
	);
	times.sort((a, b) => a - b);
	return { asked: times.length, found: times.length - wrong.length, wrong, medianMs: times[times.length >> 1] ?? 0, maxMs: times.at(-1) ?? 0 };
}

export const short = (f: Found) => ({ asked: f.asked, found: f.found, medianMs: f.medianMs, maxMs: f.maxMs, ...(f.wrong.length ? { wrong: f.wrong.slice(0, 5) } : {}) });
export const complete = (f: Found) => f.found === f.asked;

/** Looks again until every search succeeds, at most `ms`; the last result and how long it took. */
export async function untilAllFound(from: Server[], to: Server[], ms: number): Promise<Found & { afterMs: number }> {
	const t0 = Date.now();
	for (;;) {
		const f = await everyoneFinds(from, to);
		if (complete(f) || Date.now() - t0 > ms) return { ...f, afterMs: Date.now() - t0 };
		await sleep(2000);
	}
}

export const ready = (list: Server[]) => reached("all servers ready", 60_000, async () => (await Promise.all(list.map(statusOf))).every((s) => s.state === "ready" && s.published > 0));

/** Sizes of the DHT on the wire: 256, 416 and 1232 bytes with 28 for the IPv4 and UDP headers. */
const WIRE = [284, 444, 1260];
/** Packets per size and all bytes of UDP, sent and received. */
export type Udp = { out: number[]; in: number[]; sent: number; received: number };

/** Starts to count UDP in a namespace. */
export async function countUdp(w: DhtWorld, name: string): Promise<void> {
	const ipt = `ip netns exec ${ns(w, name)} iptables`;
	let s = "";
	for (const [chain, hook] of [["DHTO", "OUTPUT"], ["DHTI", "INPUT"]])
		s += `${ipt} -N ${chain}; ${ipt} -I ${hook} 1 -p udp -j ${chain}
${WIRE.map((n) => `${ipt} -A ${chain} -m length --length ${n} -j RETURN`).join("\n")}
${ipt} -A ${chain} -j RETURN\n`;
	await sh(s);
}

/** The counters since the last time; they start again at 0. */
export async function takeUdp(w: DhtWorld, name: string): Promise<Udp> {
	const read = async (chain: string) => rules(await nsh(w, name, `iptables -nvx -L ${chain} -Z`)).slice(0, WIRE.length + 1);
	const [o, i] = [await read("DHTO"), await read("DHTI")];
	const bytes = (r: typeof o) => r.reduce((n, x) => n + x.bytes, 0);
	return { out: o.map((x) => x.packets), in: i.map((x) => x.packets), sent: bytes(o), received: bytes(i) };
}

/** `count` attackers with one IP each: from the /24 of the second net, or from so many `subnets` elsewhere; `spread`: more of them for the buckets of each server; `at`: a single one there, next to a server. */
export type AttackOptions = { count?: number; subnets?: number; tcp?: Config["tcp"]; spread?: boolean; at?: { host: string; ip: string; port: number } };
export type Attack = { command: (line: string) => Promise<Json>; bits: number; stop: () => Promise<void> };

/**
 * The server of the first net to attack: no server is very near to the target of its entry on this
 * day. Otherwise the attackers would now and then need minutes to find enough IDs that are nearer.
 */
export function easyTarget(w: DhtWorld, now: number): Server {
	const kNet = netKey(APP_KEY);
	const nodes = w.servers.map((s) => dhtNodeId(kNet, s.id.peerId));
	const nearest = (s: Server) => {
		const target = dhtTarget(dhtBlindKey(kNet, s.id.peerId, Math.floor(now / DAY)));
		return Math.max(...nodes.map((node) => dhtCommonBits(target, node)));
	};
	return w.servers.filter((s) => s.ip.startsWith(`${NETS[0]}.`)).reduce((a, b) => (nearest(b) < nearest(a) ? b : a));
}

/** Starts the attackers against the entry of `wanted`; with `go` they send. */
export async function startAttack(w: DhtWorld, wanted: Server, now: number, { count = 30, subnets = 0, tcp = "none", spread = false, at }: AttackOptions = {}): Promise<Attack> {
	const hosts = Array.from({ length: count }, (_, i) => 101 + i);
	if (!at) await addHost(w, "evil", 1, hosts);
	const ips = at ? [at.ip] : hosts.map((h, i) => (subnets === 0 ? `${NETS[1]}.${h}` : `198.18.${i % subnets}.${h}`));
	if (!at && subnets > 0) await sh(`ip -n ${ns(w, "core")} route replace 198.18.0.0/15 via ${NETS[1]}.101\n${ips.map((ip) => `ip -n ${ns(w, "evil")} addr add ${ip}/32 dev eth0`).join("\n")}`);
	const proc = spawn("ip", ["netns", "exec", ns(w, at?.host ?? "evil"), "node", `${work}/interop/dht-attack.ts`], { stdio: ["pipe", "pipe", "inherit"] });
	w.procs.push(proc);
	const waiting: Array<(v: Json) => void> = [];
	createInterface({ input: proc.stdout }).on("line", (l) => waiting.shift()?.(JSON.parse(l) as Json));
	const send = (line: string) =>
		new Promise<Json>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`attackers: no answer to ${line.slice(0, 10)}`)), 120_000);
			waiting.push((v) => (clearTimeout(timer), resolve(v)));
			proc.stdin.write(`${line}\n`);
		});
	const c: Config = { appKey: APP_KEY, wanted: wanted.peer, day: Math.floor(now / DAY), ips, port: at?.port ?? PORT, servers: w.servers.map(({ ip, port, peer }) => ({ ip, port, peer })), tcp, spread, everyMs: 5000 };
	const { bits } = await send(JSON.stringify(c));
	return { command: send, bits: Number(bits), stop: async () => (await kill(proc), at ? undefined : await removeHosts(w, ["evil"])) };
}

/** Tables with attackers, and the most of them in one. */
export async function inTables(a: Attack): Promise<{ servers: number; most: number; silent: number }> {
	const n = Object.values((await a.command("tables")) as Record<string, number | null>);
	return { servers: n.filter((x) => x).length, most: Math.max(0, ...n.map((x) => x ?? 0)), silent: n.filter((x) => x === null).length };
}
