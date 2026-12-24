/**
 * Measurements of the own DHT (PLANUNG 69 step 4d.6) in the network of dht-world.ts, started by
 * `node interop/docker-nat.ts dht measure [<text>]` and `dht idle [<minutes>]`. Every part has a
 * world of its own and prints one line of JSON per result; nothing here fails on a number, only if
 * a part cannot run. Bytes are those on the wire, with the headers of IPv4 and UDP or TCP.
 *
 *   search     requests and bytes of a search with 1 and 3 paths, of a start and of publishing; memory
 *   subnets    from how many attackers in how many /24 an entry gets lost, with 1 and 3 paths (DW3)
 *   rate       how often a search succeeds with 1 and 3 paths while attackers stand in the way: an
 *              entry from before the attack and one published during it, 3 attacks each with 100 searches
 *   spread     the same as subnets with more attackers, aimed at the buckets of every server (DX4)
 *   nat        many nodes behind one NAT: limits per IP (DV10)
 *   addresses  a server with two IPs on 0.0.0.0 (DU7)
 *   replay     a recorded packet at all servers, with the sender address of a victim (DU14)
 *   flood      connections that 30 attackers cause with `verify` (DW8)
 *   crowd      ten servers behind one IP with `verify` (DW16)
 *   check      bytes of a check, profiles classic and pq
 *   gone       one, then two of the three nets are gone at once (DQ5)
 *   clock      a node whose clock is wrong (DV13)
 */
import { createIdentity, peerIdText, type Profile } from "../js/src/identity.ts";
import { createRoot } from "../js/src/roots.ts";
import { addHost, addNat, APP_KEY, countUdp, createServer, easyTarget, everyoneFinds, HOUR, inTables, LANGS, NETS, noonOfTomorrow, openDhtWorld, PORT, reached, ready, removeHosts, setClocks, short, startAttack, startContacts, startServer, startServers, statusOf, stopServer, takeUdp, untilAllFound, type DhtWorld, type Server, type Udp } from "./dht-world.ts";
import { closeWorld, kill, ns, nsh, rules, sh, sleep, work, type Json } from "./nat-world.ts";

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const print = (name: string, result: unknown) => console.log(`${name}  ${JSON.stringify(result)}`);
const sum = (n: number[]) => n.reduce((a, b) => a + b, 0);
const spread = (n: number[]) => [...n].sort((a, b) => a - b).filter((_, i, all) => i === 0 || i === all.length >> 1 || i === all.length - 1);
const newRoot = (profile: Profile = "classic") => createRoot(random(32), profile);
const stranger = () => peerIdText(createIdentity(random(32), "classic").peerId);

// --- TCP -----------------------------------------------------------------------------------------

type Tcp = { opened: number; accepted: number; sent: number; received: number };
async function countTcp(w: DhtWorld, name: string): Promise<void> {
	const ipt = `ip netns exec ${ns(w, name)} iptables`;
	await sh([["TCPO", "OUTPUT"], ["TCPI", "INPUT"]].map(([chain, hook]) => `${ipt} -N ${chain}; ${ipt} -I ${hook} 1 -p tcp -j ${chain}; ${ipt} -A ${chain} -p tcp --syn -j RETURN; ${ipt} -A ${chain} -j RETURN`).join("\n"));
}
async function takeTcp(w: DhtWorld, name: string): Promise<Tcp> {
	const read = async (chain: string) => rules(await nsh(w, name, `iptables -nvx -L ${chain} -Z`));
	const [o, i] = [await read("TCPO"), await read("TCPI")];
	return { opened: o[0]!.packets, accepted: i[0]!.packets, sent: o[0]!.bytes + o[1]!.bytes, received: i[0]!.bytes + i[1]!.bytes };
}

// --- bytes of a search ---------------------------------------------------------------------------

const per = (u: Udp, n: number) => ({ requests: +(sum(u.out) / n).toFixed(1), sent: Math.round(u.sent / n), received: Math.round(u.received / n), both: Math.round((u.sent + u.received) / n) });

