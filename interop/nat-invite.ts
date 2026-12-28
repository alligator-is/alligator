/**
 * Acceptance of invitations (PLANUNG 68 step 4c.9) in the NAT test environment; started by
 * `node interop/docker-nat.ts invite`. Every scenario runs in its own network (nat-world.ts):
 *
 *   host    invites; behind NAT2 (namespace b), holds a reservation at the relay R, trusts no
 *           root but its own invitation root; group `chat` may call `chat.send`
 *   guests  redeem; behind NAT1 (namespace a), each with an own key; the network gave some a
 *           token that lets them use R (`node.relay.connect`) and nothing else; the strangers
 *           have nothing but the text and need a relay with guests (step 4c.10)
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
 *   refuse   per language of the host: used, expired and wrong codes of a stranger; after 5
 *            failed attempts a relay still lets valid codes through, a direct address does not
 *   sym      symmetric NATs: stays at the relay
 *   guest    per language of the relay: strangers redeem over a relay with guests; who punches
 *            needs it no longer
 *   device   per language of the relay: an own device redeems over a relay with guests, the app
 *            key is in the invitation as well; then both nodes call each other
 *   limits   per language of the relay: what a stranger may do there at most; a peer with the
 *            right is never held up
 *   time     per language of the relay: the connection of a stranger ends after 3 minutes
 *   token    per language of the relay: without guests a stranger learns why; the same when the
 *            host is not there
 *
 * R runs in Go, Rust and TS by turns.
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
	GUEST_LIMITS,
	createRoot,
	inviteText,
	invokeName,
	issueToken,
	MAX_INVITE_CHARS,
	multiaddrText,
	openStreamName,
	parseInvite,
	parseMultiaddr,
	parsePeerIdText,
	peerIdText,
	type Profile,
	rootIdText,
	type RpcConn,
	saveHeld,
	serveRpc,
	streamRecv,
	toHex,
	tokenRefsOf,
	type Value,
} from "../js/src/main.ts";
import { acctSetup, acctTake, command, config, first, kill, NODES, nsh, prepare, RELAY_IP, runScenarios, sleep, start, type Bytes, type Driver, type Engine, type Json, type Row, type Scenario, type World } from "./nat-world.ts";

/** As long as the ones `alligator` makes: an own device gets it with the invitation, beside the relay (PLANUNG RF19). */
const APP_KEY = "invitetestinvitetestinvite";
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
	// an own device of the host, without any right at the relay
	await node("phone", {}, { listen: ["/ip4/0.0.0.0/tcp/4101"], connect: { punch: false }, access: "access.datalog", invite: { groups: ["chat"] } });
	writeFileSync(join(NODES, `${profile}-phone`, "access.datalog"), 'group_right("chat", "chat.send");\n');
	// without any right; only the newcomer punches
	await node("newcomer", {}, { listen: ["/ip4/0.0.0.0/tcp/4104"] });
	for (let i = 1; i <= GUEST_LIMITS.perSource + 1; i++) await node(`stranger${i}`, {}, { listen: [`/ip4/0.0.0.0/tcp/${4104 + i}`], connect: { punch: false } });
	return net;
}

/** The checks of a scenario: every failed one is named in the result. */
type Checks = { failed: string[]; count: number };
function check(c: Checks, what: string, ok: boolean, got?: unknown): void {
	c.count++;
	if (!ok) c.failed.push(got === undefined ? what : `${what}: ${JSON.stringify(got)}`);
}
const refused = (r: Json, code: number, message: string) => r.ok === false && r.code === code && r.message === message;

