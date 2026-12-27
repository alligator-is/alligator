/**
 * QUIC behind real NATs (PLANUNG QU4.6): hole punching over UDP against TCP for each kind of router,
 * reachability and port mapping of a UDP port, and connections that go on after a network change.
 *
 *   node nat-punch.ts <work> [only <text>] [jobs <n>] [runs <n>]
 *
 * counts how often hole punching works, with nodes that listen only for TCP, only for QUIC, and for both;
 * every packet needs 20 ms between two nodes of the public net. runs: attempts for each language that dials
 * (default 3). nat-net.ts runs the scenarios below once each, with what has to come out.
 */
import { spawnSync } from "node:child_process";
import { parseMultiaddr, parsePeerIdText, ticketText } from "../js/src/main.ts";
import { conns, echo, initNodes, names, of, poll, state, type Init } from "./nat-find.ts";
import { command, config, first, ns, nsh, openWorld, closeWorld, prepare, publicSide, sh, sleep, start, until, type Driver, type Engine, type Json, type Scenario, type World, type WorldOptions } from "./nat-world.ts";

/** What the nodes listen for. */
type Over = "tcp" | "quic" | "both";
type Conns = Array<{ via: string; addr: string | null; transport: string; out: boolean }>;

const R4 = "/ip4/203.0.113.10/udp/4100/quic-v1";
/** A net that nobody has any more (RFC 7526), but that counts as public everywhere. In Rust, s2n-quic lets a
 * connection go on only if the new address has the reach of the old one: from public to public, from private
 * to private. The addresses for documentation (203.0.113) have none there. */
const PUBLIC = "192.88.99";
const R6 = "/ip6/2001:db8::10/udp/4100/quic-v1";
const H6 = "/ip6/2001:db8::11/udp/4100/quic-v1";
const quicOf = (listen: string[]) => listen.map((a) => a.replace("/tcp/4100", "/udp/4100/quic-v1"));

/** Lets a node of this world listen for TCP, for QUIC or for both. */
function listenFor(w: World, dir: string, over: Over): void {
	config(w, dir, (c) => {
		const tcp = c.listen as string[];
		c.listen = [...(over === "quic" ? [] : tcp), ...(over === "tcp" ? [] : quicOf(tcp))];
	});
}

/** The addresses of R as a relay. */
const relayOver = (p: Init, over: Over, quic = R4) => [...(over === "tcp" ? [] : [`${quic}/alg-relay/${p.peers.r}`]), ...(over === "quic" ? [] : [p.relay])];
const relayUse = (w: World, dir: string, use: string[]) => config(w, dir, (c) => (c.relay = { use }));

/** A dials B over R and punches; one JSON line of A. */
async function punch(w: World, p: Init, a: Engine, b: Engine, over: Over): Promise<Json> {
	const [da, db] = w.v6 ? ["a6", "b6"] : ["a", "b"];
	const of = (e: Engine): Over => (e === "ts" ? "tcp" : over);
	listenFor(w, "r", "both");
	for (const [dir, e] of [[da, a], [db, b]] as const) {
		listenFor(w, dir, of(e));
		relayUse(w, dir, relayOver(p, of(e)));
	}
	await first(start(w, "r", "go", "r"));
	await first(start(w, "b", b, db));
	const d = start(w, "a", a, da, ["dial", p.peers.b!, relayOver(p, of(a)).join(","), "punch", "measure"]);
	await first(d); // {"peer"}
	await first(d); // {"phase": "ready"}
	await sleep(2_500); // both have their reservations, so connections from the ports they listen at
	d.proc.stdin!.write("\n");
	const r = await first(d);
	if (r.phase !== "relay") return r;
	d.proc.stdin!.write("\n");
	return first(d);
}

/** The kinds of routers, with what has to come out for nodes that listen for both. */
const KINDS: Array<[name: string, world: WorldOptions, want: "quic" | "tcp" | "relay"]> = [
	["Port bleibt, Fremdes fällt weg", { kind: "eim" }, "quic"],
	["Port bleibt, Fremdes abgewiesen", { kind: "eim", reject: true }, "quic"],
	["anderer Port, für alle Ziele gleich", { kind: "shift" }, "quic"],
	["nur bei A anderer Port", { kind: "shift", kind2: "eim" }, "quic"],
	["nur bei B anderer Port", { kind: "eim", kind2: "shift" }, "quic"],
	["je Ziel ein anderer Port", { kind: "sym" }, "relay"],
	["nur bei A je Ziel ein anderer Port", { kind: "sym", kind2: "eim" }, "relay"],
	["nur bei B je Ziel ein anderer Port", { kind: "eim", kind2: "sym" }, "relay"],
	["IPv6 hinter einer Firewall", { kind: "sym", v6: "fw" }, "quic"],
	["bei A kein UDP", { kind: "eim", noUdp: true }, "tcp"],
];