async function search(w: DhtWorld): Promise<void> {
	await startServers(w);
	await ready(w.servers);
	await untilAllFound(w.servers, w.servers, 60_000);
	const clients: Server[] = [];
	for (const [i, paths] of [1, 3].entries())
		for (const [k, lang] of LANGS.entries()) {
			const name = `c${i}${k}`;
			await addHost(w, name, 2, [60 + 3 * i + k]);
			await countUdp(w, name);
			const c = await createServer(w, name, { lang, ip: `${NETS[2]}.${60 + 3 * i + k}`, dht: { mode: "client", paths } });
			clients.push(c);
			await startServer(w, c);
			await ready([c]);
			await sleep(2000);
			const start = await takeUdp(w, name);
			const { contacts } = await statusOf(c);
			const known = await everyoneFinds([c], w.servers);
			const found = await takeUdp(w, name);
			for (let n = 0; n < 20; n++) await c.send(`lookup ${stranger()}`);
			const unknown = await takeUdp(w, name);
			print(`search: client ${lang}, ${paths} path${paths > 1 ? "s" : ""}`, { contacts, start: per(start, 1), found: per(found, known.asked), foundOf: `${known.found}/${known.asked}`, medianMs: known.medianMs, unknown: per(unknown, 20) });
		}
	// what the searches of the others cost one server of each language
	const some = w.servers.slice(3, 6);
	await Promise.all(some.map((s) => countUdp(w, s.name)));
	const f = await everyoneFinds(w.servers.filter((s) => !some.includes(s)), w.servers);
	const load = await Promise.all(some.map((s) => takeUdp(w, s.name)));
	print("search: load of one server", { searches: f.asked, perSearch: load.map((u) => ({ asked: +(sum(u.in) / f.asked).toFixed(2), both: Math.round((u.sent + u.received) / f.asked) })) });
	// 46 minutes later every entry goes out again
	const names = ["c00", "c01", "c02", "c10", "c11", "c12"];
	await Promise.all(names.map((c) => takeUdp(w, c)));
	await Promise.all([...w.servers, ...clients].map((s) => s.send(`clock ${46 * 60_000}`)));
	await sleep(5000);
	print("search: publishing once, clients with 1 and 3 paths", (await Promise.all(names.map((c) => takeUdp(w, c)))).map((u) => per(u, 1)));
	print("search: memory, RSS of the servers in MB (median)", await memory());
}

/** RSS of the drivers by language. */
async function memory(): Promise<Json> {
	const list = (await sh(`for p in /proc/[0-9]*; do [ -r $p/status ] && echo "$(tr '\\0' ' ' < $p/cmdline) $(awk '/VmRSS/{print $2}' $p/status)"; done 2>/dev/null || true`)).split("\n").filter((l) => l.includes(" serve "));
	const of = (key: string) => list.filter((l) => l.includes(key)).map((l) => Math.round(Number(l.trim().split(" ").at(-1)) / 1024));
	const all = { ts: of("dhttest.ts"), go: of("dhttest-go"), rust: of("dhttest-rust") };
	const free = (await sh("awk '/MemAvailable/{print $2}' /proc/meminfo")).trim();
	return { ...Object.fromEntries(Object.entries(all).map(([k, v]) => [k, spread(v)])), sum: sum(Object.values(all).flat()), availableInVm: Math.round(Number(free) / 1024) };
}

// --- attackers in several subnets ----------------------------------------------------------------

const subnets = (paths: number, count: number, nets: number, spread = false, rounds = 1) => async (w: DhtWorld): Promise<void> => {
	await startServers(w, 7, { paths });
	await ready(w.servers);
	const noon = noonOfTomorrow();
	const wanted = easyTarget(w, Date.now() + noon);
	const others = w.servers.filter((s) => s !== wanted);
	await setClocks(w.servers, noon);
	await untilAllFound(w.servers, w.servers, 60_000);
	const a = await startAttack(w, wanted, Date.now() + noon, { count, subnets: nets, spread });
	await a.command(`clock ${noon}`);
	await a.command("go");
	await sleep(12_000);
	const known = await repeated(others, wanted, rounds);
	const later = noon + HOUR + 60_000; // the entries from before are over
	await Promise.all([setClocks(w.servers, later), a.command(`clock ${later}`)]);
	await sleep(8000);
	const { stores } = await a.command("stats");
	const fresh = await repeated(others, wanted, rounds);
	const rest = await everyoneFinds(w.servers, others);
	const tables = await inTables(a);
	print(`subnets: ${paths} path${paths > 1 ? "s" : ""}, ${count} attackers in ${nets} × /24${spread ? ", spread on the buckets of all servers" : ""}`, { fromBefore: `${known.found}/${known.asked}`, found: `${fresh.found}/${fresh.asked}`, medianMs: fresh.medianMs, published: (await statusOf(wanted)).published, storesAtAttackers: stores, namedNearest: tables, otherEntries: `${rest.found}/${rest.asked}` });
};
async function repeated(from: Server[], wanted: Server, rounds: number): Promise<{ asked: number; found: number; medianMs: number }> {
	const all = [];
	for (let i = 0; i < rounds; i++) all.push(await everyoneFinds(from, [wanted]));
	return { asked: sum(all.map((f) => f.asked)), found: sum(all.map((f) => f.found)), medianMs: all[0]!.medianMs };
}
/** Attackers and their /24. */
const SUBNETS = [[30, 1], [30, 2], [30, 3], [30, 4], [30, 8], [12, 4], [12, 8]] as const;

