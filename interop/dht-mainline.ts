/**
 * Acceptance of the client for the Mainline DHT (PLANUNG 69 step 4d.8), inside the container;
 * started by `node interop/docker-nat.ts mainline`. The network is that of dht-world.ts: a router
 * between three public nets with two nodes each (TS, Go and Rust, twice). In 198.18.0.0/16 are
 * twelve nodes of a small Mainline DHT, written for this test (dht-mainline-server.ts), in
 * 198.19.0.0/16 twelve of the Rust library `mainline` (mainline-peer/). The container has no network:
 * nothing can reach the real one, and the drivers do not start with its start contacts.
 *
 *   1 start    everybody finds and calls everybody only with the peer ID; what goes over the wire
 *   2 off      without `mainline` no UDP packet leaves the node; with the public start contacts no
 *              driver starts
 *   3 blocked  the DHT cannot be reached: the nodes run, connect and serve as before
 *   4 library  the same with nodes of the library, which also reads our entries
 *   5 lies     nodes with wrong signatures, old entries, wrong contacts, huge answers …
 *   6 clock    entries go out again after an hour and end two hours after the last time; midnight
 *
 *   node dht-mainline.ts <work> [only <text>]      several texts with |; 1 always runs
 *
 * As root, with NET_ADMIN. It ends by itself if something hangs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fromHex, toHex } from "../js/src/bytes.ts";
import { createIdentity, type Identity } from "../js/src/identity.ts";
import { MAINLINE_SIZES, mainlineKey, openMainlineEntry } from "../js/src/mainline-entry.ts";
import { netKey } from "../js/src/mdns.ts";
import { multiaddrText, parseMultiaddr } from "../js/src/multiaddr.ts";
import { ticketText } from "../js/src/ticket.ts";
import { addHost, APP_KEY, changeConfig, countUdp, createServer, DAY, HOUR, LANGS, NETS, noonOfTomorrow, openDhtWorld, reached, startServer, stopServer, takeUdp, type DhtWorld, type Server } from "./dht-world.ts";
import { closeWorld, kill, ns, nsh, prepare, program, sh, sleep, work, type DriverName, type Engine, type Json } from "./nat-world.ts";

const COUNT = 12;
const PORT = 6881;
const K_NET = netKey(APP_KEY);
const MINUTE = 60_000;
let failed = 0;
let rows = 0;
function report(ok: boolean, name: string, result: unknown): void {
	rows++;
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}  ${JSON.stringify(result)}`);
}

// --- the nodes of the public network ---------------------------------------------------------------

type Mainline = { name: string; ips: string[]; proc: ChildProcess; send: (line: string) => Promise<unknown> };
type World = DhtWorld & { ours: Mainline; library?: Mainline };

/** Twelve IPs in twelve subnets of 198.<second>.0.0/16, all on one host of the third net. */
async function mainlineNet(w: DhtWorld, name: string, host: number, second: number, cmd: (ips: string[]) => string[]): Promise<Mainline> {
	const ips = Array.from({ length: COUNT }, (_, i) => `198.${second}.${i}.10`);
	await addHost(w, name, 2, [host]);
	await sh(`ip -n ${ns(w, "core")} route replace 198.${second}.0.0/16 via ${NETS[2]}.${host}\n${ips.map((ip) => `ip -n ${ns(w, name)} addr add ${ip}/32 dev eth0`).join("\n")}`);
	const [program, ...args] = cmd(ips);
	const proc = spawn("ip", ["netns", "exec", ns(w, name), program!, ...args], { stdio: ["pipe", "pipe", "inherit"] });
	w.procs.push(proc);
	const waiting: Array<(line: string) => void> = [];
	createInterface({ input: proc.stdout }).on("line", (l) => waiting.shift()?.(l));
	const answer = (what: string) =>
		new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`${name}: no answer to ${what}`)), 40_000);
			waiting.push((l) => (clearTimeout(timer), resolve(l)));
		});
	const send = async (line: string) => {
		const a = answer(line);
		proc.stdin!.write(`${line}\n`);
		return JSON.parse(await a) as unknown;
	};
	await answer("its start");
	return { name, ips, proc, send };
}

type Stored = { node: number; k: string; seq: string; size: number; age: number };
const items = async (m: Mainline) => ((await m.send("items")) as Array<[number, string, string, number, number]>).map(([node, k, seq, size, age]): Stored => ({ node, k, seq, size, age }));
/** Which nodes have the entry of `s` for this day. */
const holders = async (m: Mainline, s: Server, day: number) => {
	const k = toHex(mainlineKey(K_NET, s.id.peerId, day));
	return (await items(m)).filter((x) => x.k === k);
};

