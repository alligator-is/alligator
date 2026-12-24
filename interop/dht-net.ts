/**
 * Acceptance of the own DHT in a network with routers and NATs (PLANUNG 69 step 4d.6), inside the
 * container; started by `node interop/docker-nat.ts dht`. The network is in dht-world.ts: 21 servers
 * in three public nets (TS, Go and Rust by turns), a relay, two clients behind NATs, attackers
 * (dht-attack.ts). Nothing leaves the container. The scenarios, one after the other:
 *
 *   1 start    all servers start at once: each finds and calls each other one only with its peer ID
 *   5 cache    three servers, then all of them, start again with nothing but `dht.cache`
 *   2 clients  A finds B, both behind a NAT, only with its peer ID in the DHT: over the relay, then
 *              directly by hole punching (`eim`), or for good over the relay (`sym`)
 *   3 appKey   nodes with another `appKey` get not a single packet back and find nobody
 *   6 split    one /24 is cut off until neither side knows the other, then connected again: everybody
 *              finds everybody again within an hour (the clocks are put forward)
 *   4 eclipse  30 attackers from one /24, all nearer to the target of a peer than any server. In the
 *              normal network, where about a hundred more aim at the buckets of all servers, the entry
 *              of the peer stays findable, also one published during the attack; with `"verify"` none of
 *              them comes into a table
 *
 *   node dht-net.ts <work> [only <text>]           several texts with |
 *   node dht-net.ts <work> measure [<text>]        bytes and limits (dht-measure.ts)
 *   node dht-net.ts <work> idle [<minutes>]        bytes of a node by itself, 60 minutes
 *
 * As root, with NET_ADMIN. It ends by itself if something hangs.
 */
import { createRoot } from "../js/src/roots.ts";
import { addHost, addNat, APP_KEY, changeConfig, complete, countUdp, createServer, easyTarget, everyoneFinds, HOUR, inTables, LANGS, NETS, noonOfTomorrow, openDhtWorld, reached, ready, removeHosts, setClocks, short, startAttack, startContacts, startServer, startServers, statusOf, stopServer, takeUdp, untilAllFound, type DhtWorld, type Server } from "./dht-world.ts";
import { after, conns, echo, names, of, single, state } from "./nat-find.ts";
import { closeWorld, command, first, kill, nsh, prepare, sh, sleep, start, work, type Driver, type Engine, type Json, type Kind } from "./nat-world.ts";