// --- many nodes behind one NAT -------------------------------------------------------------------

const nat = (n: number) => async (w: DhtWorld): Promise<void> => {
	await startServers(w);
	await ready(w.servers);
	const names = Array.from({ length: n }, (_, i) => `n${i}`);
	await addNat(w, "nat1", 0, 1, 1, "eim", names);
	// with nothing to publish there would be no `store`: each has a port at the NAT (which leads nowhere)
	const address = (i: number) => `/ip4/${NETS[0]}.1/tcp/${5000 + i}`;
	const list = await Promise.all(names.map((name, i) => createServer(w, name, { lang: LANGS[(i % 2) + 1]!, ip: `10.0.1.${10 + i}`, dht: { mode: "client" }, more: { announce: [address(i)] } })));
	const t = Date.now();
	await Promise.all(list.map((s) => startServer(w, s)));
	const published = async () => (await Promise.all(list.map(statusOf))).map((s) => s.published).sort((a, b) => a - b);
	const readyMs = await ready(list).catch((e: Error) => e.message);
	const atOnce = spread(await published());
	const findClients = async () => (await Promise.all(list.map(async (c, i) => (await w.servers[i % w.servers.length]!.send(`lookup ${c.peer}`)) === address(i)))).filter(Boolean).length;
	const findable = await findClients();
	// one search per node and second, then as fast as they can
	const slow: Array<[boolean, number]> = [];
	await Promise.all(
		list.map(async (c, i) => {
			await sleep((1000 * i) / n);
			for (let k = 0; k < 8; k++) {
				const [t0, s] = [Date.now(), w.servers[(i + k) % w.servers.length]!];
				slow.push([(await c.send(`lookup ${s.peer}`)) === s.address, Date.now() - t0]);
				await sleep(Math.max(0, 1000 - (Date.now() - t0)));
			}
		}),
	);
	const ms = slow.map((x) => x[1]).sort((a, b) => a - b);
	const [t0, fast] = [Date.now(), await everyoneFinds(list, w.servers.slice(0, 7))];
	const seconds = (Date.now() - t0) / 1000;
	print(`nat: ${n} clients behind one NAT`, {
		readyMs,
		published: atOnce,
		findable: `${findable}/${n}`,
		onePerSecond: { found: `${slow.filter((x) => x[0]).length}/${slow.length}`, medianMs: ms[ms.length >> 1], maxMs: ms.at(-1) },
		flatOut: { found: `${fast.found}/${fast.asked}`, perSecond: Math.round(fast.asked / seconds), medianMs: fast.medianMs, maxMs: fast.maxMs },
		later: { afterS: Math.round((Date.now() - t) / 1000), published: spread(await published()), findable: `${await findClients()}/${n}` },
	});
};

// --- two IPs on 0.0.0.0 --------------------------------------------------------------------------

async function addresses(w: DhtWorld): Promise<void> {
	await addHost(w, "x", 2, [80, 81, 82, 83, 84, 85]);
	for (const [i, lang] of LANGS.entries()) {
		const ip = (k: number) => `${NETS[1]}.${60 + 2 * i + k}`;
		await addHost(w, `d${i}`, 1, [60 + 2 * i, 61 + 2 * i]);
		const s = await createServer(w, `d${i}`, { lang, ip: ip(0), listen: `/ip4/0.0.0.0/tcp/${PORT}`, dht: { bootstrap: [] } });
		await startServer(w, s);
		const result: Json = {};
		for (const [k, what] of [[0, "first"], [1, "second"]] as const) {
			const c = await createServer(w, `x${i}${k}`, { lang, ip: `${NETS[2]}.${80 + 2 * i + k}`, dht: { mode: "client", bootstrap: [`/ip4/${ip(k)}/udp/${PORT}`] } });
			await startServer(w, c, "x");
			await sleep(4000);
			result[what] = (await statusOf(c)).state;
		}
		print(`addresses: ${lang} on 0.0.0.0 with two IPs, asked at the`, result);
	}
}