/** Starts the relay, with guests if wanted (12.3). */
async function startRelay(w: World, profile: Profile, engine: Engine, guests = false): Promise<Driver> {
	if (guests) config(w, `${profile}-r`, (x) => (x.relay = { serve: true, guests: true }));
	const d = start(w, "r", engine, `${profile}-r`);
	await first(d);
	return d;
}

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
function redeem(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine, r: Engine): Scenario {
	return {
		name: `redeem ${profile}: host ${a}, guest ${b}, relay ${r}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await startRelay(w, profile, r);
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

/** Used, expired and wrong codes, then the brake (EL10, EL11, RF5). */
function refuse(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine, r: Engine): Scenario {
	return {
		name: `refuse ${profile}: host ${a}, guest ${b}, relay ${r}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await startRelay(w, profile, r, true);
			const h = await startHost(w, net, profile, a);
			try {
				const [used, good, next, direct] = [await invite(h), await invite(h), await invite(h), await invite(h)];
				const short = await invite(h, { expiresS: 60 }); // the shortest there is
				const g = await startGuest(w, profile, b, "guest");
				const first = await accept(g, used);
				check(c, "accept", first.ok === true, first);
				const other = await startGuest(w, profile, b, "stranger1");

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

				// five failed attempts: now 429 for wrong codes; valid ones still pass, as everyone who
				// comes over this relay is the same source (RF5)
				const w6 = await accept(other, wrong(good));
				check(c, "sixth attempt", refused(w6, 429, "too many invite attempts"), w6);
				const v = await accept(other, good);
				check(c, "valid code while braked", v.ok === true && v.via === "relay", v);
				// who redeemed already keeps its rights
				const still = await command(g, `call ${h.peer} chat.send`);
				check(c, "the first guest still calls", still.ok === true, still);
				const o2 = await accept(await startGuest(w, profile, b, "other"), next);
				check(c, "another peer over the same relay", o2.ok === true, o2);
				// a direct address, forwarded by hand, is a source of its own (EL11): there, too, wrong codes
				// do not stop a valid one (PLANUNG IW7)
				await forwardPort(w);
				const byAddress = (t: string) => inviteText({ ...parseInvite(t), addrs: [parseMultiaddr(HOST_ADDRESS)] });
				const p = await startGuest(w, profile, b, "puncher");
				for (let i = 0; i < 5; i++) {
					const r = await accept(p, byAddress(wrong(direct)));
					check(c, `wrong code ${i + 1} directly`, refused(r, 403, "invite"), r);
				}
				const w7 = await accept(p, byAddress(wrong(direct)));
				check(c, "sixth attempt directly", refused(w7, 429, "too many invite attempts"), w7);
				const d2 = await accept(p, byAddress(direct));
				check(c, "valid code directly while braked", d2.ok === true, d2);

				// the refused attempts used nothing up: only the four redeemed invitations are spent
				const list = (await invokeName(h.admin, "admin.invites.ls")) as Array<{ uses: number; redeemed: unknown[] } | Map<string, Value>>;
				const uses = list.map((x) => (x instanceof Map ? Number(x.get("uses")) : x.uses)).sort();
				check(c, "uses left", uses.filter((x) => x === 0).length === 4, uses);
				return result(c, { wrongMs: times });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/** Symmetric NATs: hole punching fails, the invitation works over the relay all the same. */
function sym(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine, r: Engine): Scenario {
	return {
		name: `sym ${profile}: host ${a}, guest ${b}, relay ${r}`,
		world: { kind: "sym" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await startRelay(w, profile, r);
			const h = await startHost(w, net, profile, a);
			try {
				const g = await startGuest(w, profile, b, "puncher");
				const r = await accept(g, await invite(h));
				check(c, "accept", r.ok === true && r.via === "relay", r);
				// three attempts of 5 s each (12.4) run beside it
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

/** Strangers over a relay with guests, first at the relay, then with hole punching (RF1, RF2, RF7). */
function guest(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine, r: Engine): Scenario {
	return {
		name: `guest ${profile}: relay ${r}, host ${a}, guest ${b}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			const relay = await startRelay(w, profile, r, true);
			const h = await startHost(w, net, profile, a);
			try {
				const [t1, t2] = [await invite(h), await invite(h)];
				await acctSetup(w);
				const g = await startGuest(w, profile, b, "stranger1");
				await acctTake(w);
				const r1 = await accept(g, t1);
				const bytes = await acctTake(w);
				check(c, "accept over the relay", r1.ok === true && r1.via === "relay", r1);
				// longer than the admission deadline of the relay (10 s, 8.10)
				await sleep(12_000);
				await checkRights(c, g, h.peer);

				const q = await startGuest(w, profile, b, "newcomer");
				await acctTake(w);
				const r2 = await accept(q, t2);
				const d = await command(q, `direct ${h.peer}`);
				const directBytes = await acctTake(w);
				check(c, "accept while punching", r2.ok === true, r2);
				check(c, "direct by itself", d.ok === true && d.via === "direct", d);
				// who has a direct connection does not need the relay any more
				await kill(relay.proc);
				const still = await command(q, `call ${h.peer} chat.send`);
				check(c, "without the relay", still.ok === true && still.via === "direct", still);
				return result(c, { chars: t1.length, ms: r1.ms, acceptMs: r1.acceptMs, bytes, firstMs: r2.ms, directMs: d.ms, directBytes });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/** An own device over a relay: the address of the relay and the app key are in one invitation (RF19). */
function device(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine, r: Engine): Scenario {
	return {
		name: `device ${profile}: relay ${r}, host ${a}, phone ${b}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await startRelay(w, profile, r, true);
			const h = await startHost(w, net, profile, a);
			try {
				const t = await invite(h, { device: true });
				checkText(c, t, [net.relay]);
				check(c, "the app key is in it", parseInvite(t).net === APP_KEY);
				await acctSetup(w);
				const g = await startGuest(w, profile, b, "phone");
				await acctTake(w);
				const x = await accept(g, t);
				const bytes = await acctTake(w);
				check(c, "accept over the relay", x.ok === true && x.via === "relay" && x.peer === h.peer, x);
				await checkRights(c, g, h.peer);
				await checkRights(c, h.conn, net.peers.phone!);
				return result(c, { chars: t.length, ms: x.ms, acceptMs: x.acceptMs, bytes });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/**
 * Between the attempts of the guests in `limits`: they share an address, and with 10 handshakes per
 * second (9.2; in `pq` two per connection) the relay would refuse fast ones before it knows who they are.
 */
const APART_MS = 300;

/** The limits of the guests at a relay (RF3, RF4, RF8); peers with the right never notice them. */
function limits(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine, r: Engine): Scenario {
	return {
		name: `limits ${profile}: relay ${r}, host ${a}, guest ${b}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			const accept = async (d: Driver, text: string) => (await sleep(APART_MS), command(d, `accept ${text}`, 40_000));
			await startRelay(w, profile, r, true);
			const h = await startHost(w, net, profile, a);
			try {
				const t = await invite(h, { uses: 10 });
				const guests: Driver[] = [];
				for (let i = 1; i <= GUEST_LIMITS.perSource; i++) {
					guests.push(await startGuest(w, profile, b, `stranger${i}`));
					const x = await accept(guests[i - 1]!, t);
					check(c, `stranger ${i}`, x.ok === true && x.via === "relay", x);
				}
				const more = await startGuest(w, profile, b, `stranger${GUEST_LIMITS.perSource + 1}`);
				const full = await accept(more, t);
				check(c, "one more from the same address", refused(full, 503, "relay busy"), full);
				const right = await accept(await startGuest(w, profile, b, "guest"), t);
				check(c, "a peer with the right", right.ok === true, right);

				// more bytes than a connection may carry, both directions together; then a new one
				const big = 45_000;
				let calls = 0;
				let x: Json = { ok: true };
				while (x.ok === true && calls < 6) {
					x = await command(guests[0]!, `call ${h.peer} chat.send ${big}`);
					calls++;
				}
				check(c, `ends after ${GUEST_LIMITS.bytes} bytes`, x.ok === false && x.code === 502 && calls === Math.ceil(GUEST_LIMITS.bytes / (2 * big)), { ...x, calls });
				await sleep(APART_MS);
				const back = await command(guests[0]!, `call ${h.peer} chat.send`);
				check(c, "a new connection", back.ok === true && back.via === "relay", back);

				// attempts per minute, each with another peer ID that is not there
				const answers: string[] = [];
				for (let i = 0; i <= GUEST_LIMITS.perMinute && answers.at(-1) !== "relay busy"; i++) {
					const { peerId } = createIdentity(new Uint8Array(randomBytes(32)), profile);
					const n = await accept(more, inviteText({ ...parseInvite(t), peerId }));
					answers.push(String(n.message));
				}
				check(c, "attempts per minute", answers.at(-1) === "relay busy" && answers.slice(0, -1).every((m) => m === "peer not at the relay"), answers);
				const other = await accept(await startGuest(w, profile, b, "other"), t);
				check(c, "a peer with the right while the guests have to wait", other.ok === true, other);
				return result(c, { attempts: answers.length });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/** The connection of a stranger ends after its time (RF3); a new one goes on. */
function time(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine, r: Engine): Scenario {
	return {
		name: `time ${profile}: relay ${r}, host ${a}, guest ${b}`,
		world: { kind: "sym" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await startRelay(w, profile, r, true);
			const h = await startHost(w, net, profile, a);
			try {
				const g = await startGuest(w, profile, b, "stranger1");
				const x = await accept(g, await invite(h));
				const t0 = Date.now();
				check(c, "accept", x.ok === true && x.via === "relay", x);
				const there = async () => {
					const s = await openStreamName(h.admin, "admin.peers", [false]);
					let found = false;
					for (let r = await streamRecv(s); !r.done; r = await streamRecv(s)) {
						const v = r.value;
						const peer = (v instanceof Map ? v.get("peer-id") : (v as { [key: string]: Value })["peer-id"]) as Uint8Array;
						if (peerIdText(peer as never) === net.peers.stranger1) found = true;
					}
					return found;
				};
				await sleep(GUEST_LIMITS.ms - 10_000);
				check(c, "10 s before the end", await there());
				while ((await there()) && Date.now() - t0 < GUEST_LIMITS.ms + 20_000) await sleep(250);
				const s = Math.round((Date.now() - t0) / 1000);
				check(c, "ends in time", Math.abs(s - GUEST_LIMITS.ms / 1000) <= 3, s);
				const again = await command(g, `call ${h.peer} chat.send`);
				check(c, "a new connection", again.ok === true && again.via === "relay", again);
				return result(c, { endS: s });
			} finally {
				closeRpc(h.admin);
			}
		},
	};
}

/** The invitation brings no right at the relay (12.3): the guest learns why it does not get on (RF6). */
function withoutToken(nets: Record<string, Net>, profile: Profile, a: Engine, b: Engine, r: Engine): Scenario {
	return {
		name: `token ${profile}: relay ${r} without guests, guest ${b}`,
		world: { kind: "eim" },
		run: async (w) => {
			const net = nets[profile]!;
			const c: Checks = { failed: [], count: 0 };
			await startRelay(w, profile, r);
			const h = await startHost(w, net, profile, a);
			try {
				const t = await invite(h);
				const x = await accept(await startGuest(w, profile, b, "stranger1"), t);
				check(c, "no guests", refused(x, 503, "relay lets no guests through"), x);
				closeRpc(h.admin);
				await kill(h.conn.proc, "clean");
				const gone = await accept(await startGuest(w, profile, b, "guest"), t);
				check(c, "host not there", refused(gone, 503, "peer not at the relay"), gone);
				return result(c, { ms: x.ms });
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

/** The relay by turns in every language; with RING it is the third one. */
const relayOf = (a: Engine, b: Engine) => LANGS[(6 - LANGS.indexOf(a) - LANGS.indexOf(b)) % 3]!;
const each = (f: typeof redeem, pairs: Array<[Engine, Engine]>, profiles = PROFILES) => profiles.flatMap((p) => pairs.map(([a, b]) => f(nets, p, a, b, relayOf(a, b))));
const grid = LANGS.flatMap((a) => LANGS.map((b) => [a, b] as [Engine, Engine]));
// the long ones first: time waits 3 minutes, refuse for an invitation to expire
const all = [...each(time, RING, ["classic"]), ...each(refuse, RING), ...each(limits, RING), ...each(sym, RING), ...each(guest, RING), ...each(device, RING), ...each(withoutToken, RING), ...each(redeem, grid), ...each(direct, grid)];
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