let failed = 0;
let rows = 0;
function report(ok: boolean, name: string, result: unknown): void {
	rows++;
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}  ${JSON.stringify(result)}`);
}
const contactsOf = async (list: Server[]) => (await Promise.all(list.map(statusOf))).map((s) => s.contacts).sort((a, b) => a - b);
const spread = (n: number[]) => `${n[0]}–${n.at(-1)}, median ${n[n.length >> 1]}`;

// --- 1 start -------------------------------------------------------------------------------------

async function startAll(w: DhtWorld): Promise<void> {
	await startServers(w);
	const readyMs = await ready(w.servers);
	const once = await everyoneFinds(w.servers, w.servers);
	const later = complete(once) ? once : await untilAllFound(w.servers, w.servers, 90_000);
	report(complete(later), "1 start: 21 servers find each other", { readyMs, atOnce: short(once), later: short(later), contacts: spread(await contactsOf(w.servers)) });

	const wrong: string[] = [];
	await Promise.all(
		w.servers.map(async (a) => {
			for (const b of w.servers) if (a !== b) await a.send(`call ${b.peer}`).then((r) => r === `[${b.port},true]` || wrong.push(`${a.name} → ${b.name}: ${r}`));
		}),
	);
	report(wrong.length === 0, "1 start: and call each other only with the peer ID", { calls: 420, wrong: wrong.slice(0, 5) });
}

// --- 5 dht.cache ---------------------------------------------------------------------------------

async function restart(w: DhtWorld, list: Server[]): Promise<void> {
	await Promise.all(list.map((s) => stopServer(w, s)));
	for (const s of list) changeConfig(s.path, (c) => (c.dht = { mode: "server" }));
	await Promise.all(list.map((s) => startServer(w, s)));
}

async function cache(w: DhtWorld): Promise<void> {
	for (const [what, list] of [["three servers", w.servers.slice(1, 4)], ["all 21 at once", w.servers]] as const) {
		await restart(w, list);
		const readyMs = await ready(list);
		const f = await untilAllFound(w.servers, w.servers, 90_000);
		report(complete(f), `5 cache: ${what} again, only with dht.cache`, { readyMs, ...short(f), afterMs: f.afterMs });
	}
}

// --- 2 clients -----------------------------------------------------------------------------------

type Init = { peers: Record<string, string> };

/** The relay R, a server of the DHT too, and the folders of A and B. */
async function relay(w: DhtWorld): Promise<{ init: Init; proc: Driver }> {
	const init = JSON.parse(await sh(`${work}/nattest-rust init ${w.dir}/nat`)) as Init;
	for (const [name, dht] of [["r", { mode: "server", bootstrap: startContacts() }], ["a", { bootstrap: startContacts() }], ["b", true]] as const)
		changeConfig(`${w.dir}/nat/${name}/node.json`, (c) => {
			// B has no start contact in node.json: the relay is one (DH17). Without $lookup only the DHT is left
			Object.assign(c, { dht, connect: { lookup: false }, limits: { datalogTimeMs: 1000 } });
		});
	await addHost(w, "r", 2, [10]);
	const proc = start(w, "r", "go", "nat/r");
	await first(proc);
	return { init, proc };
}

async function clients(w: DhtWorld): Promise<void> {
	const { init, proc } = await relay(w);
	const [A, B] = [init.peers.a!, init.peers.b!];
	const [askA, askB] = [w.servers[0]!, w.servers[9]!];
	const before = await askB.send(`lookup ${B}`);
	for (const kind of ["eim", "sym"] as Kind[])
		for (const [a, b] of [["go", "rust"], ["rust", "ts"], ["ts", "go"]] as Array<[Engine, Engine]>) {
			const name = `2 clients ${kind}: A ${a} finds B ${b}, ${kind === "eim" ? "relay, then direct" : "stays with the relay"}`;
			await addNat(w, "nat1", 0, 1, 1, kind, ["a"]);
			await addNat(w, "nat2", 1, 2, 2, kind, ["b"]);
			const db = start(w, "b", b, "nat/b", ["watch"]);
			const da = start(w, "a", a, "nat/a", ["watch"]);
			try {
				await Promise.all([first(db), first(da)]);
				await Promise.all([state(da, init.peers.r!, "direct", 20_000), state(db, init.peers.r!, "direct", 20_000)]);
				const t = Date.now();
				const relayed = (r: string) => r.includes("/alg-relay/");
				await reached("the entries of A and B", 60_000, async () => relayed(await askB.send(`lookup ${B}`)) && relayed(await askA.send(`lookup ${A}`)));
				const publishedMs = Date.now() - t;
				await sleep(3000); // the reservation holds
				const f = await command(da, `find ${B}`);
				const t0 = Number(f.start);
				if (f.find !== true) throw new Error(String(f.error));
				const [end, ok, result] = kind === "eim" ? await punched(da, B, t0) : await relayedOnly(da, B, t0);
				const back = await echo(db, A);
				const states = names(of(da, B, t0));
				report(ok && f.via === "relay" && back && states === `connecting relayed punching ${end}` && before === "none", name, { before, publishedMs, findMs: f.ms, via: f.via, states, ...result, echoBack: back });
			} catch (e) {
				report(false, name, { error: String(e), states: names(of(da, B)) });
			}
			await Promise.all([kill(da.proc), kill(db.proc)]);
			await removeHosts(w, ["nat1", "nat2", "a", "b"]);
		}
	await kill(proc.proc);
	await removeHosts(w, ["r"]);
}

async function punched(d: Driver, peer: string, t0: number): Promise<[string, boolean, Json]> {
	const direct = await state(d, peer, "direct", 30_000, t0);
	const left = await single(d, peer);
	const ok = await echo(d, peer);
	return ["direct", ok && left.via === "direct" && String(left.addr).startsWith("198.51.100.2"), { directMs: direct.at - t0, addr: left.addr, echo: ok }];
}

async function relayedOnly(d: Driver, peer: string, t0: number): Promise<[string, boolean, Json]> {
	const punching = await state(d, peer, "punching", 10_000, t0);
	const back = await after(d, punching, "relayed", 40_000);
	await sleep(8000); // longer than one attempt takes
	const ok = await echo(d, peer);
	const c = (await conns(d, peer)).conns;
	return ["relayed", ok && c.length === 1 && c[0]!.via === "relay", { punchMs: back.at - punching.at, echo: ok, conns: c }];
}

// --- 3 another appKey ----------------------------------------------------------------------------

async function strangers(w: DhtWorld): Promise<void> {
	await addHost(w, "x", 0, [50, 51, 52]);
	await countUdp(w, "x");
	const list = await Promise.all(LANGS.map((lang, i) => createServer(w, `x${i}`, { lang, ip: `${NETS[0]}.${50 + i}`, more: { appKey: `${APP_KEY}-other` } })));
	await Promise.all(list.map((s) => startServer(w, s, "x")));
	await reached("the strangers give up", 60_000, async () => (await Promise.all(list.map(statusOf))).every((s) => s.state === "alone"));
	const theirs = await Promise.all(list.map((s) => s.send(`lookup ${w.servers[0]!.peer}`)));
	const ours = await Promise.all(list.map((s) => w.servers[1]!.send(`lookup ${s.peer}`)));
	const udp = await takeUdp(w, "x");
	const states = (await Promise.all(list.map(statusOf))).map((s) => s.contacts);
	const [sent, received] = [udp.out.reduce((a, b) => a + b), udp.in.reduce((a, b) => a + b)];
	// their only packets among each other never leave them: nobody has named them to each other
	report(sent > 0 && received === 0 && [...theirs, ...ours].every((x) => x === "none") && states.every((n) => n === 0), "3 appKey: another one gets no answer and finds nobody", { sent, received, theySearch: theirs, searchedByUs: ours, contacts: states });
	await Promise.all(list.map((s) => stopServer(w, s)));
	await removeHosts(w, ["x"]);
}

// --- 6 a network in two parts --------------------------------------------------------------------

const MINUTE = 60_000;
/** Minutes that pass at once for all servers, while they are apart and afterwards. */
const [APART, AGAIN] = [15, 5];

/** Cuts the first /24 off for `minutes`, then waits until everybody finds everybody again. */
const split = (minutes: number) => async (w: DhtWorld): Promise<void> => {
	const small = w.servers.filter((s) => s.ip.startsWith(`${NETS[0]}.`));
	const large = w.servers.filter((s) => !small.includes(s));
	const forward = (how: "-I" | "-D") => nsh(w, "core", ["-i", "-o"].map((side) => `iptables ${how} FORWARD ${side} n0 -j DROP`).join("\n"));
	const pass = async (n: number) => {
		passed += n * MINUTE;
		await Promise.all(w.servers.map((s) => s.send(`later ${passed}`)));
		await sleep(3000); // for what is due now
	};
	const parts = async () => ({ small: spread(await contactsOf(small)), large: spread(await contactsOf(large)) });
	await forward("-I");
	for (let n = 0; n < minutes; n += APART) {
		await pass(APART);
		await Promise.all([everyoneFinds(small, small), everyoneFinds(large, large)]);
	}
	const across = await everyoneFinds(small, large);
	const inside = await Promise.all([everyoneFinds(small, small), everyoneFinds(large, large)]);
	const contacts = await parts();
	await forward("-D");
	const t = Date.now();
	let after = 0;
	let f = await everyoneFinds(w.servers, w.servers);
	const atOnce = short(f).found;
	while (!complete(f) && after < 60) {
		await pass(AGAIN);
		after += AGAIN;
		f = await everyoneFinds(w.servers, w.servers);
	}
	report(complete(f) && inside.every(complete), `6 split: a /24 cut off for ${minutes} minutes finds the others again`, { apart: { contacts, acrossFound: `${across.found}/${across.asked}`, inside: inside.map((x) => `${x.found}/${x.asked}`) }, atOnce, ...short(f), minutesByClock: after, tookMs: Date.now() - t, contacts: await parts() });
};
let passed = 0;

// --- 4 eclipse -----------------------------------------------------------------------------------

/**
 * Attackers among the 8 contacts of an answer: two by the limit per /24, and with three /24 in this
 * world the limit gives away only 6 of the 8 places; the nearest ones of all fill the other two.
 */
const MOST_NAMED = 4;

async function eclipse(w: DhtWorld, verify: boolean): Promise<void> {
	const name = `4 eclipse ${verify ? 'with "verify"' : "with the normal protection"}`;
	const noon = noonOfTomorrow(); // everyone publishes anew
	const wanted = easyTarget(w, Date.now() + noon);
	const others = w.servers.filter((s) => s !== wanted);
	await setClocks(w.servers, noon);
	const start = await untilAllFound(w.servers, w.servers, 90_000);
	if (!complete(start)) return report(false, `${name}: before the attack`, short(start));
	const a = await startAttack(w, wanted, Date.now() + noon, { tcp: verify ? "hold" : "none", spread: !verify });
	try {
		await a.command(`clock ${noon}`);
		await a.command("go");
		await sleep(15_000);
		const old = await everyoneFinds(others, [wanted]);
		const tables = await inTables(a);
		report(complete(old) && (verify ? tables.servers === 0 : tables.most <= MOST_NAMED), `${name}: an entry from before`, { bits: a.bits, tables, ...short(old) });
		// an hour later all entries from before are over: only one published during the attack counts
		const later = noon + HOUR + 60_000;
		await Promise.all([setClocks(w.servers, later), a.command(`clock ${later}`)]);
		await sleep(10_000);
		const fresh = await everyoneFinds(others, [wanted]);
		const rest = await everyoneFinds(w.servers, w.servers);
		const after = await inTables(a);
		report(complete(fresh) && complete(rest) && (verify ? after.servers === 0 : after.most <= MOST_NAMED), `${name}: an entry published during the attack`, { tables: after, published: (await statusOf(wanted)).published, ...short(fresh), everyone: short(rest), attackers: await a.command("stats") });
	} finally {
		await a.stop();
	}
}

// -------------------------------------------------------------------------------------------------

const args = process.argv.slice(3);
const measuring = args[0] === "measure" || args[0] === "idle";
const limit = args[0] === "idle" ? Number(args[1] ?? 60) + 20 : measuring ? 60 : 25;
setTimeout(() => {
	console.log(`FAIL: not over after ${limit} minutes`);
	process.exit(1);
}, limit * 60_000).unref();

await prepare();
const t0 = Date.now();
if (measuring) {
	const { idle, measure } = await import("./dht-measure.ts");
	if (args[0] === "idle") await idle(Number(args[1] ?? 60));
	else await measure(args[1]);
} else {
	const only = args[0] === "only" ? args[1]!.split("|") : undefined;
	const wants = (name: string) => only === undefined || only.some((t) => name.includes(t));
	const inWorld = async (id: string, root: Parameters<typeof openDhtWorld>[1], steps: Array<[string, (w: DhtWorld) => Promise<void>]>) => {
		if (!steps.some(([name]) => wants(name))) return;
		const w = await openDhtWorld(id, root);
		try {
			for (const [i, [name, run]] of steps.entries()) if (i === 0 || wants(name)) await run(w);
		} catch (e) {
			report(false, id, { error: e instanceof Error ? e.stack : String(e) });
		} finally {
			await closeWorld(w);
		}
	};
	await inWorld("w1", undefined, [["1 start", startAll], ["5 cache", cache], ["2 clients", clients], ["3 appKey", strangers], ["6 split 15", split(15)], ["6 split 90", split(90)], ["4 eclipse", (w) => eclipse(w, false)]]);
	await inWorld("w2", createRoot(crypto.getRandomValues(new Uint8Array(32)), "classic"), [["1 start", startAll], ["4 eclipse verify", (w) => eclipse(w, true)]]);
	console.log(`${failed ? `${failed} von ${rows} fehlgeschlagen` : `alle ${rows} ok`} in ${Math.round((Date.now() - t0) / 1000)} s`);
	if (rows === 0) failed = 1;
}
process.exit(failed ? 1 : process.exitCode); // measurements set it
