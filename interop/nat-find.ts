/**
 * Acceptance of the connection manager (PLANUNG step 4f.8) in the NAT test environment: nodes
 * that know nothing but a peer ID, kept peers, mDNS, a network change and the bytes while
 * idle. The drivers run with `watch` (nattest) and report every state with its time.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { acctSetup, acctTake, command, config, first, kill, NODES, ns, nsh, publicSide, rules, sh, sleep, start, until, work, type Driver, type Engine, type Json, type Scenario, type StateLine, type World } from "./nat-world.ts";

/** What `nattest init` prints. */
export type Init = { peers: Record<string, string>; relay: string; tickets: Record<string, string> };

/** Writes the node folders (`nattest init`). */
export async function initNodes(): Promise<Init> {
	const init = JSON.parse(await sh(`${work}/nattest-rust init ${NODES}`)) as Init;
	// the default of 5 ms wall-clock time for the rights is too little under load: a wrong 403 (A.5)
	for (const h of readdirSync(NODES)) {
		const p = `${NODES}/${h}/node.json`;
		const c = JSON.parse(readFileSync(p, "utf8")) as Json;
		writeFileSync(p, JSON.stringify({ ...c, limits: { ...(c.limits as Json | undefined), datalogTimeMs: 1000 } }));
	}
	return init;
}

/** A and B with a reservation at R hold it after this time (AM4). */
const SETTLE_MS = 3_000;

/** The states of the peer that the driver has reported since then. */
export const of = (d: Driver, peer: string, since = 0) => d.states.filter((s) => s.peer === peer && s.at >= since);
export const names = (l: StateLine[]) => l.map((s) => s.state).join(" ");
/** Waits for a state of the peer at or after `since`. */
export const state = (d: Driver, peer: string, want: string, ms: number, since = 0) => until(d, `state ${want}`, ms, () => of(d, peer, since).find((s) => s.state === want));
/** The next state `want` after the line `l`, also in the same millisecond. */
export const after = (d: Driver, l: StateLine, want: string, ms: number) => until(d, `state ${want}`, ms, () => of(d, l.peer).slice(of(d, l.peer).indexOf(l) + 1).find((s) => s.state === want));
/** The last reported state of the peer. */
const now = (d: Driver, peer: string) => of(d, peer).at(-1)?.state ?? "idle";
type Conns = { at: number; conns: Array<{ via: string; addr: string | null }> };
export const conns = async (d: Driver, peer: string) => (await command(d, `conns ${peer}`)) as Conns;
export const echo = async (d: Driver, peer: string) => {
	const r = await command(d, `echo ${peer}`);
	if (r.echo !== true) console.error(`     echo ${d.name} → ${peer.slice(0, 9)}: ${JSON.stringify(r)}`);
	return r.echo === true;
};
/** Polls until `get` returns something, at most `ms`. */
export async function poll<T>(what: string, ms: number, every: number, get: () => Promise<T | undefined>): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await get();
		if (v !== undefined) return v;
		if (Date.now() > end) throw new Error(`no ${what} within ${ms / 1000} s`);
		await sleep(every);
	}
}
/** Waits until one connection to the peer is left; returns it and when. */
export const single = (d: Driver, peer: string) =>
	poll("single connection", 10_000, 10, async () => {
		const c = await conns(d, peer);
		return c.conns.length === 1 ? { at: c.at, ...c.conns[0]! } : undefined;
	});

/** A node like in normal operation: the manager punches by itself (nattest init switches it
 * off for A); `keep` and `mdns` as given. */
function node(w: World, dir: string, o: { keep?: string[]; mdns?: boolean } = {}): void {
	config(w, dir, (c) => {
		delete c.connect;
		delete c.mdns; // off by default (VM22)
		if (o.keep) c.connect = { keep: o.keep };
		if (o.mdns) c.mdns = true;
	});
}

/** Starts B and A; both are connected to R, which may take longer under load. */
async function startPair(w: World, p: Init, a: Engine, b: Engine): Promise<{ a: Driver; b: Driver }> {
	const db = start(w, "b", b, "b", ["watch"]);
	await first(db);
	const da = start(w, "a", a, "a", ["watch"]);
	await first(da);
	await Promise.all([state(da, p.peers.r!, "direct", 20_000), state(db, p.peers.r!, "direct", 20_000)]);
	return { a: da, b: db };
}

/** `find` of A; a failure ends the scenario with its reason. */
async function find(d: Driver, peer: string): Promise<Json> {
	const f = await command(d, `find ${peer}`);
	if (f.find !== true) throw new Error(`${d.name}: find: ${f.error}`);
	return f;
}

