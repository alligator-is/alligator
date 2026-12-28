// Search, publishing and start contacts of the DHT on 127.0.0.1 (SPEC 2.4, PLANUNG 4d.4).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseAddressRecord } from "./addrrecord.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { decodeDhtCache } from "./dht-cache.ts";
import { createDhtEntry, dhtBlindKey, dhtNodeId, dhtTarget } from "./dht-entry.ts";
import { dhtLookMs } from "./dht-kept.ts";
import { dhtLookup, dhtFind } from "./dht-lookup.ts";
import { closeDhtRun, DHT_GROWN_MS, dhtFewMs, dhtForgetPeer, dhtKnownPeer, dhtRunStatus, dhtWake, startDhtRun, type DhtRun, type DhtRunOptions } from "./dht-run.ts";
import { closeDht, dhtAsk, dhtContactCount, dhtForget, dhtHint, dhtReach, startDht, type DhtService, type DhtServiceOptions } from "./dht-service.ts";
import { dhtAnswered, dhtCompareDistance } from "./dht-table.ts";
import { createIdentity, peerIdText } from "./identity.ts";
import { ipBytes, netKey } from "./mdns.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";

const kNet = netKey("dht-run-test");
const DAY = 86_400_000;
/** In the first hour of a day a search looks for the entry of yesterday too, and that finds more contacts. */
const noon = () => 20_834 * DAY + 12 * 3_600_000;
const LOOP = ipBytes("127.0.0.1")!;
const idOf = (n: number) => createIdentity(new Uint8Array(32).fill(n), "classic");
const addrOf = (n: number, port = 4100) => parseMultiaddr(`/ip4/192.0.2.${n}/tcp/${port}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nonce = () => crypto.getRandomValues(new Uint8Array(12));

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 1500; i++) {
		if (await ok()) return;
		await sleep(20);
	}
	assert.fail(`not reached: ${what}`);
}

async function service(t: TestContext, n: number, o: Partial<DhtServiceOptions> = {}): Promise<DhtService> {
	const s = await startDht({ identity: idOf(n), kNet, ips: ["127.0.0.1"], port: 0, server: () => true, tcpPort: 4100, scope: "public", perSubnet: 2, ...o });
	t.after(() => closeDht(s));
	return s;
}

/** A node of the DHT with its loop; it publishes /ip4/192.0.2.<n>/tcp/4100. */
async function run(t: TestContext, n: number, o: Partial<DhtRunOptions> = {}, so: Partial<DhtServiceOptions> = {}): Promise<DhtRun> {
	const limits = { requestsPerIp: 1_000_000, storesPerIp: 1_000_000 }; // all nodes have the same IP here
	const r = startDhtRun(await service(t, n, { limits, ...so }), { addrs: () => [addrOf(n)], tickMs: 50, ...o });
	t.after(() => closeDhtRun(r));
	return r;
}

const at = (s: DhtService) => ({ ip: LOOP, port: s.port, peerId: s.options.identity.peerId });
const startAt = (r: DhtRun, peer = true) => [`/ip4/127.0.0.1/udp/${r.service.port}${peer ? `/alg-dht/${peerIdText(r.service.options.identity.peerId)}` : ""}`];
const read = (rec: Uint8Array | null) => (rec ? parseAddressRecord(rec).addrs.map(multiaddrText).join() : "none");
const find = async (r: DhtRun, n: number) => read(await dhtLookup(r.service, idOf(n).peerId));

test("servers and clients find each other only with the peer ID", async (t) => {
	const first = await run(t, 1);
	const more = await Promise.all([2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => run(t, n, { bootstrap: startAt(first, n % 2 === 0) }, n > 8 ? { server: () => false } : {})));
	const all = [first, ...more];
	await until("all have published", () => all.every((r) => dhtRunStatus(r).state === "ready" && r.published > 0));
	for (const [i, r] of all.entries()) for (const n of [1, ((i + 4) % 11) + 1, 11]) await until(`peer ${n}`, async () => (await find(r, n)) === `/ip4/192.0.2.${n}/tcp/4100`);
	assert.equal(await find(first, 12), "none");
	const client = more[9]!;
	await until("a client knows all servers", () => dhtRunStatus(client).contacts === 8);
	const s = dhtRunStatus(client);
	assert.deepEqual([s.mode, s.stored, s.inbound], ["client", 0, 0]);
	// it may have published before it knew all of them
	assert.ok(s.published >= 1 && s.published <= 8, `servers that took the entry: ${s.published}`);
});

test("one server is enough: it keeps its own entry and reads its own store", async (t) => {
	const a = await run(t, 1);
	await until("alone", () => dhtRunStatus(a).state === "alone");
	const c = await run(t, 2, { bootstrap: startAt(a) }, { server: () => false });
	await until("published", () => c.published === 1);
	assert.equal(await find(a, 2), "/ip4/192.0.2.2/tcp/4100");
	assert.equal(await find(c, 1), "/ip4/192.0.2.1/tcp/4100");
	assert.equal(await find(c, 2), "/ip4/192.0.2.2/tcp/4100");
	assert.deepEqual([dhtRunStatus(a).state, dhtRunStatus(a).published], ["alone", 0]);
});

test("who starts while its start contact is alone knows the others soon", async (t) => {
	let ms = 0;
	const a = await run(t, 1, {}, { now: noon });
	const c = await run(t, 2, { bootstrap: startAt(a) }, { server: () => false, clock: () => ms, now: noon });
	await until("C is ready", () => c.published === 1);
	const [b, d] = [await run(t, 3, { bootstrap: startAt(a) }, { now: noon }), await run(t, 4, { bootstrap: startAt(a) }, { now: noon })];
	// who published when it knew only one of the others does so again after a minute
	await until("the servers know each other", () => [a, b, d].every((r) => dhtRunStatus(r).contacts === 2 && r.published > 0));
	assert.equal(await find(c, 3), "/ip4/192.0.2.3/tcp/4100");
	assert.equal(dhtRunStatus(c).contacts, 1, "A has the entry itself and names nobody");
	ms = 4999;
	await sleep(150);
	assert.equal(dhtRunStatus(c).contacts, 1);
	ms++;
	await until("C has searched again", () => dhtRunStatus(c).contacts === 3);
	await closeDhtRun(a);
	assert.equal(await find(c, 4), "/ip4/192.0.2.4/tcp/4100", "without A");
	assert.deepEqual([0, 1, 2, 9, 10, 1000].map(dhtFewMs), [5000, 10_000, 20_000, 2_560_000, 3_600_000, 3_600_000]);
});

test("who has lost the others asks its start contacts again, not only the contacts it still has (DX19)", async (t) => {
	let ms = 0;
	const [a, d] = [await service(t, 1), await service(t, 2)]; // they ask nobody by themselves
	const c = await run(t, 3, { bootstrap: [`/ip4/127.0.0.1/udp/${a.port}`] }, { clock: () => ms });
	await until("C is ready", () => c.published === 1);
	await dhtReach(c.service, at(d));
	do {
		dhtForget(c.service, idOf(1).peerId); // again while what A still has under way makes it known again
		await sleep(200);
	} while (dhtRunStatus(c).contacts !== 1);
	ms = 4999;
	await sleep(150);
	assert.equal(dhtRunStatus(c).contacts, 1, "D knows nobody else");
	ms++;
	await until("C knows A again", () => dhtRunStatus(c).contacts === 2);
});

test("with enough contacts it asks the lost ones after an hour, so that two parts of a network meet again (DX19)", async (t) => {
	let ms = 0;
	const c = await run(t, 1, { addrs: () => [] }, { clock: () => ms }); // without an entry it asks nobody about it
	const others = await Promise.all([2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => service(t, n)));
	for (const s of others) await dhtReach(c.service, at(s));
	await until("ready", () => dhtRunStatus(c).state === "ready" && dhtRunStatus(c).contacts === 9);
	ms = 600_000; // now dht.cache is written
	await until("remembered", () => c.saved === ms);
	dhtForget(c.service, idOf(2).peerId);
	ms = 3_599_999;
	await sleep(150);
	assert.equal(dhtRunStatus(c).contacts, 8);
	ms++;
	await until("it knows the lost one again", () => dhtRunStatus(c).contacts === 9);
});

/** C publishes at A and B, which ask nobody by themselves; with `random` 0 it looks after 4 min. It starts at noon (DX3). */
async function owner(t: TestContext, clock: () => number, timeoutMs?: number) {
	const now = () => 20_834 * DAY + 12 * 3_600_000 + clock();
	const [a, b] = [await service(t, 1, { now }), await service(t, 2, { now })];
	const bootstrap = [a, b].map((s) => `/ip4/127.0.0.1/udp/${s.port}`);
	const c = await run(t, 3, { bootstrap, random: () => 0 }, { clock, now, server: () => false, ...(timeoutMs ? { timeoutMs } : {}) });
	await until("published", () => c.published === 2 && c.placed.size === 1);
	return { a, b, c, bootstrap };
}

test("servers that have lost its entry: the owner notices and publishes again (KU1)", async (t) => {
	let ms = 0;
	const { a, b, c } = await owner(t, () => ms);
	const seq = c.seq;
	for (const s of [a, b]) s.store.entries.clear(); // as after a restart
	ms = 239_999;
	await sleep(150);
	assert.equal(a.store.entries.size, 0, "not before its time");
	ms++;
	await until("published again", () => a.store.entries.size === 1 && b.store.entries.size === 1);
	await until("noted", () => c.placed.get(20_834)!.seq > seq);
	assert.deepEqual([c.losses, c.look], [1, 240_000 + 240_000], "as soon again after the first loss");
	const [first] = c.placed.get(20_834)!.takers;
	const [empty, full] = equalBytes(first!.peerId, a.options.identity.peerId) ? [a, b] : [b, a];
	empty.store.entries.clear();
	ms = c.look;
	await until("looked", () => c.losses === 0);
	assert.deepEqual([empty.store.entries.size, full.store.entries.size], [0, 1], "one of two is enough");
	assert.deepEqual([0, 1, 2, 9].map((n) => dhtLookMs(n, 0.5) / 60_000), [5, 5, 10, 45], "from the second on twice as long");
});

test("a server with its entry is to be forgotten (13.4)", async (t) => {
	const { a, c } = await owner(t, () => 0);
	const peer = a.options.identity.peerId;
	dhtForget(c.service, peer); // no contact any more, only a server with the entry
	c.cached = [];
	assert.equal(dhtKnownPeer(c, peer)?.port, a.port);
	assert.equal(dhtForgetPeer(c, peer), true);
	assert.equal(dhtKnownPeer(c, peer), undefined);
	assert.equal(dhtForgetPeer(c, peer), false);
});

test("a server with its entry that does not answer: the owner looks soon (KU1)", async (t) => {
	let ms = 0;
	const { a, b, c } = await owner(t, () => ms, 200);
	b.store.entries.clear();
	const at4 = at(a);
	await closeDht(a);
	await assert.rejects(dhtAsk(c.service, at4, { kind: "ping" }), { code: "dht-timeout" });
	await until("noted", () => c.look === 60_000);
	assert.equal(b.store.entries.size, 0, "a minute after the entry went out at the earliest");
	ms = 60_000;
	await until("published again", () => b.store.entries.size === 1);
});

test("all contacts are gone, the name of the start contacts leads to others: the node begins anew (KU2)", async (t) => {
	let ms = 0;
	const { a, b, c, bootstrap } = await owner(t, () => ms, 200);
	await Promise.all([a, b].map(closeDht));
	assert.equal(await find(c, 1), "none");
	await until("tried", () => c.fails === 1);
	assert.deepEqual([dhtRunStatus(c).state, dhtRunStatus(c).contacts], ["ready", 2], "it may be the own network");
	const now = c.service.now;
	const again = [await service(t, 1, { now }), await service(t, 4, { now })]; // one with the same key as before
	bootstrap.splice(0, 2, ...again.map((s) => `/ip4/127.0.0.1/udp/${s.port}`));
	ms = 5_000;
	await until("published there", () => again.every((s) => s.store.entries.size === 1));
	await until("only they are contacts", () => dhtRunStatus(c).contacts === 2 && c.placed.get(20_834)!.takers.length === 2);
	assert.equal(dhtRunStatus(c).state, "ready");
});

test("new addresses go out at once, the later entry wins", async (t) => {
	const a = await run(t, 1);
	const b = await run(t, 2, { bootstrap: startAt(a) });
	await until("A knows B", () => dhtRunStatus(a).contacts === 1); // else C may publish at A alone
	let port = 4100;
	const c = await run(t, 3, { bootstrap: startAt(a), addrs: () => (port ? [addrOf(3, port)] : []) });
	await until("published", async () => c.published === 2 && (await find(b, 3)) === "/ip4/192.0.2.3/tcp/4100");
	port = 4200;
	await until("changed", async () => (await find(b, 3)) === "/ip4/192.0.2.3/tcp/4200");
	// A has only a later one: `found` gets each better one, the result is the latest
	const now = Date.now() + 1000;
	const entry = createDhtEntry(idOf(3), kNet, [addrOf(3, 4300)], 3600, now, Math.floor(now / DAY), nonce());
	assert.deepEqual((await dhtAsk(b.service, at(a.service), { kind: "store", entry })).reply, { kind: "store", result: "ok" });
	const found: string[] = [];
	const last = read(await dhtLookup(b.service, idOf(3).peerId, { found: (rec) => found.push(read(rec)) }));
	assert.equal(last, "/ip4/192.0.2.3/tcp/4300");
	assert.equal(found.at(-1), last);
	port = 0;
	await until("nothing to publish", () => c.published === 0);
});

test("in a network that grows quickly an entry goes out again after a minute", async (t) => {
	let now = 20_834 * DAY + 12 * 3_600_000; // noon: in the last hour of a day the entry of tomorrow goes out too (DX3)
	const clock = { now: () => now };
	const a = await run(t, 1, {}, clock);
	const b = await run(t, 2, { bootstrap: startAt(a) }, clock);
	await until("published", () => a.published === 1 && b.published === 1);
	const both = [...startAt(a), ...startAt(b)];
	const [c, d] = [await run(t, 3, { bootstrap: both }, clock), await run(t, 4, { bootstrap: both }, clock)];
	await until("all know each other", () => [a, b, c, d].every((r) => dhtRunStatus(r).contacts === 3));
	now += DHT_GROWN_MS - 1;
	await sleep(200);
	assert.deepEqual([a.published, b.published], [1, 1], "before a minute");
	now += 1;
	await until("published again", () => a.published === 3 && b.published === 3);
});

test("the day changes: tomorrow's entry is out before midnight, yesterday's is still found (DH13)", async (t) => {
	let now = 20_834 * DAY + 22 * 3_600_000;
	const o = { now: () => now };
	const random = () => 0.5;
	const a = await run(t, 1, { random }, o);
	const b = await run(t, 2, { bootstrap: startAt(a), random }, o);
	const days = () => [...b.schedule.keys()].sort().map((d) => d - 20_834);
	await until("published", () => b.published === 1 && a.published === 1);
	assert.deepEqual(days(), [0]);
	const seq = (day: number) => a.service.store.entries.get(toHex(dhtTarget(dhtBlindKey(kNet, idOf(2).peerId, day))))?.seq;
	assert.ok(seq(20_834) && !seq(20_835));
	now += 3_600_000; // 23:00: tomorrow's entry waits for its time
	await until("planned", () => a.schedule.size === 2 && b.schedule.size === 2);
	assert.equal(b.schedule.get(20_835)!.out, false);
	now += 30 * 60_000; // 23:30
	await until("tomorrow is out", () => a.schedule.get(20_835)!.out && b.schedule.get(20_835)!.out);
	assert.ok(seq(20_835) && seq(20_835) !== seq(20_834), "each day has its own seq (DB11)");
	now += 30 * 60_000 + 1000; // 00:00:01
	assert.equal(await find(a, 2), "/ip4/192.0.2.2/tcp/4100");
	now += 50 * 60_000; // 00:50: the entry of yesterday is over, today's has been renewed
	await until("renewed", async () => b.schedule.size === 1 && (await find(a, 2)) === "/ip4/192.0.2.2/tcp/4100");
	assert.deepEqual(days(), [1]);
});

test("back again only with dht.cache; a forgotten peer is in it no longer (DH17, DH20)", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-dht-run-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cache = join(dir, "dht.cache");
	const a = await run(t, 1);
	const b = await run(t, 2, { bootstrap: startAt(a) });
	const c = await run(t, 3, { bootstrap: startAt(a), cache });
	await until("C knows both", () => dhtRunStatus(c).contacts === 2);
	await closeDhtRun(c);
	const inFile = () => decodeDhtCache(new Uint8Array(readFileSync(cache))).map((x) => toHex(x.peerId)).sort();
	assert.deepEqual(inFile(), [1, 2].map((n) => toHex(idOf(n).peerId)).sort());
	const again = await run(t, 3, { cache });
	await until("ready again", () => dhtRunStatus(again).state === "ready");
	assert.equal(await find(again, 2), "/ip4/192.0.2.2/tcp/4100");
	await closeDhtRun(b);
	assert.equal(dhtForgetPeer(again, idOf(2).peerId), true);
	assert.deepEqual(inFile(), [toHex(idOf(1).peerId)]);
	assert.equal(dhtForgetPeer(again, idOf(2).peerId), false);
});

test("without an answer it tries again after 5, 10, 20 s … 10 min (DX2); a new server announces itself", async (t) => {
	let ms = 0;
	const late = await service(t, 1);
	const port = late.port;
	await closeDht(late);
	const clock = () => ms;
	let server = false;
	const b = await run(t, 2, { bootstrap: [`/ip4/127.0.0.1/udp/${port}`] }, { clock, timeoutMs: 100, server: () => server });
	await until("alone", () => b.fails === 1);
	ms = 4_999;
	await sleep(200);
	assert.deepEqual([b.fails, dhtRunStatus(b).state], [1, "alone"]);
	ms = 5_000;
	await until("tried twice", () => b.fails === 2);
	const a = await service(t, 1, { port });
	ms = 14_999;
	await sleep(200);
	assert.deepEqual([b.fails, dhtRunStatus(b).state], [2, "alone"], "now 10 s");
	ms = 15_000;
	await until("ready", () => dhtRunStatus(b).state === "ready");
	await sleep(100);
	assert.equal(a.table.buckets.flatMap((x) => x.contacts).length, 0, "a client names itself nowhere");
	server = true;
	await until("A knows the new server", () => a.table.buckets.flatMap((x) => x.contacts).length === 1);
});

test("an entry that cannot be opened is no fault of the server that keeps it", async (t) => {
	const [a, b] = [await service(t, 1), await service(t, 2, { timeoutMs: 500 })];
	const now = Date.now();
	const day = Math.floor(now / DAY);
	const other = createDhtEntry(idOf(9), kNet, [addrOf(9)], 3600, now, day, nonce());
	const target = dhtTarget(other.blindKey);
	await dhtAsk(b, at(a), { kind: "store", entry: other });
	assert.equal(b.table.buckets.flatMap((x) => x.contacts).length, 1);
	for (let i = 0; i < 4; i++) {
		let got = 0;
		assert.equal((await dhtFind(b, target, { take: () => void got++ })).length, 1);
		assert.equal(got, 1);
		assert.equal(await dhtLookup(b, idOf(8).peerId), null);
	}
	assert.equal(b.table.buckets.flatMap((x) => x.contacts)[0]?.fails, 0);
});

test("servers that do not exist do not use up the time of a search", async (t) => {
	const s = await service(t, 1, { timeoutMs: 2000 });
	const target = crypto.getRandomValues(new Uint8Array(32));
	const servers = await Promise.all(Array.from({ length: 6 }, (_, i) => service(t, 10 + i)));
	for (const x of servers) await dhtAsk(s, at(x), { kind: "ping" });
	// 8 contacts that nobody listens at, nearer than all others
	const silent = await Promise.all(Array.from({ length: 8 }, (_, i) => service(t, 30 + i, { server: () => false })));
	const near = silent.map((x, i) => ({ id: target.map((b, j) => (j === 31 ? b ^ (i + 1) : b)), peerId: idOf(30 + i).peerId, ip: at(x).ip, port: x.port, tcpPort: null }));
	for (const n of near) dhtAnswered(s.table, n, Date.now());
	const t0 = Date.now();
	const found = await dhtFind(s, target);
	assert.equal(found.length, 6, "all that exist");
	// 3 s without load; before, each three of the eight took 2 s, so 6 s (PLANUNG CI30)
	assert.ok(Date.now() - t0 < 5500, `${Date.now() - t0} ms`);
});

test("at most 8 searches at once, the others wait; the signal ends both", async (t) => {
	const s = await service(t, 1, { timeoutMs: 300 });
	const silent = await service(t, 2, { server: () => false });
	const b = await service(t, 3);
	dhtHint(s, at(b));
	await until("contact", () => s.table.buckets.some((x) => x.contacts.length === 1));
	b.options = { ...b.options, server: () => false }; // silent from now on
	const t0 = Date.now();
	const targets = Array.from({ length: 10 }, () => crypto.getRandomValues(new Uint8Array(32)));
	const ends = targets.map((x) => dhtFind(s, x).then(() => Date.now() - t0));
	assert.deepEqual([s.searches.running, s.searches.waiting.length], [8, 2]);
	const stop = new AbortController();
	const waiting = dhtFind(s, targets[0]!, { signal: stop.signal });
	stop.abort();
	assert.deepEqual(await waiting, []);
	const times = await Promise.all(ends);
	assert.ok(times.slice(0, 8).every((x) => x >= 280), times.join());
	assert.deepEqual([s.searches.running, s.searches.waiting.length], [0, 0]);
	assert.equal(silent.table.buckets.flatMap((x) => x.contacts).length, 0);
});

test("a bucket without a search for an hour gets a request at its first contact (DT3)", async (t) => {
	let ms = 0;
	const a = await run(t, 1);
	const b = await run(t, 2, { bootstrap: startAt(a) }, { clock: () => ms });
	await until("ready", () => dhtRunStatus(b).state === "ready" && b.published === 1);
	const bucket = b.service.table.buckets.findIndex((x) => x.contacts.length > 0);
	await until("asked after the start", () => b.service.searches.buckets.has(bucket));
	const seen = () => b.service.searches.buckets.get(bucket);
	const before = seen()!;
	ms = before + 3_599_999;
	await sleep(150);
	assert.equal(seen(), before);
	ms++;
	await until("asked again", () => seen() === ms);
	dhtWake(b);
});

test("attackers near the target keep one path for themselves, not three (DH14)", async (t) => {
	const now = 20_834 * DAY + 12 * 3_600_000;
	const o = { now: () => now, limits: { requestsPerIp: 1_000_000 }, timeoutMs: 20_000 }; // everybody answers: nobody is asked twice
	const entry = createDhtEntry(idOf(99), kNet, [addrOf(99)], 3600, now, 20_834, nonce());
	const target = dhtTarget(entry.blindKey);
	const idAt = (n: number) => dhtNodeId(kNet, idOf(n).peerId);
	const sorted = Array.from({ length: 40 }, (_, i) => i + 1).sort((a, b) => dhtCompareDistance(target, idAt(a), idAt(b)));
	const start = (list: number[]) => Promise.all(list.map((n) => service(t, n, o)));
	// the 12 nearest know and name only each other; the honest ones are farther away than all of them
	const evil = await start(sorted.slice(0, 12));
	const [keeper, between, one, two] = (await start([sorted[12]!, ...sorted.slice(-3)])) as [DhtService, DhtService, DhtService, DhtService];
	for (const s of evil) for (const x of evil) if (x !== s) dhtHint(s, at(x));
	for (const s of [one, two, keeper]) dhtHint(s, at(between));
	await until("they know each other", () => evil.every((s) => dhtContactCount(s) === 11) && dhtContactCount(between) === 3);
	assert.deepEqual((await dhtAsk(await service(t, 50, { ...o, server: () => false }), at(keeper), { kind: "store", entry })).reply, { kind: "store", result: "ok" });
	const search = async (n: number, paths: number) => {
		const s = await service(t, n, { ...o, paths, server: () => false });
		// with one path three attackers are nearer than the honest ones, who are therefore never asked
		const start = [...(paths === 1 ? evil.slice(9, 11) : []), evil[11]!, one, two];
		for (const x of start) dhtHint(s, at(x));
		await until("start contacts", () => dhtContactCount(s) === start.length);
		return read(await dhtLookup(s, idOf(99).peerId));
	};
	// one path is lost unless the honest ones happen to answer first
	let alone = "";
	for (let n = 53; alone !== "none" && n < 58; n++) alone = await search(n, 1);
	assert.equal(alone, "none");
	assert.equal(await search(52, 3), "/ip4/192.0.2.99/tcp/4100");
});