// --- our nodes -------------------------------------------------------------------------------------

type Status = { state: string; contacts: number; published: number };
async function statusOf(s: Server): Promise<Status> {
	const [state, ...rest] = (await s.send("mstatus")).split(" ");
	return { state: state!, ...Object.fromEntries(rest.map((x) => [x.split("=")[0], Number(x.split("=")[1])])) } as Status;
}
async function published(list: Server[], ms = MINUTE): Promise<number> {
	let now: Status[] = [];
	const done = async () => (now = await Promise.all(list.map(statusOf))).every((s) => s.state === "ready" && s.published === 8);
	return reached("published", ms, done).catch((e) => Promise.reject(new Error(`${(e as Error).message}: ${JSON.stringify(now)}`)));
}
const later = (list: Server[], ms: number) => Promise.all(list.map((s) => s.send(`later ${ms}`)));

/** node.json: only Mainline finds anybody. */
const more = (mainline: Json | boolean): Json => ({ dht: false, mainline });

async function addNode(w: DhtWorld, name: string, lang: Engine, net: number, host: number, mainline: Json | boolean, id?: Identity): Promise<Server> {
	await addHost(w, name, net, [host]);
	return createServer(w, name, { lang, ip: `${NETS[net]}.${host}`, more: more(mainline), ...(id ? { id } : {}) });
}

type Found = { asked: number; wrong: string[]; medianMs: number; maxMs: number };
/** Every one of `from` looks for every one of `to`; `want`: what it should find. */
async function everyone(from: Server[], to: Server[], want: (s: Server) => string = (s) => s.address): Promise<Found> {
	const wrong: string[] = [];
	const times: number[] = [];
	await Promise.all(
		from.map(async (a) => {
			for (const b of to) {
				if (a === b) continue;
				const t0 = Date.now();
				const got = await a.send(`mlookup ${b.peer}`);
				times.push(Date.now() - t0);
				if (got !== want(b)) wrong.push(`${a.name} → ${b.name}: ${got}`);
			}
		}),
	);
	times.sort((a, b) => a - b);
	return { asked: times.length, wrong: wrong.slice(0, 6), medianMs: times[times.length >> 1] ?? 0, maxMs: times.at(-1) ?? 0 };
}

/** Every one of `from` calls every one of `to`, a method that needs no right. */
async function calls(from: Server[], to: Server[]): Promise<string[]> {
	const wrong: string[] = [];
	await Promise.all(
		from.map(async (a) => {
			for (const b of to) {
				if (a === b) continue;
				const r = await a.send(`call ${b.peer} node.nat.observed`);
				if (r.startsWith("error")) wrong.push(`${a.name} → ${b.name}: ${r}`);
			}
		}),
	);
	return wrong;
}

// --- 1 start ---------------------------------------------------------------------------------------

/** UDP to private nets: a wrong contact must never lead there. */
const PRIVATE = ["127.0.0.0/8", "10.0.0.0/8", "192.168.0.0/16", "224.0.0.0/4"];
const watchPrivate = (w: DhtWorld, s: Server) => sh(PRIVATE.map((net) => `ip netns exec ${ns(w, s.name)} iptables -A OUTPUT -p udp -d ${net} -j DROP`).join("\n"));
async function sentPrivate(w: DhtWorld, s: Server): Promise<number> {
	const list = await nsh(w, s.name, "iptables -nvx -L OUTPUT");
	return list.split("\n").filter((l) => PRIVATE.some((net) => l.includes(net))).reduce((n, l) => n + Number(l.trim().split(/\s+/)[0]), 0);
}