function punchScenario(p: Init, [name, world, want]: (typeof KINDS)[number], a: Engine, b: Engine): Scenario {
	const got = a === "ts" || b === "ts" ? "tcp" : want;
	return {
		name: `quic ${name}: A ${a} → B ${b}, ${want === "relay" ? "bleibt beim Relay" : `direkt über ${got}`}`,
		world,
		run: async (w) => {
			const r = await punch(w, p, a, b, "both");
			const direct = r.direct === true && r.directEcho === true && r.directTransport === got && (!world.v6 || String(r.directAddr).includes("2001:db8:"));
			return { ok: r.relayed === true && (want === "relay" ? r.direct === false && r.relayEcho === true : direct), result: r };
		},
	};
}

/** B behind NAT2 asks miniupnpd for its ports; A dials the one for QUIC. */
function portMap(p: Init, b: Engine): Scenario {
	const B = p.peers["b-pm"]!;
	return {
		name: `quic upnp: B ${b} mit portMapping, A Go direkt`,
		world: { kind: "eim", upnp: true },
		run: async (w) => {
			listenFor(w, "b-pm", "both");
			const pb = start(w, "b", b, "b-pm");
			await first(pb);
			const forwarded = async () => (await nsh(w, "nat2", "iptables-legacy -w -t nat -S MINIUPNPD")).split("\n").filter((l) => l.includes("--dport 4100")).map((l) => / -p (\w+)/.exec(l)?.[1]).sort().join(" ");
			await poll("forwarding", 30_000, 200, async () => ((await forwarded()) === "tcp udp" ? true : undefined));
			const d = start(w, "a", "go", "a", ["dial", B, "/ip4/203.0.113.2/udp/4100/quic-v1"]);
			await first(d);
			const r = await first(d, 60_000);
			pb.proc.stdin!.end();
			await until(pb, "end", 20_000, () => (pb.ended ? true : undefined)).catch(() => {});
			const left = await forwarded();
			return { ok: r.echo === true && r.transport === "quic" && left === "", result: { ...r, left } };
		},
	};
}

/**
 * B has IPv6 behind a firewall that lets new connections to its port through, over UDP and TCP (open) or
 * only over UDP (udp). R, H1 and H2 check it; R and H1 can dial over QUIC. Only TCP makes it public, but
 * the address for QUIC goes into its record either way, and A finds it there.
 */
function reach(p: Init, b: Engine, v6: "open" | "udp"): Scenario {
	const { b: B, h1: H1, h2: H2, r: R } = p.peers as Record<"b" | "h1" | "h2" | "r", string>;
	const want = v6 === "open" ? "public" : "private";
	const own = (t: string) => `/ip6/2001:db8:2::10/${t}`;
	return {
		name: `quic ip6 ${v6 === "open" ? "Port" : "nur der UDP-Port"} freigegeben: B ${b} ${want}, A findet die Adresse`,
		world: { kind: "sym", v6 },
		run: async (w) => {
			for (const n of ["r", "h1", "a6", "b6"]) listenFor(w, n, "both");
			relayUse(w, "b6", relayOver(p, "quic", R6));
			await publicSide(w);
			const pb = start(w, "b", b, "b6", ["connect", H1, H6, "connect", H2, "/ip6/2001:db8::12/tcp/4100", "reach"]);
			await first(pb);
			const r = await first(pb, 150_000);
			const d = start(w, "a", b === "go" ? "rust" : "go", "a6", ["watch"]);
			await first(d);
			await state(d, R, "direct", 20_000);
			const f = await command(d, `find ${B}`);
			const ok = await echo(d, B);
			const { conns: c } = (await conns(d, B)) as unknown as { conns: Conns };
			const s = await command(d, `status ${B}`);
			const addrs = (s.addresses ?? []) as string[];
			const quic = addrs.includes(own("udp/4100/quic-v1"));
			const tcp = addrs.includes(own("tcp/4100"));
			const result = { reach: r.reach, addresses: addrs, find: f.via, transport: c[0]?.transport, addr: c[0]?.addr, echo: ok };
			return { ok: r.reach === want && ok && quic && tcp === (v6 === "open") && f.via === "direct" && c.length === 1 && c[0]!.transport === "quic", result };
		},
	};
}