const ENG: Engine[] = ["go", "rust", "ts"];
/** Every language once as A and once as B. */
const RING: Array<[Engine, Engine]> = [["go", "rust"], ["rust", "ts"], ["ts", "go"]];

/** (1) A knows only the peer ID of B: `$lookup` at R, over R, then direct by itself. */
function findDirect(p: Init, a: Engine, b: Engine): Scenario {
	const B = p.peers.b!;
	return {
		name: `find eim: A ${a} → B ${b}, erst Relay, dann direkt`,
		world: { kind: "eim" },
		run: async (w) => {
			node(w, "a");
			node(w, "b");
			await publicSide(w);
			const d = await startPair(w, p, a, b);
			await sleep(SETTLE_MS);
			await acctSetup(w);
			const f = await find(d.a, B);
			const t0 = Number(f.start);
			const relayed = await state(d.a, B, "relayed", 1_000, t0);
			const direct = await state(d.a, B, "direct", 30_000, t0);
			const left = await single(d.a, B);
			const ok = await echo(d.a, B);
			const states = names(of(d.a, B, t0));
			const closedMs = left.at - direct.at;
			const back = await echo(d.b, p.peers.a!); // B uses the same connection
			const result = { relayedMs: relayed.at - t0, directMs: direct.at - t0, relayClosedMs: closedMs, via: left.via, addr: left.addr, echo: ok, echoBack: back, states, statesB: names(of(d.b, p.peers.a!)), bytes: await acctTake(w) };
			return { ok: f.find === true && f.via === "relay" && ok && back && left.via === "direct" && String(left.addr).startsWith("203.0.113.2") && closedMs < 1_000 && states === "connecting relayed punching direct" && !result.statesB.includes("punching"), result };
		},
	};
}

/** (2) Symmetric NAT: stays relayed, echo goes on, no hole punching after the 3 attempts. */
function findSym(p: Init, a: Engine, b: Engine): Scenario {
	const B = p.peers.b!;
	return {
		name: `find sym: A ${a} → B ${b}, bleibt beim Relay`,
		world: { kind: "sym" },
		run: async (w) => {
			node(w, "a");
			node(w, "b");
			await publicSide(w);
			const d = await startPair(w, p, a, b);
			await sleep(SETTLE_MS);
			await acctSetup(w);
			const f = await find(d.a, B);
			const t0 = Number(f.start);
			const relayed = await state(d.a, B, "relayed", 1_000, t0);
			const punching = await state(d.a, B, "punching", 5_000, t0);
			const during = await echo(d.a, B);
			const back = await after(d.a, punching, "relayed", 40_000);
			const tries = await acctTake(w);
			// longer than one attempt (5 s) takes: nothing more goes to B's NAT
			await sleep(12_000);
			const later = await echo(d.a, B);
			const quiet = await acctTake(w);
			const states = names(of(d.a, B, t0));
			const result = { relayedMs: relayed.at - t0, punchMs: back.at - punching.at, echoDuring: during, echoAfter: later, states, conns: (await conns(d.a, B)).conns, bytes: { punch: tries, after: quiet } };
			return { ok: f.via === "relay" && during && later && states === "connecting relayed punching relayed" && result.conns.length === 1 && tries.peer > 0 && quiet.peer === 0, result };
		},
	};
}

/** `admin.status` of the peer until the reservation holds and the kept peers are connected. */
const reserved = (d: Driver, peer: string, ms: number) =>
	poll(`reservation of ${peer.slice(0, 8)}`, ms, 250, async () => {
		const s = await command(d, `status ${peer}`);
		const connected = Object.values((s.keep ?? {}) as Record<string, string>).every((x) => ["direct", "relayed", "punching"].includes(x));
		return s.status === true && (s.relays as boolean[]).length === 1 && (s.relays as boolean[])[0] && connected ? { at: Date.now(), keep: s.keep as Json } : undefined;
	});