async function start(w: World): Promise<void> {
	const mainline = { bootstrap: w.ours.ips.slice(0, 3).map((ip) => `${ip}:${PORT}`) };
	for (let i = 0; i < 6; i++) {
		const id = i === 4 ? createIdentity(crypto.getRandomValues(new Uint8Array(32)), "pq") : undefined;
		w.servers.push(await addNode(w, `n${i + 1}`, LANGS[i % 3]!, i % 3, 11 + Math.floor(i / 3), mainline, id));
	}
	await Promise.all(w.servers.map((s) => watchPrivate(w, s)));
	await Promise.all(w.servers.map((s) => startServer(w, s)));
	const readyMs = await published(w.servers);
	const f = await everyone(w.servers, w.servers);
	report(f.wrong.length === 0, "1 start: TS, Go and Rust publish and find each other", { readyMs, ...f });
	// a node of the profile pq is found like the others, but speaks only with its own profile
	const classic = w.servers.filter((s) => s.id.profile === "classic");
	const wrong = await calls(classic, classic);
	report(classic.length === 5 && wrong.length === 0, "1 start: and call each other only with the peer ID", { calls: 20, wrong });

	const stats = (await w.ours.send("stats")) as { asked: Record<string, number>; errors: Json; withoutRo: number; strange: string[]; strangers: number; unreadable: number; largest: number; ids: number };
	const kinds = Object.keys(stats.asked).sort().join();
	const quiet = stats.withoutRo === 0 && stats.strangers === 0 && stats.unreadable === 0 && stats.strange.length === 0 && Object.keys(stats.errors).length === 0;
	report(kinds === "find_node,get,ping,put" && quiet && stats.largest <= 1400, "1 start: only questions, all with ro, and nobody takes the clients into a table", stats);

	const all = await items(w.ours);
	const keys = new Set(all.map((x) => x.k));
	// the encoded value has the length in front: "512:" and "995:"
	const sizes = [...new Set(all.map((x) => x.size))].sort((a, b) => a - b);
	const known = MAINLINE_SIZES.map((n) => n + 4);
	const s = w.servers[4]!;
	const day = Math.floor(Date.now() / DAY);
	const entry = (await w.ours.send(`item ${toHex(mainlineKey(K_NET, s.id.peerId, day))}`)) as { v: string } | null;
	const plain = entry === null || entry.v.includes(toHex(s.id.peerId)) || Buffer.from(entry.v, "hex").includes(s.ip);
	report(all.length === keys.size * 8 && keys.size >= 6 && sizes.every((n) => known.includes(n)) && !plain, "1 start: eight copies of each entry, one of two sizes, neither peer ID nor address in it", { entries: keys.size, copies: all.length, sizes });
}

// --- 2 off -----------------------------------------------------------------------------------------

async function off(w: World): Promise<void> {
	// where the names would be asked for; nobody is there
	writeFileSync("/etc/resolv.conf", "nameserver 192.0.2.253\n");
	const seen: Json = {};
	let ok = true;
	await Promise.all(
		LANGS.map(async (lang, i) => {
			const s = await addNode(w, `o${i + 1}`, lang, i, 31, false);
			await countUdp(w, s.name);
			await startServer(w, s);
			await sleep(12_000);
			const state = await s.send("mstatus");
			await s.send(`call ${w.servers[0]!.peer} node.nat.observed`, 40_000); // finds nobody
			await stopServer(w, s);
			const without = await takeUdp(w, s.name);
			// the counter works: with a name as start contact there are packets, all to the name server
			changeConfig(s.path, (c) => (c.mainline = { bootstrap: ["router.example.org:6881"] }));
			await nsh(w, s.name, "iptables -I OUTPUT 1 -p udp -d 192.0.2.253 --dport 53");
			await startServer(w, s);
			// a question without an answer takes up to 20 s, depending on the resolver
			await reached(`${s.name} alone`, 40_000, async () => (await statusOf(s)).state === "alone");
			await stopServer(w, s);
			const on = await takeUdp(w, s.name);
			const dns = Number((await nsh(w, s.name, "iptables -nvx -L OUTPUT 1")).trim().split(/\s+/)[0]);
			const packets = on.out.reduce((a, b) => a + b, 0);
			ok &&= state === "off" && without.sent === 0 && without.received === 0 && dns > 0 && packets === dns;
			seen[lang] = { off: { sent: without.sent, received: without.received }, on: { packets, dns } };
		}),
	);
	report(ok, "2 off: no UDP packet and no DNS question without `mainline`", seen);

	const started: string[] = [];
	const s = await createServer(w, "lock", { lang: "ts", ip: `${NETS[0]}.40`, more: more(true) });
	for (const driver of ["dhttest", "nattest", "invitetest"] as DriverName[])
		for (const lang of LANGS) {
			const [cmd, ...pre] = program(driver, lang);
			const p = spawn("ip", ["netns", "exec", ns(w, "n1"), cmd!, ...pre, driver === "dhttest" ? "serve" : "run", s.path], { stdio: ["ignore", "pipe", "pipe"] });
			let err = "";
			p.stderr.on("data", (d) => (err += d));
			const code = await new Promise<number | null>((r) => {
				const timer = setTimeout(() => p.kill("SIGKILL"), 10_000);
				p.once("close", (c) => (clearTimeout(timer), r(c)));
			});
			if (!code || !err.includes("bootstrap")) started.push(`${driver} ${lang}: ${code} ${err.slice(0, 80)}`);
		}
	report(started.length === 0, "2 off: no driver starts with the public start contacts", { drivers: 9, started });
}

