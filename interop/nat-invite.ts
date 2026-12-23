/**
 * Acceptance of invitations (PLANUNG 68 step 4c.9) in the NAT test environment; started by
 * `node interop/docker-nat.ts invite`. Every scenario runs in its own network (nat-world.ts):
 *
 *   host    invites; behind NAT2 (namespace b), holds a reservation at the relay R, trusts no
 *           root but its own invitation root; group `chat` may call `chat.send`
 *   guests  redeem; behind NAT1 (namespace a), each with an own key; the network gave them a
 *           token that lets them use R (`node.relay.connect`) and nothing else
 *
 * The drivers `invitetest` run the nodes in Go, Rust and TS; this script creates the
 * invitations over the local transport of the host (a Unix socket, reachable from every network
 * namespace) and hands the text to the guests. Scenarios, all in both profiles:
 *
 *   redeem   every language with every language: length of the text; redeeming over R and the
 *            first allowed call; then only the methods of the invitation; a second guest that
 *            punches by itself until the first call over the direct connection; a used
 *            invitation refuses other peers
 *   direct   every language with every language: port forwarded by hand, no relay
 *   refuse   per language of the host: used, expired and wrong codes; the brake after 5 failed
 *            attempts stops every peer that comes over the same relay, but not a direct address
 *   sym      symmetric NATs: stays at the relay
 *   token    a guest without a right at R
 *
 * Bytes are counted in the guest's namespace on the wire, IP and TCP headers included, both
 * directions, from reading the text to the answer of the first call.
 *
 *   node nat-invite.ts <work> [only <text>] [jobs <n>] [runs <n>]
 *
 * jobs: scenarios at the same time (default 8; 1 for times without load); runs: how often each
 * scenario runs, the table shows the medians. The texts of the invitations are never printed.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	closeRpc,
	connectHello,
	createIdentity,
	createRoot,
	inviteText,
	invokeName,
	issueToken,
	MAX_INVITE_CHARS,
	multiaddrText,
	parseInvite,
	parseMultiaddr,
	parsePeerIdText,
	peerIdText,
	type Profile,
	rootIdText,
	type RpcConn,
	saveHeld,
	serveRpc,
	toHex,
	tokenRefsOf,
	type Value,
} from "../js/src/main.ts";
import { acctSetup, acctTake, command, config, first, kill, NODES, nsh, prepare, RELAY_IP, runScenarios, sleep, start, type Bytes, type Driver, type Engine, type Json, type Row, type Scenario, type World } from "./nat-world.ts";

const APP_KEY = "invitetest";
const PROFILES: Profile[] = ["classic", "pq"];
const LANGS: Engine[] = ["go", "rust", "ts"];
/** Every language once as host and once as guest. */
const RING: Array<[Engine, Engine]> = [["go", "rust"], ["rust", "ts"], ["ts", "go"]];
/** Address of the host with the port forwarded by hand at NAT2. */
const HOST_ADDRESS = "/ip4/203.0.113.2/tcp/4100";

/** As in all tests (SPEC A.5): with the default of 5 ms a busy machine refuses calls with 403 (AW9). */
const LIMITS = { datalogTimeMs: 1000 };

type Net = { relay: string; peers: Record<string, string>; seeds: Record<string, Uint8Array> };