/** (3) A keeps B, H1 and H2; R and the helpers restart: everything is back by itself. */
function keepRestart(p: Init, a: Engine, b: Engine, kind: "sym" | "eim"): Scenario {
	const { a: A, b: B, h1: H1, h2: H2 } = p.peers as Record<"a" | "b" | "h1" | "h2", string>;
	const want = kind === "sym" ? "relayed" : "direct";
	return {
		name: `keep ${kind}: A ${a} hält B ${b}, H1, H2; Relay und Helfer neu`,
		world: { kind },
		run: async (w) => {
			node(w, "a", { keep: [B, p.tickets.h1!, p.tickets.h2!] });
			node(w, "b");
			const pub = await publicSide(w);
			const d = await startPair(w, p, a, b);
			// sym: until the 3 attempts are over
			const t0 = d.a.states[0]?.at ?? Date.now();
			const up = kind === "sym" ? await after(d.a, await state(d.a, B, "punching", 20_000), want, 40_000) : await state(d.a, B, want, 40_000);
			await Promise.all([state(d.a, H1, "direct", 10_000), state(d.a, H2, "direct", 10_000)]);
			await Promise.all([reserved(d.a, B, 15_000), reserved(d.b, A, 15_000)]);
			const down = Date.now();
			// R and H1 die, H2 stops cleanly ($goaway)
			await Promise.all([kill(pub.r.proc), kill(pub.h1.proc), kill(pub.h2.proc, "clean")]);
			await sleep(5_000);
			const mid = { b: now(d.a, B), h1: now(d.a, H1), h2: now(d.a, H2) };
			const t1 = Date.now();
			await publicSide(w);
			const started = Date.now();
			const since = down;
			const [h1, h2] = await Promise.all([state(d.a, H1, "direct", 60_000, since), state(d.a, H2, "direct", 60_000, since)]);
			const again = kind === "sym" ? (await state(d.a, B, "relayed", 60_000, since)).at : t1;
			const [rb, ra] = await Promise.all([reserved(d.a, B, 60_000), reserved(d.b, A, 60_000)]);
			const ok = await echo(d.a, B);
			const states = names(of(d.a, B, since));
			const result = {
				firstMs: up.at - t0,
				downMs: started - down,
				middle: mid,
				backMs: { b: kind === "sym" ? again - started : 0, h1: h1.at - started, h2: h2.at - started, reservedB: rb.at - started, reservedA: ra.at - started },
				echo: ok,
				statesB: states,
				keep: ra.keep,
			};
			// eim: the direct connection does not notice the restart
			return { ok: ok && mid.h1 !== "direct" && mid.h2 !== "direct" && (kind === "sym" ? mid.b !== "relayed" : states === ""), result };
		},
	};
}

/**
 * Counts the UDP packets sent by a and b: mDNS questions and answers, nodes send nothing else
 * over UDP. Not by port: the answers of Go come from a port of their own.
 */
async function mdnsCount(w: World): Promise<void> {
	for (const h of ["a", "b"])
		for (const t of ["iptables", "ip6tables"])
			await sh(`ip netns exec ${ns(w, h)} ${t} -N MDNS; ip netns exec ${ns(w, h)} ${t} -I OUTPUT 1 -j MDNS
ip netns exec ${ns(w, h)} ${t} -A MDNS -p udp`);
}
async function mdnsSent(w: World): Promise<Record<"a" | "b", number>> {
	const sent = { a: 0, b: 0 };
	for (const h of ["a", "b"] as const) for (const t of ["iptables", "ip6tables"]) for (const r of rules(await nsh(w, h, `${t} -nvxL MDNS`))) sent[h] += r.packets;
	return sent;
}

/**
 * (4) A and B behind the same router: with mDNS over the LAN, without it no mDNS packet. With
 * mDNS it runs alone: the answers of mDNS and `$lookup` race, and the relay wins if mDNS is late.
 */
function lan(p: Init, a: Engine, b: Engine, mdns: boolean): Scenario {
	const B = p.peers.b!;
	return {
		name: `LAN ${mdns ? "mit" : "ohne"} mDNS: A ${a} → B ${b}`,
		world: { kind: "eim", lan: true },
		alone: mdns,
		run: async (w) => {
			node(w, "a", { mdns });
			node(w, "b", { mdns });
			await mdnsCount(w);
			await publicSide(w);
			const d = await startPair(w, p, a, b);
			await sleep(SETTLE_MS);
			const f = await find(d.a, B);
			const t0 = Number(f.start);
			const direct = await state(d.a, B, "direct", 30_000, t0);
			const left = await single(d.a, B);
			const ok = await echo(d.a, B);
			const states = names(of(d.a, B, t0));
			const sent = await mdnsSent(w);
			const result = { via: f.via, directMs: direct.at - t0, addr: left.addr, echo: ok, states, mdnsPackets: sent };
			const inLan = ok && left.via === "direct" && String(left.addr).startsWith("10.0.1.11");
			return { ok: inLan && (mdns ? states === "connecting direct" && sent.a > 0 && sent.b > 0 : states === "connecting relayed punching direct" && sent.a === 0 && sent.b === 0), result };
		},
	};
}