// --- 3 blocked -------------------------------------------------------------------------------------

const blocked = (w: DhtWorld, s: Server, yes: boolean) => nsh(w, s.name, `iptables ${yes ? "-I" : "-D"} OUTPUT ${yes ? "1 " : ""}-p udp -d 198.18.0.0/15 -j DROP`);

async function block(w: World): Promise<void> {
	const list = w.servers.slice(0, 3);
	await Promise.all(list.map((s) => blocked(w, s, true)));
	// a new start: neither mainline.cache nor "bootstrap" leads anywhere, the nodes know each other from tickets
	await Promise.all(list.map((s) => stopServer(w, s)));
	const peers = Object.fromEntries(list.map((s) => [s.name, ticketText({ peerId: s.id.peerId, addrs: [parseMultiaddr(s.address)] })]));
	for (const s of list) changeConfig(s.path, (c) => (c.peers = Object.fromEntries(Object.entries(peers).filter(([name]) => name !== s.name))));
	const t0 = Date.now();
	await Promise.all(list.map((s) => startServer(w, s)));
	const startMs = Date.now() - t0;
	await reached("alone", 30_000, async () => (await Promise.all(list.map(statusOf))).every((s) => s.state === "alone"));
	const none = await everyone(list, list, () => "none");
	const wrong = await calls(list, list);
	await sleep(1000);
	const states = (await Promise.all(list.map(statusOf))).map((s) => s.state);
	await Promise.all(list.map((s) => blocked(w, s, false)));
	const backMs = await published(list);
	const again = await everyone(w.servers, w.servers);
	report(startMs < 15_000 && none.wrong.length === 0 && wrong.length === 0 && states.every((s) => s === "alone") && again.wrong.length === 0, "3 blocked: the nodes start, call each other and come back by themselves", { startMs, states, wrong: [...none.wrong, ...wrong], backMs, again });
}

// --- 4 library -------------------------------------------------------------------------------------

/** The library as client: it looks for the entry of `s`, and we open what it found. */
async function read(w: World, from: string, m: Mainline, s: Server): Promise<string> {
	const now = Date.now();
	const mKey = mainlineKey(K_NET, s.id.peerId, Math.floor(now / DAY));
	const out = (await nsh(w, "client", `timeout 40 ${work}/mainline-peer get ${from} ${toHex(mKey)} ${m.ips.slice(0, 3).map((ip) => `${ip}:${PORT}`).join(" ")}`)).trim();
	const [seq, v] = out.split(" ");
	if (!v) return out;
	const item = (await m.send?.(`item ${toHex(mKey)}`).catch(() => null)) as { sig: string } | null;
	// it has checked the signature; of our own nodes we know it too and open the entry as a whole
	if (!item) return v.includes(toHex(s.id.peerId)) ? "peer ID in it" : `read ${v.length / 2}`;
	const r = openMainlineEntry({ k: mKey, seq: Number(seq), sig: fromHex(item.sig), v: fromHex(v) }, mKey, s.id.peerId, K_NET, now);
	return "error" in r ? r.error : r.addrs.map(multiaddrText).join("+");
}