// --- a recorded packet ---------------------------------------------------------------------------

async function replay(w: DhtWorld): Promise<void> {
	await startServers(w);
	await ready(w.servers);
	await sleep(5000);
	await addHost(w, "v", 0, [99]);
	await countUdp(w, "v");
	await addHost(w, "e", 2, [70]);
	const [e, victim] = [ns(w, "e"), `${NETS[0]}.99`];
	await sh(`ip netns exec ${e} sysctl -qw net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.eth0.rp_filter=0; ip -n ${e} link add d0 type dummy; ip -n ${e} link set d0 up; ip -n ${e} addr add ${victim}/32 dev d0`);
	const sent = JSON.parse(await nsh(w, "e", `node ${work}/interop/dht-replay.ts ${APP_KEY} ${victim} ${w.servers.map((s) => `${s.ip}:${s.port}`).join(" ")}`)) as { packets: number; bytes: number };
	await sleep(1000);
	const soon = await takeUdp(w, "v");
	await sleep(15_000);
	const later = await takeUdp(w, "v");
	print("replay: one packet, twice to 21 servers, for a victim", { sent, victimGets: { answers: soon.in[2], pings: soon.in[0], bytes: soon.received }, factor: +(soon.received / sent.bytes).toFixed(2), factorOnce: +((soon.received + later.received) / (sent.bytes / 2)).toFixed(2), later: { packets: sum(later.in), bytes: later.received } });
}

// --- verify --------------------------------------------------------------------------------------

async function flood(w: DhtWorld): Promise<void> {
	await startServers(w);
	await ready(w.servers);
	for (const [i, tcp] of (["hold", "close"] as const).entries()) {
		const wanted = easyTarget(w, Date.now());
		const a = await startAttack(w, wanted, Date.now(), { tcp });
		await a.command("go");
		await a.command("stats");
		await sleep(5000);
		const ip = `${NETS[2]}.${90 + i}`;
		await addHost(w, `n${i}`, 2, [90 + i]);
		const s = await createServer(w, `n${i}`, { lang: LANGS[i]!, ip });
		await startServer(w, s);
		const readyMs = await ready([s]).catch((e: Error) => e.message);
		const known = await reached("the new server is found by all", 60_000, async () => (await everyoneFinds(w.servers, [s])).wrong.length === 0).catch((e: Error) => e.message);
		const f = await everyoneFinds(w.servers, w.servers);
		await sleep(45_000);
		const st = (await a.command("stats")) as { connections: number; most: number; perServer: Record<string, number> };
		const { verified, contacts } = await statusOf(s);
		print(`flood: 30 attackers ${tcp === "hold" ? "hold every connection" : "close every connection at once"}`, { connections: st.connections, mostAtOnce: st.most, perServer: Object.fromEntries(LANGS.map((l) => [l, [...w.servers, s].filter((x) => x.lang === l).map((x) => st.perServer[x.ip] ?? 0)])), newServer: { readyMs, foundByAllMs: known, contacts, verified }, meanwhile: short(f) });
		await a.stop();
	}
}