/**
 * (5) A gets another IP: it notices after 5 to 10 s, ends the connections from the old address, and
 * the kept peers and the reservation are back at once. The old connection to B is older than 20 s: B
 * would refuse a new one next to a younger one until that time is over (5.2, NW5; the tests of the
 * languages have that). B comes back over the relay and ends direct. When A and B both punch from
 * their listening port (Go and Rust on both sides), the router may still hold that port for the old
 * address of A, about 2 minutes, and give the new one another; then the first hole punching fails and
 * the next one 3 min later works (NW3).
 */
function netChange(p: Init, a: Engine, b: Engine): Scenario {
	const { a: A, b: B, h1: H1, r: R } = p.peers as Record<"a" | "b" | "h1" | "r", string>;
	const NEW = "10.0.1.77";
	const samePorts = a !== "ts" && b !== "ts";
	return {
		name: `Netzwechsel: A ${a} mit neuer IP, B ${b} und H1 wieder da`,
		world: { kind: "eim" },
		run: async (w) => {
			node(w, "a", { keep: [B, p.tickets.h1!] });
			node(w, "b");
			await publicSide(w);
			const d = await startPair(w, p, a, b);
			const [direct] = await Promise.all([state(d.a, B, "direct", 40_000), state(d.a, H1, "direct", 10_000)]);
			await Promise.all([reserved(d.a, B, 15_000), reserved(d.b, A, 15_000)]);
			await single(d.a, B);
			await sleep(Math.max(0, direct.at + 21_000 - Date.now())); // B gives up only older ones (5.2, NW5)
			const n = ns(w, "a");
			// without it some kernels remove the new address together with the old one
			await sh(`ip netns exec ${n} sysctl -qw net.ipv4.conf.all.promote_secondaries=1; ip -n ${n} addr add ${NEW}/24 dev eth0; ip -n ${n} addr del 10.0.1.10/24 dev eth0; ip -n ${n} route replace default via 10.0.1.1`);
			const t0 = Date.now();
			// connections from the new address, as the kernel sees them
			const from = async (peer: string) => (await nsh(w, "a", "ss -Htn state established")).split("\n").some((l) => l.includes(`${NEW}:`) && l.includes(`${peer}:`));
			const relayed = async () => (await conns(d.a, B)).conns.some((c) => c.via === "relay");
			const back = (what: string, there: () => Promise<boolean>) => poll(`connection from the new address to ${what}`, 120_000, 100, async () => ((await there()) ? Date.now() - t0 : undefined));
			const [b1, h1, r1] = await Promise.all([back("B", async () => (await relayed()) || (await from("203.0.113.2"))), back("H1", () => from("203.0.113.11")), back("R", () => from("203.0.113.10"))]);
			// echo over the connection the manager prefers now
			const works = async (d: Driver, peer: string) => (await poll(`echo ${peer.slice(0, 8)}`, 60_000, 100, async () => ((await echo(d, peer)) ? { at: Date.now() } : undefined))).at - t0;
			const [echoB, echoH1, echoBack] = await Promise.all([works(d.a, B), works(d.a, H1), works(d.b, A)]);
			const res = await reserved(d.b, A, 60_000);
			const settled = await poll("end of hole punching", 30_000, 100, async () => (["direct", "relayed"].includes(now(d.a, B)) && of(d.a, B, t0).some((s) => s.state === "punching") ? now(d.a, B) : undefined));
			if (settled !== "direct" && samePorts) await state(d.a, B, "direct", 240_000, t0);
			const directMs = Date.now() - t0;
			const still = (await echo(d.a, B)) && (await echo(d.b, A));
			const acted = d.a.states.find((s) => s.peer === "net" && s.at >= t0);
			const result = { noticedMs: acted ? acted.at - t0 : null, backMs: { b: b1, h1, relay: r1 }, echoMs: { b: echoB, h1: echoH1, fromB: echoBack }, reservedMs: res.at - t0, end: settled, directMs, echoEnd: still, states: names(of(d.a, B, t0)), statesH1: names(of(d.a, H1, t0)) };
			const setups = of(d.a, B, t0).filter((s) => s.state === "connecting").length; // also from the calls below
			return { ok: acted !== undefined && acted.at - t0 < 15_000 && setups <= 4 && still && now(d.a, B) === "direct" && Math.max(b1, h1, r1) < 30_000, result: { ...result, setups } };
		},
	};
}