async function library(w: World): Promise<void> {
	w.library = await mainlineNet(w, "library", 102, 19, (ips) => [`${work}/mainline-peer`, "serve", String(PORT), ...ips]);
	// it does not listen to commands
	const lib = { ...w.library, send: () => Promise.reject(new Error("library")) };
	const bootstrap = lib.ips.slice(0, 3).map((ip) => `${ip}:${PORT}`);
	const list: Server[] = [];
	for (const [i, lang] of LANGS.entries()) list.push(await addNode(w, `l${i + 1}`, lang, i, 21, { bootstrap }));
	await Promise.all(list.map((s) => startServer(w, s)));
	const readyMs = await published(list);
	const f = await everyone(list, list);
	const wrong = await calls(list, list);
	report(f.wrong.length === 0 && wrong.length === 0, "4 library: TS, Go and Rust find and call each other through its nodes", { readyMs, ...f, calls: wrong });

	// a client in 198.18.0.0/15, as it only starts there
	await addHost(w, "client", 2, [103]);
	await sh(["18", "19"].map((x) => `ip -n ${ns(w, "client")} addr add 198.${x}.200.10/32 dev eth0\nip -n ${ns(w, "core")} route replace 198.${x}.200.0/24 via ${NETS[2]}.103`).join("\n"));
	const got: string[] = [];
	for (const s of list) got.push(await read(w, "198.19.200.10", lib, s));
	const ours: string[] = [];
	const three = w.servers.slice(0, 3);
	for (const s of three) ours.push(await read(w, "198.18.200.10", w.ours, s));
	report(got.every((x) => x === `read ${MAINLINE_SIZES[0]}`) && ours.every((x, i) => x === three[i]!.address), "4 library: its client reads our entries, from its own nodes and from ours", { got, ours });
	// the library also says no to what it does not know: it is still there afterwards
	await Promise.all(list.map((s) => stopServer(w, s)));
	await kill(w.library.proc);
}

// --- 5 lies ----------------------------------------------------------------------------------------

const LIES = ["signature", "later", "forged", "id", "contacts", "silent", "huge", "deep"];

async function lies(w: World): Promise<void> {
	const day = Math.floor(Date.now() / DAY);
	const honest = `lie honest ${w.ours.ips.map((_, i) => i).join()}`;
	const [target, ...finders] = w.servers as [Server, ...Server[]];
	const nodes = (await holders(w.ours, target, day)).map((x) => x.node);
	const result: Json = {};
	const wrong: string[] = [];
	const step = async (name: string, run: () => Promise<unknown>) => {
		await run();
		const f = await everyone(finders, [target]);
		wrong.push(...f.wrong.map((x) => `${name}: ${x}`));
		result[name] = `${f.medianMs}/${f.maxMs}`;
		await w.ours.send(honest);
	};
	// seven of the eight nodes with the entry lie, each lie by itself and then all of them together
	for (const how of LIES) await step(how, () => w.ours.send(`lie ${how} ${nodes.slice(0, 7).join()}`));
	await step("all", async () => {
		for (const [i, how] of LIES.slice(0, 7).entries()) await w.ours.send(`lie ${how} ${nodes[i]}`);
	});
	report(wrong.length === 0, "5 lies: one honest node of eight is enough", { "median/max ms": result, wrong });

	await w.ours.send(`lie forged ${w.ours.ips.map((_, i) => i).join()}`);
	const nobody = await everyone(finders, [target], () => "none");
	await w.ours.send(honest);
	const back = await everyone(finders, [target]);
	report(nobody.wrong.length === 0 && back.wrong.length === 0, "5 lies: only liars, and nobody is found instead of somebody else", { ...nobody, back: back.wrong });

	// seven nodes go on with the entry from before the change of the address
	await w.ours.send(`lie old ${nodes.slice(0, 7).join()}`);
	const before = target.address;
	await stopServer(w, target);
	target.port++;
	target.address = `/ip4/${target.ip}/tcp/${target.port}`;
	changeConfig(target.path, (c) => (c.listen = [target.address]));
	await startServer(w, target);
	await published([target]);
	const moved = await everyone(finders, [target]);
	await w.ours.send(honest);
	report(moved.wrong.length === 0, "5 lies: seven of eight have an old entry, the later one wins", { before, after: target.address, ...moved });

	const leaked = await Promise.all(w.servers.map((s) => sentPrivate(w, s)));
	report(leaked.every((n) => n === 0), "5 lies: no packet to the private addresses they named", { packets: leaked });
}

// --- 6 clock ---------------------------------------------------------------------------------------