async function crowd(w: DhtWorld): Promise<void> {
	for (const [i, [what, perSubnet, silent]] of ([["as by default", 2, false], ["without a limit per subnet", 0, false], ["the same with a silent one among them", 0, true]] as const).entries()) {
		w.servers = [];
		await startServers(w, 1, { perSubnet });
		await ready(w.servers);
		const [host, ip] = [`m${i}`, `${NETS[2]}.${77 + i}`];
		await addHost(w, host, 2, [77 + i]);
		const list = await Promise.all(Array.from({ length: 10 }, (_, k) => createServer(w, host, { lang: LANGS[k % 3]!, ip, port: PORT + k, dht: { port: PORT + k, perSubnet } })));
		const a = silent ? await startAttack(w, w.servers[0]!, Date.now(), { tcp: "hold", at: { host, ip, port: 4200 } }) : undefined;
		const t0 = Date.now();
		await Promise.all(list.map((s) => startServer(w, s, host)));
		await a?.command("go");
		const all = [...w.servers, ...list];
		const readyMs = await ready(all).catch((e: Error) => e.message);
		const f = await untilAllFound(all, all, 60_000);
		const foundAfterMs = Date.now() - t0;
		const verified = async () => (await Promise.all(all.map(statusOf))).map((s) => s.verified ?? 0);
		const full = perSubnet ? undefined : await reached("everyone has verified everyone", 90_000, async () => (await verified()).every((n) => n === all.length - 1)).then(() => Date.now() - t0, (e: Error) => e.message);
		print(`crowd: ten servers behind one IP and three others, ${what}`, { readyMs, ...short(f), foundAfterMs, ...(full === undefined ? {} : { allVerifiedMs: full }), verified: spread(await verified()) });
		await a?.stop();
		await Promise.all(all.map((s) => kill(s.proc!)));
		await removeHosts(w, [host, ...w.servers.map((s) => s.name)]);
	}
}

const check = (profile: Profile) => async (w: DhtWorld): Promise<void> => {
	for (const [i, [a, b]] of ([["ts", "go"], ["go", "rust"], ["rust", "ts"]] as const).entries()) {
		const make = async (k: number, lang: "ts" | "go" | "rust") => {
			const [name, host] = [`q${i}${k}`, 40 + 2 * i + k];
			await addHost(w, name, k, [host]);
			await Promise.all([countTcp(w, name), countUdp(w, name)]);
			return createServer(w, name, { lang, ip: `${NETS[k]}.${host}`, id: createIdentity(random(32), profile), dht: { bootstrap: k ? [`/ip4/${NETS[0]}.${40 + 2 * i}/udp/${PORT}`] : [] } });
		};
		const [s, c] = [await make(0, a), await make(1, b)];
		await startServer(w, s);
		await sleep(1000);
		await startServer(w, c);
		await reached("verified", 30_000, async () => (await statusOf(c)).verified === 1 && (await statusOf(s)).verified === 1);
		await sleep(12_000); // until the connection is closed
		const [tcp, udp] = [await takeTcp(w, c.name), await takeUdp(w, c.name)];
		print(`check: ${profile}, ${b} asks ${a}`, { connections: tcp.opened + tcp.accepted, tcp: { sent: tcp.sent, received: tcp.received, both: tcp.sent + tcp.received }, udpOfStart: udp.sent + udp.received });
		await Promise.all([stopServer(w, s), stopServer(w, c)]);
	}
};

// --- servers that are gone, wrong clock ----------------------------------------------------------

async function gone(w: DhtWorld): Promise<void> {
	await startServers(w);
	await ready(w.servers);
	await untilAllFound(w.servers, w.servers, 60_000);
	for (const net of [2, 1]) {
		await Promise.all(w.servers.filter((s) => s.ip.startsWith(`${NETS[net]}.`)).map((s) => kill(s.proc!)));
		w.servers = w.servers.filter((s) => !s.ip.startsWith(`${NETS[net]}.`));
		const f = await everyoneFinds(w.servers, w.servers);
		print(`gone: ${21 - w.servers.length} of 21 servers gone at once`, { left: w.servers.length, ...short(f), secondTime: short(await everyoneFinds(w.servers, w.servers)) });
	}
}

async function clock(w: DhtWorld): Promise<void> {
	await addHost(w, "a", 0, [30]);
	for (const [i, lang] of LANGS.entries()) {
		const contact = [`/ip4/${NETS[0]}.30/udp/${PORT + i}`];
		const a = await createServer(w, "a", { lang, ip: `${NETS[0]}.30`, port: PORT + i, dht: { bootstrap: [], port: PORT + i } });
		await addHost(w, `b${i}`, 1, [30 + i]);
		const b = await createServer(w, `b${i}`, { lang, ip: `${NETS[1]}.${30 + i}`, dht: { bootstrap: contact } });
		await startServer(w, b);
		await b.send("clock 90000");
		await startServer(w, a, "a");
		await sleep(12_000);
		const wrong = (await statusOf(b)).state;
		await b.send("clock 0");
		const rightAfterMs = await reached("ready", 60_000, async () => (await statusOf(b)).state === "ready");
		print(`clock: ${lang} 90 s ahead`, { wrong, rightAfterMs });
	}
}