/** Node folders of one profile (`<profile>-<name>`), with fresh keys. */
async function init(profile: Profile): Promise<Net> {
	const root = createRoot(randomBytes(32), profile);
	const net: Net = { relay: "", peers: {}, seeds: {} };
	const node = async (name: string, rights: { rights?: string[]; prefixes?: string[] }, cfg: Json) => {
		const dir = join(NODES, `${profile}-${name}`);
		const seed = new Uint8Array(randomBytes(32));
		const { peerId } = createIdentity(seed, profile);
		net.peers[name] = peerIdText(peerId);
		net.seeds[name] = seed;
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "node.seed"), `${toHex(seed)}\n`, { mode: 0o600 });
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: APP_KEY, profile, listen: ["/ip4/0.0.0.0/tcp/4100"], mdns: false, local: false, limits: LIMITS, ...cfg }));
		if (rights.rights || rights.prefixes) saveHeld(join(dir, "held"), await issueToken(root, { holder: peerId, ...rights, expires: new Date(Date.now() + 86_400_000) }));
	};
	await node("r", {}, { relay: { serve: true }, roots: [rootIdText(root.rootId)] });
	net.relay = `/ip4/${RELAY_IP}/tcp/4100/alg-relay/${net.peers.r}`;
	await node("host", { prefixes: ["node.relay."] }, { relay: { use: [net.relay] }, local: "node.sock", access: "access.datalog", invite: { groups: ["chat"] } });
	writeFileSync(join(NODES, `${profile}-host`, "access.datalog"), 'group_right("chat", "chat.send");\n');
	// three guests at once behind the same NAT: a port each; the first two never punch, so that
	// what they send stays at the relay
	const guest = { rights: ["node.relay.connect"] };
	await node("guest", guest, { listen: ["/ip4/0.0.0.0/tcp/4101"], connect: { punch: false } });
	await node("other", guest, { listen: ["/ip4/0.0.0.0/tcp/4102"], connect: { punch: false } });
	await node("puncher", guest, { listen: ["/ip4/0.0.0.0/tcp/4103"] });
	await node("stranger", {}, { listen: ["/ip4/0.0.0.0/tcp/4104"] });
	return net;
}

/** The checks of a scenario: every failed one is named in the result. */
type Checks = { failed: string[]; count: number };
function check(c: Checks, what: string, ok: boolean, got?: unknown): void {
	c.count++;
	if (!ok) c.failed.push(got === undefined ? what : `${what}: ${JSON.stringify(got)}`);
}
const refused = (r: Json, code: number, message: string) => r.ok === false && r.code === code && r.message === message;

type Host = { peer: string; admin: RpcConn; conn: Driver };

/** Starts the host and connects to it over its local transport; waits for its reservation at R. */
async function startHost(w: World, net: Net, profile: Profile, engine: Engine, relayed = true): Promise<Host> {
	const conn = start(w, "b", engine, `${profile}-host`, [], "invitetest");
	await first(conn);
	const sc = await connectHello({ path: `${w.dir}/${profile}-host/node.sock` }, { profile, appKey: APP_KEY, seed: randomBytes(32), remote: parsePeerIdText(net.peers.host!) }, { features: 0n, tokenRefs: tokenRefsOf([]) });
	const admin = serveRpc(sc, undefined, { tokens: [] });
	const end = Date.now() + 20_000;
	while (relayed) {
		const s = (await invokeName(admin, "admin.status")) as { relays?: Array<{ reserved: boolean }> } | Map<string, Value>;
		const relays = (s instanceof Map ? s.get("relays") : s.relays) as Array<{ reserved: boolean } | Map<string, Value>> | undefined;
		if (relays?.every((r) => (r instanceof Map ? r.get("reserved") : r.reserved) === true) && relays.length > 0) break;
		if (Date.now() > end) throw new Error("no reservation at the relay");
		await sleep(50);
	}
	return { peer: net.peers.host!, admin, conn };
}

/** A new invitation for the group chat; the text is a secret. */
async function invite(h: Host, o: { [key: string]: Value } = {}): Promise<string> {
	const v = (await invokeName(h.admin, "admin.invites.create", [{ groups: ["chat"], ...o }])) as { text: string } | Map<string, Value>;
	return (v instanceof Map ? v.get("text") : v.text) as string;
}

async function startGuest(w: World, profile: Profile, engine: Engine, dir: string): Promise<Driver> {
	const d = start(w, "a", engine, `${profile}-${dir}`, [], "invitetest");
	await first(d);
	return d;
}