/** Scenarios 1 to 5 of step 4f.8, the long ones first. */
export function findScenarios(p: Init): Scenario[] {
	return [
		...RING.map(([a, b]) => netChange(p, a, b)),
		...RING.map(([a, b]) => keepRestart(p, a, b, "sym")),
		keepRestart(p, "go", "rust", "eim"),
		...RING.map(([a, b]) => findSym(p, a, b)),
		...ENG.flatMap((a) => ENG.map((b) => findDirect(p, a, b))),
		...RING.map(([a, b]) => lan(p, a, b, true)),
		...RING.map(([a, b]) => lan(p, a, b, false)),
	];
}

/** TCP packets of `name` by peer, those without data (up to 68 bytes with the IP and TCP
 * headers: ACK, keepalive) apart from those with data. */
const IDLE_PEERS: Array<[string, string]> = [["R", "203.0.113.10"], ["H1", "203.0.113.11"], ["H2", "203.0.113.12"], ["other", "0.0.0.0/0"]];
async function idleSetup(w: World, h: string): Promise<void> {
	const ipt = `ip netns exec ${ns(w, h)} iptables`;
	let s = "";
	for (const [chain, hook, side] of [["IDLEO", "OUTPUT", "-d"], ["IDLEI", "INPUT", "-s"]]) {
		s += `${ipt} -N ${chain}; ${ipt} -I ${hook} 1 -p tcp -j ${chain}\n`;
		// RETURN: each packet counts once, `other` is the rest (A and B each other)
		for (const [, ip] of IDLE_PEERS) for (const len of ["0:68", "69:65535"]) s += `${ipt} -A ${chain} ${side} ${ip} -m length --length ${len} -j RETURN\n`;
	}
	await sh(s);
}
type Idle = Record<string, { empty: number; data: number; bytes: number }>;
async function idleRead(w: World, h: string): Promise<Idle> {
	const out: Idle = {};
	for (const chain of ["IDLEO", "IDLEI"]) {
		const r = rules(await nsh(w, h, `iptables -nvxL ${chain}`));
		IDLE_PEERS.forEach(([name], i) => {
			const [e, x] = [r[2 * i]!, r[2 * i + 1]!];
			const o = (out[name] ??= { empty: 0, data: 0, bytes: 0 });
			o.empty += e.packets;
			o.data += x.packets;
			o.bytes += e.bytes + x.bytes;
		});
	}
	return out;
}

/**
 * (6) Bytes while idle with `keep`: only TCP keepalive, no message, all connections stay. On
 * the connection to the relay the open reservation asks for a `$ping` after 30 s without a
 * message (5, 12.3): at most one per side, two packets each.
 */
export function idleScenarios(p: Init, minutes: number): Scenario[] {
	const { b: B, h1: H1, h2: H2 } = p.peers as Record<"b" | "h1" | "h2", string>;
	return RING.map(([a, b]) => ({
		name: `Leerlauf ${minutes} min: A ${a} hält B ${b}, H1, H2, reserviert bei R`,
		world: { kind: "eim" },
		run: async (w) => {
			node(w, "a", { keep: [B, p.tickets.h1!, p.tickets.h2!] });
			node(w, "b");
			await publicSide(w);
			const d = await startPair(w, p, a, b);
			await state(d.a, B, "direct", 40_000);
			// until the first check of the reachability is over (30 s, 12.2)
			await sleep(75_000);
			await Promise.all([idleSetup(w, "a"), idleSetup(w, "b")]);
			const t0 = Date.now();
			const zero = { a: await idleRead(w, "a"), b: await idleRead(w, "b") };
			await sleep(minutes * 60_000);
			const end = { a: await idleRead(w, "a"), b: await idleRead(w, "b") };
			const diff = (x: Idle, y: Idle) => Object.fromEntries(Object.entries(y).map(([k, v]) => [k, { empty: v.empty - x[k]!.empty, data: v.data - x[k]!.data, bytes: v.bytes - x[k]!.bytes }]));
			const got = { a: diff(zero.a, end.a), b: diff(zero.b, end.b) };
			const changed = [...d.a.states, ...d.b.states].filter((s) => s.at >= t0).length;
			const alive = (await echo(d.a, B)) && (await echo(d.a, H1)) && (await echo(d.a, H2));
			const both = [got.a, got.b];
			const held = both.flatMap((x) => Object.entries(x).filter(([k]) => k !== "R")).reduce((n, [, x]) => n + x.data, 0);
			const pings = both.every((x) => x.R!.data <= 2 * 2 * Math.ceil(minutes * 2));
			return { ok: held === 0 && pings && changed === 0 && alive && got.a.H1!.empty > 0, result: { a: got.a, b: got.b, stateChanges: changed, echo: alive } };
		},
	}));
}