// -------------------------------------------------------------------------------------------------

type Part = [string, (w: DhtWorld) => Promise<void>, Profile?];
/** The parts; with a profile the servers have `verify` and a root of this profile. */
const PARTS: Part[] = [
	["search", search],
	...[1, 3].flatMap((paths) => SUBNETS.map(([count, nets]): Part => [`subnets ${paths} ${count}x${nets}`, subnets(paths, count, nets)])),
	...[1, 2, 3].flatMap((run) => [1, 3].flatMap((paths) => [[12, 4], [30, 4], [30, 3]].map(([count, nets]): Part => [`rate ${paths} ${count}x${nets} ${run}`, subnets(paths, count!, nets!, false, 5)]))),
	...[1, 2, 4].map((nets): Part => [`spread ${nets}`, subnets(1, 30, nets, true)]),
	...[2, 10, 30, 90].map((n): Part => [`nat ${n}`, nat(n)]),
	["addresses", addresses],
	["replay", replay],
	["flood", flood, "classic"],
	["crowd", crowd, "classic"],
	["check classic", check("classic"), "classic"],
	["check pq", check("pq"), "pq"],
	["gone", gone],
	["clock", clock],
];

/** The parts whose name contains one of these texts (several with |). */
export async function measure(only?: string): Promise<void> {
	let failed = 0;
	for (const [i, [name, run, root]] of PARTS.entries()) {
		if (only !== undefined && !only.split("|").some((t) => name.includes(t))) continue;
		const w = await openDhtWorld(`w${i + 1}`, root && newRoot(root));
		try {
			await run(w);
		} catch (e) {
			failed++;
			console.log(`FAIL ${name}  ${e instanceof Error ? e.stack : String(e)}`);
		} finally {
			await closeWorld(w);
		}
	}
	if (failed) process.exitCode = 1;
}

/** Bytes of a server and a client of each language that do nothing by themselves, every ten minutes. */
export async function idle(minutes: number): Promise<void> {
	const w = await openDhtWorld("w1");
	try {
		await startServers(w);
		const clients: Server[] = [];
		for (const [i, lang] of LANGS.entries()) {
			await addHost(w, `c${i}`, 2, [60 + i]);
			clients.push(await createServer(w, `c${i}`, { lang, ip: `${NETS[2]}.${60 + i}`, dht: { mode: "client", bootstrap: startContacts() } }));
		}
		await Promise.all(clients.map((c) => startServer(w, c)));
		const watched = [...w.servers.slice(3, 6), ...clients];
		await Promise.all(watched.flatMap((s) => [countUdp(w, s.name), countTcp(w, s.name)]));
		await ready([...w.servers, ...clients]);
		await sleep(150_000); // until the network has settled (DV1)
		const total = new Map(watched.map((s) => [s.name, { sent: 0, received: 0, tcp: 0 }]));
		await Promise.all(watched.flatMap((s) => [takeUdp(w, s.name), takeTcp(w, s.name)]));
		const t0 = Date.now();
		for (let passed = 0; passed < minutes; ) {
			const step = Math.min(10, minutes - passed);
			passed += step;
			await sleep(t0 + passed * 60_000 - Date.now());
			for (const s of watched) {
				const [u, tcp] = [await takeUdp(w, s.name), await takeTcp(w, s.name)];
				const t = total.get(s.name)!;
				t.sent += u.sent;
				t.received += u.received;
				t.tcp += tcp.sent + tcp.received;
				print(`idle ${passed} min: ${clients.includes(s) ? "client" : "server"} ${s.lang}`, { packetsOut: sum(u.out), packetsIn: sum(u.in), sent: u.sent, received: u.received });
			}
		}
		for (const s of watched) {
			const t = total.get(s.name)!;
			const kb = (n: number) => +(((n / 1024) * 60) / minutes).toFixed(1);
			print(`idle: ${clients.includes(s) ? "client" : "server"} ${s.lang}, KB per hour`, { sent: kb(t.sent), received: kb(t.received), both: kb(t.sent + t.received), tcp: kb(t.tcp), contacts: (await statusOf(s)).contacts });
		}
		print("idle: all servers find each other afterwards", short(await everyoneFinds(w.servers, w.servers)));
	} finally {
		await closeWorld(w);
	}
}