/** H1 (QUIC or TCP) as a kept peer of A, watched on both sides. */
async function keepH1(w: World, p: Init, a: Engine, h: Engine, over: "tcp" | "quic"): Promise<{ da: Driver; dh: Driver }> {
	const { h1: H1, r: R } = p.peers as Record<"h1" | "r", string>;
	for (const n of ["r", "h1", "a"]) listenFor(w, n, "both");
	const net = w.net ?? "203.0.113";
	relayUse(w, "a", relayOver(p, over).map((a) => a.replace("203.0.113", net)));
	const ticket = ticketText({ peerId: parsePeerIdText(H1), addrs: [parseMultiaddr(`/ip4/${net}.11/${over === "quic" ? "udp/4100/quic-v1" : "tcp/4100"}`)] });
	config(w, "a", (c) => (c.connect = { keep: [ticket] }));
	await first(start(w, "r", "go", "r"));
	const dh = start(w, "h1", h, "h1", ["watch"]);
	await first(dh);
	const da = start(w, "a", a, "a", ["watch"]);
	await first(da);
	await Promise.all([state(da, H1, "direct", 20_000), state(da, R, "direct", 20_000)]);
	await sleep(1_500);
	const c = ((await conns(da, H1)) as unknown as { conns: Conns }).conns;
	if (c.length !== 1 || c[0]!.transport !== over) throw new Error(`before: ${JSON.stringify(c)}`);
	return { da, dh };
}

/** Until a call from A to the peer works again, in ms from now. */
async function worksAgain(d: Driver, peer: string, ms: number): Promise<number> {
	const t0 = Date.now();
	return poll(`echo ${peer.slice(0, 8)}`, ms, 50, async () => ((await command(d, `echo ${peer}`)).echo === true ? Date.now() - t0 : undefined));
}

/**
 * A has no network for 3 seconds and then another address. Over QUIC the connections to H1 and to the relay
 * go on. Over TCP, or if H1 does not allow it (refused), they are set up anew once the node has seen the change
 * (it looks every 5 s).
 */
function netChange(p: Init, a: Engine, h: Engine, over: "tcp" | "quic", refused = false): Scenario {
	const { a: A, h1: H1, r: R } = p.peers as Record<"a" | "h1" | "r", string>;
	return {
		name: `quic Netzwechsel (${over}${refused ? ", abgelehnt" : ""}): A ${a} ${over === "quic" && !refused ? "behält die Verbindung zu" : "verbindet sich neu mit"} H1 ${h}`,
		world: { kind: "eim", ...(refused ? {} : { net: PUBLIC }) },
		run: async (w) => {
			const { da, dh } = await keepH1(w, p, a, h, over);
			const n = ns(w, "a");
			const t0 = Date.now();
			await sh(`ip -n ${n} addr del 10.0.1.10/24 dev eth0`);
			const none = await command(da, `echo ${H1}`); // sends without a way
			await sleep(Math.max(0, 3_000 - (Date.now() - t0)));
			await sh(`ip -n ${n} addr add 10.0.1.77/24 dev eth0; ip -n ${n} route replace default via 10.0.1.1`);
			const back = Date.now();
			const echoMs = await worksAgain(da, H1, 90_000);
			const relayMs = echoMs + (await worksAgain(da, R, 90_000));
			const fromH1 = await worksAgain(dh, A, 20_000);
			await until(da, "network change", 90_000, () => da.states.find((s) => s.peer === "net" && s.at >= t0));
			await sleep(6_000); // longer than the $ping may take
			// one that did not go on over QUIC is there until it has heard nothing for 60 s
			const c = await poll("one connection to H1", 70_000, 500, async () => {
				const list = ((await conns(da, H1)) as unknown as { conns: Conns }).conns;
				return list.length === 1 ? list : undefined;
			});
			const still = (await echo(da, H1)) && (await echo(dh, A)) && (await echo(da, R));
			const states = { h1: names(of(da, H1, t0)), r: names(of(da, R, t0)) };
			const result = { during: none.echo, echoMs, relayMs, fromH1Ms: fromH1, noticedMs: da.states.findLast((s) => s.peer === "net")!.at - back, states, conns: c, still };
			const kept = states.h1 === "" && states.r === "" && echoMs < 5_000;
			return { ok: still && c.length === 1 && c[0]!.transport === over && (over === "tcp" || refused || kept), result };
		},
	};
}

/**
 * The router of A forgets after a second without a packet and then gives it another port each time. In Rust a
 * connection has five ways at most (s2n-quic), so after the fourth change H1 answers no more, and A connects
 * again once it has heard nothing for 60 s.
 */