const accept = (d: Driver, text: string) => command(d, `accept ${text}`, 40_000);
const total = (b: Bytes) => b.relay + b.peer + b.other;

/** Length of the text and the addresses in it (EL7). */
function checkText(c: Checks, text: string, addrs: string[]): void {
	check(c, `text of ${text.length} characters`, text.length <= MAX_INVITE_CHARS);
	const got = parseInvite(text).addrs.map(multiaddrText);
	check(c, "addresses", JSON.stringify(got) === JSON.stringify(addrs), got);
}

/** Only the methods of the invitation: the group has chat.send, nothing else. */
async function checkRights(c: Checks, d: Driver, peer: string): Promise<void> {
	const send = await command(d, `call ${peer} chat.send`);
	check(c, "chat.send", send.ok === true, send);
	for (const m of ["chat.secret", "admin.status", "admin.invites.ls"]) {
		const r = await command(d, `call ${peer} ${m}`);
		check(c, m, r.ok === false && r.code === 403, r);
	}
}

const result = (c: Checks, r: Json) => ({ ok: c.failed.length === 0, result: { checks: c.count, ...(c.failed.length ? { failed: c.failed } : {}), ...r } });

/** Redeeming over the relay, then with hole punching (EL9–EL13). */
function redeem(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine): Scenario {
	return {
		name: `redeem ${profile}: host ${a}, guest ${b}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await first(start(w, "r", "go", `${profile}-r`));
			const h = await startHost(w, net, profile, a);
			try {
				const [t1, t2] = [await invite(h), await invite(h)];
				checkText(c, t1, [net.relay]);
				await acctSetup(w);

				// over the relay: a fresh node, nothing known but the text
				const g = await startGuest(w, profile, b, "guest");
				await acctTake(w);
				const r1 = await accept(g, t1);
				const relayBytes = await acctTake(w);
				check(c, "accept over the relay", r1.ok === true && r1.via === "relay" && r1.peer === h.peer, r1);
				await checkRights(c, g, h.peer);
				const again = await accept(g, t1);
				check(c, "the same peer again gets its token", again.ok === true && again.ref === r1.ref, again);

				// the used invitation and another peer
				const p = await startGuest(w, profile, b, "puncher");
				const used = await accept(p, t1);
				check(c, "used invitation, other peer", refused(used, 403, "invite"), used);
				await kill(p.proc, "clean");

				// a fresh node that punches by itself: until the first direct call
				const q = await startGuest(w, profile, b, "puncher");
				await acctTake(w);
				const r2 = await accept(q, t2);
				const d = await command(q, `direct ${h.peer}`);
				const directBytes = await acctTake(w);
				check(c, "accept while punching", r2.ok === true, r2);
				check(c, "direct by itself", d.ok === true && d.via === "direct", d);
				await checkRights(c, q, h.peer);
				return result(c, { chars: t1.length, ms: r1.ms, acceptMs: r1.acceptMs, bytes: relayBytes, firstMs: r2.ms, directMs: d.ms, directBytes });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/** Forwards port 4100 at NAT2 to the host, as a user would in the router. */
const forwardPort = (w: World) => nsh(w, "nat2", "iptables -t nat -A PREROUTING -i eth0 -p tcp --dport 4100 -j DNAT --to-destination 10.0.2.10:4100");

/** Port forwarded by hand: the invitation names the address of the router, no relay. */
function direct(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine): Scenario {
	return {
		name: `direct ${profile}: host ${a}, guest ${b}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			config(w, `${profile}-host`, (x) => {
				delete x.relay;
				x.announce = [HOST_ADDRESS];
			});
			await forwardPort(w);
			const h = await startHost(w, net, profile, a, false);
			try {
				const t = await invite(h);
				checkText(c, t, [HOST_ADDRESS]);
				await acctSetup(w);
				const g = await startGuest(w, profile, b, "guest");
				await acctTake(w);
				const r = await accept(g, t);
				const bytes = await acctTake(w);
				check(c, "accept", r.ok === true && r.via === "direct", r);
				await checkRights(c, g, h.peer);
				return result(c, { chars: t.length, ms: r.ms, acceptMs: r.acceptMs, bytes });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/** Used, expired and wrong codes, then the brake (EL10, EL11). */
function refuse(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine): Scenario {
	return {
		name: `refuse ${profile}: host ${a}, guest ${b}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await first(start(w, "r", "go", `${profile}-r`));
			const h = await startHost(w, net, profile, a);
			try {
				const used = await invite(h);
				const good = await invite(h);
				const direct = await invite(h);
				const short = await invite(h, { expiresS: 60 }); // the shortest there is
				const g = await startGuest(w, profile, b, "guest");
				check(c, "accept", (await accept(g, used)).ok === true);
				const other = await startGuest(w, profile, b, "other");

				const u = await accept(other, used);
				check(c, "used", refused(u, 403, "invite"), u);
				const wrong = (t: string) => inviteText({ ...parseInvite(t), code: new Uint8Array(randomBytes(16)) });
				const times: number[] = [];
				for (let i = 0; i < 3; i++) {
					const r = await accept(other, wrong(good));
					check(c, `wrong code ${i + 1}`, refused(r, 403, "invite"), r);
					times.push(Number(r.ms));
				}
				await sleep(Math.max(0, parseInvite(short).expires * 1000 - Date.now() + 1_500));
				const e = await accept(other, short);
				check(c, "expired", refused(e, 403, "invite"), e);

				// five failed attempts: now 429, for a valid code and other peers of this relay too
				const w6 = await accept(other, wrong(good));
				check(c, "sixth attempt", refused(w6, 429, "too many invite attempts"), w6);
				const v = await accept(other, good);
				check(c, "valid code while braked", refused(v, 429, "too many invite attempts"), v);
				// who redeemed already keeps its rights
				const still = await command(g, `call ${h.peer} chat.send`);
				check(c, "the first guest still calls", still.ok === true, still);
				const p = await startGuest(w, profile, b, "puncher");
				const braked = await accept(p, direct);
				check(c, "another peer over the same relay", refused(braked, 429, "too many invite attempts"), braked);
				// the brake counts per source (EL11): the same peer by the direct address, forwarded by
				// hand; restarted, as it would go on using its connection over the relay
				await forwardPort(w);
				await kill(p.proc, "clean");
				const p2 = await startGuest(w, profile, b, "puncher");
				const open = await accept(p2, inviteText({ ...parseInvite(direct), addrs: [parseMultiaddr(HOST_ADDRESS)] }));
				check(c, "the same peer directly", open.ok === true && open.via === "direct", open);

				// the refused attempts used nothing up: only the two redeemed invitations are spent
				const list = (await invokeName(h.admin, "admin.invites.ls")) as Array<{ uses: number; redeemed: unknown[] } | Map<string, Value>>;
				const uses = list.map((x) => (x instanceof Map ? Number(x.get("uses")) : x.uses)).sort();
				check(c, "uses left", uses.filter((x) => x === 0).length === 2, uses);
				return result(c, { wrongMs: times });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/** Symmetric NATs: hole punching fails, the invitation works over the relay all the same. */
function sym(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine): Scenario {
	return {
		name: `sym ${profile}: host ${a}, guest ${b}`,
		world: { kind: "sym" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await first(start(w, "r", "go", `${profile}-r`));
			const h = await startHost(w, net, profile, a);
			try {
				const g = await startGuest(w, profile, b, "puncher");
				const r = await accept(g, await invite(h));
				check(c, "accept", r.ok === true && r.via === "relay", r);
				// three attempts of 5 s each (13.4) run beside it
				await sleep(17_000);
				await checkRights(c, g, h.peer);
				const end = await command(g, `call ${h.peer} chat.send`);
				check(c, "stays at the relay", end.ok === true && end.via === "relay", end);
				return result(c, { ms: r.ms });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/** The invitation brings no right at the relay (13.3): without one the guest cannot reach the host. */
function withoutToken(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine): Scenario {
	return {
		name: `token ${profile}: guest ${b} without a right at the relay`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await first(start(w, "r", "go", `${profile}-r`));
			const h = await startHost(w, net, profile, a);
			try {
				const g = await startGuest(w, profile, b, "stranger");
				const r = await accept(g, await invite(h));
				check(c, "unreachable", refused(r, 503, "inviting node unreachable"), r);
				return result(c, { ms: r.ms, answer: `${r.code} ${r.message}` });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

const args = process.argv.slice(3);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const median = (l: number[]) => l.sort((x, y) => x - y)[Math.floor(l.length / 2)]!;

/** Medians over the runs, one line per scenario, for the report (Markdown). */
function table(rows: Row[]): string {
	const names = [...new Set(rows.filter((r) => r.ok && r.result.bytes).map((r) => r.scenario))];
	const out = ["| Szenario | Zeichen | bis zum ersten Aufruf ms | Bytes | bis direkt ms | Bytes über R | zum Host | Rest |", "|---|---|---|---|---|---|---|---|"];
	for (const n of names) {
		const l = rows.filter((r) => r.ok && r.scenario === n).map((r) => r.result);
		const m = (get: (r: Json) => number) => Math.round(median(l.map(get)));
		const d = (get: (b: Bytes) => number) => (l[0]!.directBytes ? m((r) => get(r.directBytes as Bytes)) : "–");
		out.push(`| ${n} | ${l[0]!.chars} | ${m((r) => Number(r.ms))} | ${m((r) => total(r.bytes as Bytes))} | ${l[0]!.directMs === undefined ? "–" : m((r) => Number(r.directMs))} | ${d((b) => b.relay)} | ${d((b) => b.peer)} | ${d((b) => b.other)} |`);
	}
	return out.join("\n");
}

await prepare();
const nets: Record<string, Net> = {};
for (const p of PROFILES) nets[p] = await init(p);

const each = (f: typeof redeem, pairs: Array<[Engine, Engine]>) => PROFILES.flatMap((p) => pairs.map(([a, b]) => f(nets, p, a, b)));
const grid = LANGS.flatMap((a) => LANGS.map((b) => [a, b] as [Engine, Engine]));
// the long ones first: refuse waits for an invitation to expire
const all = [...each(refuse, RING), ...each(sym, RING), ...each(withoutToken, RING), ...each(redeem, grid), ...each(direct, grid)];
const only = option("only");
const chosen = all.filter((s) => only === undefined || only.split("|").some((t) => s.name.includes(t)));
const list = Array.from({ length: Number(option("runs") ?? 1) }, () => chosen).flat();
const t0 = Date.now();
/** Waiting and running processes on the machine that runs Docker, over the last minute. */
const load = () => readFileSync("/proc/loadavg", "utf8").split(" ")[0];
const loadBefore = load();
const peers = Object.fromEntries(PROFILES.flatMap((p) => Object.entries(nets[p]!.peers).map(([k, v]) => [`${p}-${k}`, v])));
const rows = await runScenarios(list, Number(option("jobs") ?? 8), peers);

let failed = 0;
for (const r of rows) {
	if (!r.ok) failed++;
	console.log(`${r.ok ? "ok  " : "FAIL"} ${r.scenario}  ${JSON.stringify(r.result)}`);
}
if (rows.some((r) => r.ok && r.result.bytes)) console.log(`\n${table(rows)}\n\nLast (loadavg über 1 min) vorher ${loadBefore}, nachher ${load()}`);
console.log(`${failed ? `${failed} von ${rows.length} fehlgeschlagen` : `alle ${rows.length} ok`} in ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(failed || rows.length === 0 ? 1 : 0);