async function clock(w: World): Promise<void> {
	const noon = noonOfTomorrow();
	const day = Math.floor((Date.now() + noon) / DAY);
	const to = async (offset: number, list = w.servers) => {
		await w.ours.send(`clock ${offset}`);
		await later(list, offset);
	};
	/** Everybody's entry of this day is on eight nodes and not older than this many minutes. */
	const fresh = (list: Server[], d: number, minutes: number) =>
		reached(`entries of day ${d - day}`, 40_000, async () => {
			const all = await items(w.ours);
			return list.every((s) => {
				const k = toHex(mainlineKey(K_NET, s.id.peerId, d));
				return all.filter((x) => x.k === k && x.age < minutes * MINUTE).length >= 8;
			});
		});
	const [last] = w.servers.slice(-1) as [Server];
	const rest = w.servers.slice(0, -1);

	// a night without the network: all entries, tokens and searches are over
	await to(noon);
	const atMs = await fresh(w.servers, day, 5);
	const f1 = await everyone(w.servers, w.servers);
	report(f1.wrong.length === 0, "6 clock: the next day everything goes out again", { atMs, ...f1 });

	const seq = async () => Object.fromEntries(await Promise.all(w.servers.map(async (s) => [s.name, (await holders(w.ours, s, day)).map((x) => BigInt(x.seq)).reduce((a, b) => (a > b ? a : b), 0n)] as const)));
	const before = await seq();
	await to(noon + 50 * MINUTE);
	await sleep(3000);
	const between = await seq();
	await to(noon + 61 * MINUTE);
	const againMs = await fresh(w.servers, day, 5);
	const after = await seq();
	report(w.servers.every(({ name }) => between[name] === before[name] && after[name]! > before[name]!), "6 clock: after an hour each entry goes out again with a later number, not before", { againMs });

	// one node ends: its entry goes two hours later
	await stopServer(w, last);
	await to(noon + 122 * MINUTE, rest);
	await fresh(rest, day, 5);
	const still = await rest[0]!.send(`mlookup ${last.peer}`);
	await to(noon + 183 * MINUTE, rest);
	await fresh(rest, day, 5);
	const gone = await everyone(rest, [last], () => "none");
	const others = await everyone(rest, rest);
	report(still === last.address && gone.wrong.length === 0 && others.wrong.length === 0, "6 clock: the entry of a stopped node ends two hours after the last time", { after61Min: still, wrong: [...gone.wrong, ...others.wrong] });

	// midnight: from 23:00 on everybody also publishes the entry of the next day
	const evening = noon + 10.5 * HOUR; // 22:30
	await startServer(w, last);
	await to(evening);
	await fresh(w.servers, day, 5);
	const early = (await Promise.all(w.servers.map((s) => holders(w.ours, s, day + 1)))).flat().length;
	await stopServer(w, last); // has only the entry of this day
	for (let m = 0; m < 88; m += 20) await to(evening + m * MINUTE, rest); // 22:30 … 23:50: the time is drawn after 23:00
	await to(evening + 89.5 * MINUTE, rest);
	const nextMs = await fresh(rest, day + 1, 90);
	report(early === 0, "6 clock: the entry of the next day goes out before midnight, not before 23:00", { at22_30: early, nextMs });
	await to(evening + 105 * MINUTE, rest); // 00:15
	const night = await everyone(rest, w.servers);
	report(night.wrong.length === 0, "6 clock: after midnight everybody is found, also who only has the entry of yesterday", night);
	await to(evening + 155 * MINUTE, rest); // 01:05: 2 h 35 min after the last time of that one
	const over = await everyone(rest, [last], () => "none");
	const both = await everyone(rest, rest);
	report(over.wrong.length === 0 && both.wrong.length === 0, "6 clock: and an hour later only who still publishes", { wrong: [...over.wrong, ...both.wrong], maxMs: both.maxMs });
}

// ---------------------------------------------------------------------------------------------------

setTimeout(() => {
	console.log("FAIL: not over after 12 minutes");
	process.exit(1);
}, 12 * MINUTE).unref();

const args = process.argv.slice(3);
const only = args[0] === "only" ? args[1]!.split("|") : undefined;
await prepare();
const t0 = Date.now();
const base = await openDhtWorld("w1");
const w: World = Object.assign(base, { ours: await mainlineNet(base, "ours", 101, 18, (ips) => ["node", `${work}/interop/dht-mainline-server.ts`, String(PORT), ...ips]) });
try {
	for (const [name, run] of [["1 start", start], ["2 off", off], ["3 blocked", block], ["4 library", library], ["5 lies", lies], ["6 clock", clock]] as const) {
		if (name !== "1 start" && only && !only.some((t) => name.includes(t))) continue;
		const t = Date.now();
		try {
			await run(w);
		} catch (e) {
			report(false, name, { error: e instanceof Error ? e.stack : String(e) });
			if (name === "1 start") break;
		}
		console.log(`     ${name}: ${Math.round((Date.now() - t) / 1000)} s`);
	}
} finally {
	await closeWorld(w);
}
console.log(`${failed ? `${failed} von ${rows} fehlgeschlagen` : `alle ${rows} ok`} in ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(failed || rows === 0 ? 1 : 0);