function forgets(p: Init, a: Engine, h: Engine): Scenario {
	const { a: A, h1: H1 } = p.peers as Record<"a" | "h1", string>;
	return {
		name: `quic Router vergisst die Zuordnung: A ${a} behält die Verbindung zu H1 ${h}`,
		world: { kind: "sym", net: PUBLIC },
		run: async (w) => {
			const { da, dh } = await keepH1(w, p, a, h, "quic");
			const port = async () => ((await conns(dh, A)) as unknown as { conns: Conns }).conns.map((c) => c.addr?.split(":").at(-1)).join(" ");
			await nsh(w, "nat1", "sysctl -qw net.netfilter.nf_conntrack_udp_timeout=1 net.netfilter.nf_conntrack_udp_timeout_stream=1");
			await worksAgain(da, H1, 5_000); // the short time counts from the next packet on
			const t0 = Date.now();
			const ms: number[] = [];
			const ports = [await port()];
			const rounds = h === "rust" ? 4 : 8;
			for (let i = 0; i < rounds; i++) {
				await sleep(2_500);
				ms.push(await worksAgain(da, H1, 60_000));
				ports.push(await port());
			}
			const states = names(of(da, H1, t0));
			const changed = ports.filter((x, i) => i > 0 && x !== ports[i - 1]).length;
			const result: Json = { ms, ports, changed, states };
			if (h === "rust") {
				await sleep(2_500);
				result.fifth = await worksAgain(da, H1, 100_000);
				result.after = names(of(da, H1, t0));
			}
			return { ok: states === "" && changed === rounds, result };
		},
	};
}

/** Once each, in nat-net.ts. */
export function quicScenarios(p: Init): Scenario[] {
	const pairs: Array<[Engine, Engine]> = [["go", "rust"], ["rust", "go"]];
	return [
		...(["go", "rust"] as const).flatMap((b) => [reach(p, b, "open"), reach(p, b, "udp")]),
		...pairs.flatMap(([a, h]) => [netChange(p, a, h, "quic"), netChange(p, a, h, "tcp"), forgets(p, a, h)]),
		netChange(p, "go", "rust", "quic", true),
		...KINDS.flatMap((k) => pairs.map(([a, b]) => punchScenario(p, k, a, b))),
		punchScenario(p, KINDS[0]!, "ts", "rust"),
		punchScenario(p, KINDS[0]!, "go", "ts"),
		portMap(p, "go"),
		portMap(p, "rust"),
	];
}

/** Counts how often hole punching works. */
async function measure(args: string[]): Promise<void> {
	const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
	const [runs, jobs, only] = [Number(option("runs") ?? 3), Number(option("jobs") ?? 16), option("only")];
	await prepare();
	const p = await initNodes();
	const jobsLeft: Array<() => Promise<void>> = [];
	const rows = new Map<string, Json[]>();
	const kinds = KINDS.filter(([name]) => only === undefined || only.split("|").some((t) => name.includes(t)));
	for (let i = 0; i < runs; i++)
		for (const [name, world] of kinds)
			for (const over of ["tcp", "quic", "both"] as const)
				for (const [a, b] of [["go", "rust"], ["rust", "go"]] as const) {
					if (world.noUdp && over === "quic") continue; // not even to the relay
					const key = `${name}|${over}|${a}`;
					rows.set(key, []);
					jobsLeft.push(async () => {
						const w = await openWorld({ ...world, delay: 20 });
						const r = await punch(w, p, a, b, over).catch((e: unknown) => ({ error: String(e) }) as Json);
						await closeWorld(w);
						if (r.relayed !== true) console.error(`     ${key}: ${JSON.stringify(r)}`);
						rows.get(key)!.push(r);
					});
				}
	const t0 = Date.now();
	const worker = async () => {
		for (let j = jobsLeft.shift(); j; j = jobsLeft.shift()) await j();
	};
	await Promise.all(Array.from({ length: jobs }, worker));
	const median = (l: number[]) => l.sort((x, y) => x - y)[Math.floor(l.length / 2)];
	const cell = (name: string, over: Over, a: Engine) => {
		const l = rows.get(`${name}|${over}|${a}`) ?? [];
		const good = l.filter((r) => r.direct === true && r.directEcho === true);
		if (!l.length) return "–";
		const by = over === "both" && good.length ? ` ${["quic", "tcp"].map((t) => [good.filter((r) => r.directTransport === t).length, t]).filter(([n]) => n).map(([n, t]) => `${n} ${t}`).join(", ")}` : "";
		return `${good.length}/${l.length}${good.length ? ` (${median(good.map((r) => Number(r.punchMs)))} ms${by})` : ""}`;
	};
	console.log(`| Router | ${["tcp", "quic", "both"].flatMap((o) => ["go", "rust"].map((a) => `${o}, A ${a}`)).join(" | ")} |`);
	for (const [name] of kinds) console.log(`| ${name} | ${(["tcp", "quic", "both"] as const).flatMap((o) => (["go", "rust"] as const).map((a) => cell(name, o, a))).join(" | ")} |`);
	console.log(`${[...rows.values()].reduce((n, l) => n + l.length, 0)} Versuche in ${Math.round((Date.now() - t0) / 1000)} s`);
	spawnSync("ip", ["-all", "netns", "del"]);
	process.exit(0);
}

if (import.meta.main) await measure(process.argv.slice(3));
