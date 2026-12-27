// The Mainline DHT as client, in a small network on 127.0.0.1 (SPEC 2.5, PLANUNG DH21–DH24).
// No test may reach the real network: every client here has its own `bootstrap`.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type Bencode, decodeBencode, encodeBencode } from "./bencode.ts";
import type { TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { monotonicNow } from "./clock.ts";
import { checkNodeConfig } from "./config-check.ts";
import { MAINLINE_BOOTSTRAP } from "./config-mainline.ts";
import { saveDhtCache } from "./dht-cache.ts";
import { dhtCompareDistance } from "./dht-table.ts";
import { createIdentity, type Identity, type PeerId } from "./identity.ts";
import { loadMainlineCache } from "./mainline-cache.ts";
import { createMainlineEntry, mainlineFits, mainlineKey, mainlineTarget } from "./mainline-entry.ts";
import { mainlineLookup } from "./mainline-lookup.ts";
import { MAINLINE_CACHE_FILE, mainlineOwnAddrs, mainlineTestOnly } from "./mainline-node.ts";
import { closeMainlineRun, mainlineResolve, type MainlineRun, mainlineRunStatus, startMainlineRun } from "./mainline-run.ts";
import { closeMainline, MAINLINE_RATE, type MainlineAddress, mainlineAsk, mainlineIp, mainlineRandomId, mainlineWait, startMainline } from "./mainline-service.ts";
import { netKey } from "./mdns.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { nodeCall, nodeConnect, nodeMainlineLookup, nodeMainlineStatus, runNode, type RunningNode } from "./run.ts";

const text = (s: string) => new TextEncoder().encode(s);
const dict = (o: Record<string, Bencode>) => new Map(Object.entries(o));
const identity = (n: number): Identity => createIdentity(new Uint8Array(32).fill(n), "classic");
const kNet = netKey("test");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, done: () => boolean): Promise<void> {
	for (const end = Date.now() + 30_000; !done(); await wait(20)) if (Date.now() > end) assert.fail(`not in time: ${what}`);
}
async function udp(t: TestContext): Promise<Socket> {
	const s = createSocket("udp4");
	await new Promise<void>((r) => s.bind(0, "127.0.0.1", r));
	t.after(() => s.close());
	return s;
}

/** Deadline for an answer: the nodes of the network run in this process and may be late when much runs at the same time. */
const ANSWER_MS = 2000;

type Dict = Map<string, Bencode>;
/** A node of the public network, as far as a client sees one; `answer` lets it lie or be silent. */
type Fake = { id: Uint8Array; port: number; items: Map<string, Dict>; asked: { q: string; id: string; ro: Bencode | undefined }[]; answer?: (q: string, r: Dict) => Dict | Uint8Array | undefined };

async function network(t: TestContext, n: number): Promise<{ nodes: Fake[]; bootstrap: string[] }> {
	const nodes: Fake[] = [];
	for (let i = 0; i < n; i++) {
		const socket = await udp(t);
		const f: Fake = { id: new Uint8Array(randomBytes(20)), port: socket.address().port, items: new Map(), asked: [] };
		nodes.push(f);
		socket.on("message", (b, from) => {
			const m = decodeBencode(new Uint8Array(b)) as Dict;
			const a = m.get("a") as Dict;
			const q = new TextDecoder().decode(m.get("q") as Uint8Array);
			f.asked.push({ q, id: toHex(a.get("id") as Uint8Array), ro: m.get("ro") });
			const send = (x: Uint8Array) => socket.send(x, from.port, from.address);
			const r = dict({ id: f.id });
			const target = a.get("target") as Uint8Array | undefined;
			if (target) {
				const near = nodes.toSorted((x, y) => dhtCompareDistance(target, x.id, y.id)).slice(0, 8);
				r.set("nodes", new Uint8Array(near.flatMap((x) => [...x.id, 127, 0, 0, 1, x.port >> 8, x.port & 255])));
			}
			if (q === "get") for (const [k, x] of [["token", text("token")] as const, ...(f.items.get(toHex(target!)) ?? [])]) r.set(k, x);
			if (q === "put") {
				assert.deepEqual(a.get("token"), text("token"));
				const key = createHash("sha1").update(a.get("k") as Uint8Array).digest("hex");
				const old = f.items.get(key)?.get("seq") as number | undefined;
				if (old !== undefined && old >= (a.get("seq") as number)) return send(encodeBencode(dict({ e: [302, text("old")], t: m.get("t")!, y: text("e") })));
				f.items.set(key, new Map(["k", "seq", "sig", "v"].map((k) => [k, a.get(k)!])));
			}
			const out = f.answer ? f.answer(q, r) : r;
			if (out) send(out instanceof Uint8Array ? out : encodeBencode(dict({ r: out, t: m.get("t")!, y: text("r") })));
		});
	}
	return { nodes, bootstrap: [`127.0.0.1:${nodes[0]!.port}`] };
}

/** A client with its loop. A set `clock` must go on, or the requests per second never end. */
async function client(t: TestContext, id: Identity, bootstrap: string[], o: { addrs?: string[]; now?: () => number; clock?: () => number; cache?: string } = {}): Promise<MainlineRun> {
	const service = await startMainline({ ips: ["127.0.0.1"], port: null, timeoutMs: ANSWER_MS, ...(o.now ? { now: o.now } : {}), ...(o.clock ? { clock: o.clock } : {}) });
	const r = startMainlineRun(service, { identity: id, kNets: () => [kNet], bootstrap, addrs: () => (o.addrs ?? []).map(parseMultiaddr), tickMs: 50, random: () => 0.5, ...(o.cache ? { cache: o.cache } : {}) });
	t.after(() => closeMainlineRun(r));
	return r;
}

const ADDR = "/ip4/203.0.113.7/tcp/4100";
/** In the first hour of a day each search asks for yesterday too, in the last one the entry of tomorrow goes out. */
const noon = () => Math.floor(Date.now() / 86_400_000) * 86_400_000 + 43_200_000;
const texts = (a: Uint8Array[] | null) => a?.map(multiaddrText) ?? null;
const keyOf = (id: Identity, day: number) => toHex(mainlineTarget(mainlineKey(kNet, id.peerId, day)));

test("one publishes, another finds it only with the peer ID; every search shows another ID", async (t) => {
	const net = await network(t, 12);
	const now = noon();
	const a = await client(t, identity(1), net.bootstrap, { addrs: [ADDR], now: () => now });
	await until("published", () => a.names[0]!?.published > 0);
	assert.equal(a.names[0]?.published, 8);
	assert.equal(mainlineRunStatus(a).state, "ready");
	const b = await client(t, identity(2), net.bootstrap, { now: () => now });
	await until("ready", () => b.state === "ready");
	assert.deepEqual(texts(await mainlineLookup(b.service, kNet, identity(1).peerId)), [ADDR]);
	assert.equal(await mainlineLookup(b.service, kNet, identity(3).peerId), null);
	assert.equal(await mainlineLookup(b.service, netKey("another"), identity(1).peerId), null);
	assert.equal(b.names[0]!.published, 0, "without an address nothing goes out");
	const asked = net.nodes.flatMap((n) => n.asked);
	assert.ok(asked.every((x) => x.ro === 1), "every request says that the node only asks");
	const ids = (q: string) => new Set(asked.filter((x) => x.q === q).map((x) => x.id)).size;
	assert.equal(ids("get"), 4, "another ID for every search");
	assert.ok(!asked.some((x) => [a, b].some((r) => toHex(r.service.table.self) === x.id)), "the ID of the table stays inside");
});

test("nodes that lie change nothing: one honest one of eight is enough", async (t) => {
	const net = await network(t, 12);
	const peer = identity(1);
	const now = noon();
	const a = await client(t, peer, net.bootstrap, { addrs: [ADDR], now: () => now });
	await until("published", () => a.names[0]?.published === 8);
	const other = createMainlineEntry(identity(9), kNet, [parseMultiaddr("/ip4/198.51.100.1/tcp/1")], now * 1000 + 1, Math.floor(now / 86_400_000), new Uint8Array(12));
	const lies: ((r: Dict) => Dict | Uint8Array | undefined)[] = [
		(r) => new Map(r).set("sig", new Uint8Array(64)),
		(r) => new Map(r).set("seq", (r.get("seq") as number) + 5), // later than signed
		(r) => new Map([...r, ...dict(other)]),
		(r) => new Map(r).set("id", new Uint8Array(20)),
		(r) => new Map(r).set("nodes", new Uint8Array(27)),
		() => new Uint8Array(20_000).fill(0x6c),
		() => undefined,
	];
	const holders = net.nodes.filter((n) => n.items.size > 0);
	assert.equal(holders.length, 8);
	const b = await client(t, identity(2), net.bootstrap, { now: () => now });
	await until("ready", () => b.state === "ready");
	lies.forEach((lie, i) => (holders[i]!.answer = (q, r) => (q === "get" ? lie(r) : r)));
	const found: (string[] | null)[] = [];
	const got = await mainlineLookup(b.service, kNet, peer.peerId, { found: (x) => found.push(texts(x)) });
	assert.deepEqual([texts(got), found], [[ADDR], [[ADDR]]]);
});

test("the later entry wins, and each better one is passed on at once", async (t) => {
	const net = await network(t, 8);
	const peer = identity(1);
	const now = noon();
	const day = Math.floor(now / 86_400_000);
	net.nodes.forEach((n, i) => {
		const more = i === 5 ? 1 : 0;
		n.items.set(keyOf(peer, day), dict(createMainlineEntry(peer, kNet, [parseMultiaddr(`/ip4/203.0.113.7/tcp/${4100 + more}`)], now * 1000 + more, day, new Uint8Array(12))));
	});
	const b = await client(t, identity(2), net.bootstrap, { now: () => now });
	await until("ready", () => b.state === "ready");
	const found: string[] = [];
	assert.deepEqual(texts(await mainlineLookup(b.service, kNet, peer.peerId, { found: (x) => found.push(...texts(x)!) })), ["/ip4/203.0.113.7/tcp/4101"]);
	assert.equal(found.at(-1), "/ip4/203.0.113.7/tcp/4101");
	assert.ok(found.length <= 2);
});

test("an entry goes out again with new addresses and after an hour, that of tomorrow before midnight", async (t) => {
	const net = await network(t, 8);
	const today = Math.floor(Date.now() / 86_400_000);
	const midnight = (today + 1) * 86_400_000;
	const start = midnight - 3 * 3_600_000;
	const real = monotonicNow();
	let ahead = 0;
	const passed = () => monotonicNow() - real + ahead;
	const addrs = [ADDR];
	const a = await client(t, identity(1), net.bootstrap, { addrs, now: () => start + passed(), clock: passed });
	const seqs = (day: number) => net.nodes.flatMap((n) => n.items.get(keyOf(identity(1), day))?.get("seq") ?? []) as number[];
	await until("published", () => seqs(today).length === 8);
	const first = Math.max(...seqs(today));
	await wait(200);
	assert.ok(seqs(today).every((x) => x === first), "nothing before it is due");
	addrs.push("/ip4/203.0.113.7/tcp/4101");
	// The next time is set only after the last answer; a clock moved before that would put it off by an hour.
	await until("new addresses", () => seqs(today).every((x) => x > first) && a.names[0]!.schedule.get(today)!.due > start + passed());
	const second = Math.max(...seqs(today));
	ahead = 3_600_000;
	await until("an hour later", () => seqs(today).every((x) => x > second));
	assert.equal(seqs(today + 1).length, 0);
	ahead = midnight - start - 600_000;
	await until("the time for tomorrow drawn", () => a.names[0]!.schedule.has(today + 1));
	assert.equal(seqs(today + 1).length, 0);
	ahead = midnight - start - 200_000;
	await until("tomorrow", () => seqs(today + 1).length === 8);
	const b = await client(t, identity(2), net.bootstrap, { now: () => midnight + 1000 });
	await until("ready", () => b.state === "ready");
	assert.deepEqual(texts(await mainlineLookup(b.service, kNet, identity(1).peerId)), addrs);
});

test("before a switch of the network key the entry goes out under both, after it only under the new one (2.6)", async (t) => {
	const net = await network(t, 8);
	const next = netKey("two");
	let kNets = [kNet];
	const now = noon();
	let ahead = 0;
	const service = await startMainline({ ips: ["127.0.0.1"], port: null, timeoutMs: ANSWER_MS, now: () => now + ahead });
	const a = startMainlineRun(service, { identity: identity(1), kNets: () => kNets, bootstrap: net.bootstrap, addrs: () => [parseMultiaddr(ADDR)], tickMs: 50, random: () => 0.5 });
	t.after(() => closeMainlineRun(a));
	const b = await client(t, identity(2), net.bootstrap, { now: () => now });
	const find = async (k: Uint8Array) => {
		const r = await mainlineLookup(b.service, k, identity(1).peerId);
		return r && texts(r);
	};
	await until("published", () => a.names[0]?.published === 8 && b.state === "ready");
	assert.equal(await find(next), null);
	kNets = [kNet, next];
	await until("under both", () => a.names[1]?.published === 8);
	assert.deepEqual([await find(kNet), await find(next)], [[ADDR], [ADDR]]);
	assert.equal(mainlineRunStatus(a).published, 8);
	kNets = [next];
	await until("only the new one", () => a.names.length === 1);
	const puts = () => net.nodes.flatMap((n) => n.asked).filter((x) => x.q === "put").length;
	const before = puts();
	ahead = 3_700_000;
	await until("an hour later", () => puts() === before + 8);
	assert.deepEqual(a.names.map((n) => [n.kNet, n.published]), [[next, 8]]);
});

test("after a restart with a clock that is behind, seq still grows", async (t) => {
	const net = await network(t, 8);
	const now = noon();
	const a = await client(t, identity(1), net.bootstrap, { addrs: [ADDR], now: () => now });
	await until("published", () => a.names[0]?.published === 8);
	await closeMainlineRun(a);
	const b = await client(t, identity(1), net.bootstrap, { addrs: ["/ip4/203.0.113.8/tcp/1"], now: () => now - 60_000 });
	await until("published again", () => b.names[0]?.published === 8);
	assert.deepEqual([...b.names[0]!.seqs.values()], [now * 1000 + 1]);
});

test("without answers the node is alone, asks later and later, and comes back; mainline.cache is enough for a start", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-mainline-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cache = join(dir, MAINLINE_CACHE_FILE);
	const net = await network(t, 8);
	let ahead = 0;
	const a = await client(t, identity(1), net.bootstrap, { addrs: [ADDR], cache, clock: () => monotonicNow() + ahead });
	await until("published", () => a.names[0]?.published === 8);
	for (const n of net.nodes) n.answer = () => undefined;
	assert.equal(await mainlineLookup(a.service, kNet, identity(3).peerId), null);
	await until("alone", () => a.state === "alone" && a.fails === 1);
	assert.equal(mainlineRunStatus(a).contacts, 0);
	const asked = () => net.nodes.reduce((n, x) => n + x.asked.length, 0);
	const before = asked();
	await wait(300);
	assert.equal(asked(), before, "it waits");
	for (const n of net.nodes) delete n.answer;
	ahead = 5000;
	await until("back", () => a.state === "ready");
	await closeMainlineRun(a);
	assert.equal(loadMainlineCache(cache, Date.now()).length, 8);
	const b = await client(t, identity(2), [], { cache });
	await until("ready from the cache", () => b.state === "ready");
	await closeMainlineRun(b);
	writeFileSync(cache, "broken");
	// a name is not looked up while the socket is on loopback
	const c = await client(t, identity(2), ["does-not-exist.example.org:1"], { cache });
	await until("alone", () => c.state === "alone");
});

test("an answer counts only from the address that was asked and with the ID of the request", async (t) => {
	const s = await startMainline({ ips: ["127.0.0.1"], port: null, timeoutMs: ANSWER_MS });
	t.after(() => closeMainline(s));
	const node = await udp(t);
	const stranger = await udp(t);
	const id = new Uint8Array(20).fill(7);
	const ask = async (from: Socket, change: (txid: Uint8Array) => Uint8Array, want?: Uint8Array) => {
		node.once("message", (b) => {
			const txid = (decodeBencode(new Uint8Array(b)) as Dict).get("t") as Uint8Array;
			from.send(encodeBencode(dict({ r: dict({ id }), t: change(txid), y: text("r") })), s.port, "127.0.0.1");
		});
		const a = await mainlineAsk(s, { ip: new Uint8Array([127, 0, 0, 1]), port: node.address().port, ...(want ? { id: want } : {}) }, mainlineRandomId(), { kind: "ping" });
		return a && toHex(a.id);
	};
	const same = (x: Uint8Array) => x;
	assert.equal(await ask(stranger, same), undefined, "from another port");
	assert.equal(await ask(node, (x) => x.map((b) => b ^ 1)), undefined, "another transaction ID");
	assert.equal(await ask(node, same, new Uint8Array(20).fill(8)), undefined, "another node than meant");
	assert.equal(await ask(node, same, id), toHex(id));
	assert.equal(s.open.size, 0);
});

test("at most 20 requests in every second", () => {
	const sent: number[] = [];
	const at: number[] = [];
	for (let now = 0; at.length < 65; ) {
		const w = mainlineWait(sent, now);
		assert.ok(w >= 0 && w <= 1000);
		if (w === 0) at.push(now);
		now += w === 0 ? (at.length % 3) * 7 : w;
	}
	for (let i = MAINLINE_RATE; i < at.length; i++) assert.ok(at[i]! - at[i - MAINLINE_RATE]! >= 1000);
});

test("where the socket is", () => {
	const cases: [string[], string][] = [
		[[], "0.0.0.0"],
		[["0.0.0.0", "::"], "0.0.0.0"],
		[["::"], "0.0.0.0"],
		[["127.0.0.1", "192.0.2.7"], "192.0.2.7"],
		[["::1", "127.0.0.2"], "127.0.0.2"],
		[["::1"], "127.0.0.1"],
	];
	for (const [ips, want] of cases) assert.equal(mainlineIp(ips), want, ips.join());
});

/** A TCP port on 127.0.0.1 that is free. */
async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const { port } = s.address() as { port: number };
	await new Promise<void>((r) => s.close(() => r()));
	return port;
}

/** A running node on 127.0.0.1 that publishes its address; everybody has the right for "echo". */
async function node(t: TestContext, n: number, json: Record<string, unknown>): Promise<{ n: RunningNode; at: string; dir: string }> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-mainline-"));
	const root = createRoot(new Uint8Array(32).fill(7), "classic");
	const at = `/ip4/127.0.0.1/tcp/${await freePort()}`;
	const file = join(dir, "node.json");
	writeFileSync(join(dir, "node.seed"), n.toString(16).padStart(2, "0").repeat(32) + "\n");
	saveHeld(heldDir(file), (await issueToken(root, { holder: identity(n).peerId, rights: ["echo"], prefixes: ["admin."], expires: new Date(Date.now() + 86_400_000) })) as TokenBundle);
	writeFileSync(file, JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: [at], announce: [at], mdns: false, local: false, roots: [rootIdText(root.rootId)], connect: { lookup: false }, limits: { datalogTimeMs: 1000 }, adminRemote: true, ...json }));
	const running = await runNode(file, { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], dialLoopback: true, mainlineTest: { tickMs: 50, timeoutMs: ANSWER_MS } }).catch((e) => {
		rmSync(dir, { recursive: true, force: true });
		throw e;
	});
	t.after(async () => {
		await running.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { n: running, at, dir };
}

test("nodes: a connection only with the peer ID; off means off", async (t) => {
	const net = await network(t, 10);
	const mainline = { bootstrap: net.bootstrap };
	const gets = () => net.nodes.reduce((n, x) => n + x.asked.filter((y) => y.q === "get").length, 0);
	const a = await node(t, 1, { mainline });
	const b = await node(t, 2, { mainline, announce: [] });
	await until("A is published", () => nodeMainlineStatus(a.n)!.published === 8);
	await until("B is ready", () => nodeMainlineStatus(b.n)!.state === "ready");
	assert.deepEqual(texts(await nodeMainlineLookup(b.n, a.n.peerId)), [a.at]);
	assert.equal(await nodeCall(b.n, a.n.peerId, "echo", ["hello"]), "hello");
	const status = (await nodeCall(b.n, a.n.peerId, "admin.status")) as { [k: string]: Value };
	assert.deepEqual({ ...(status.mainline as object), contacts: 0 }, { state: "ready", contacts: 0, published: 8, "weak-key": true, "too-large": false });
	const config = (await nodeCall(b.n, a.n.peerId, "admin.config.get")) as { [k: string]: Value };
	assert.deepEqual({ ...(config.mainline as object) }, { on: true, bootstrap: net.bootstrap, port: null });

	const off = await node(t, 3, {});
	assert.equal(nodeMainlineStatus(off.n), null);
	assert.deepEqual([a, off].map((x) => x.n.discovery.includes("mainline")), [true, false]);
	await assert.rejects(nodeMainlineLookup(off.n, a.n.peerId), { code: "config" });
	const quiet = await node(t, 4, { mainline, announce: [], connect: { lookup: false, pkarr: false } });
	await until("ready", () => nodeMainlineStatus(quiet.n)!.state === "ready");
	const before = gets();
	await assert.rejects(nodeConnect(off.n, a.n.peerId));
	await assert.rejects(nodeConnect(quiet.n, a.n.peerId), "connect.pkarr counts for Mainline too");
	assert.equal(gets(), before);
	await off.n.close();
	await a.n.close();
	assert.deepEqual([a, off].map((x) => existsSync(join(x.dir, MAINLINE_CACHE_FILE))), [true, false]);
});

test("a node that listens only with WebSocket on loopback stays there", async (t) => {
	const net = await network(t, 10);
	const a = await node(t, 1, { mainline: { bootstrap: net.bootstrap }, listen: ["/ip4/127.0.0.1/tcp/0/ws"] });
	// it asks these start contacts and publishes a private address only if it knows that it is on loopback
	await until("published", () => nodeMainlineStatus(a.n)!.published === 8);
});

test("on loopback no packet goes to another address, whoever names it", async (t) => {
	const net = await network(t, 3);
	const far = new Uint8Array([203, 0, 113, 9]);
	const named = new Uint8Array([...randomBytes(20), ...far, 26, 225]);
	for (const f of net.nodes) f.answer = (q, r) => (q === "ping" ? r : r.set("nodes", new Uint8Array([...named, ...(r.get("nodes") as Uint8Array)])));
	const dir = mkdtempSync(join(tmpdir(), "alligator-mainline-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cache = join(dir, MAINLINE_CACHE_FILE);
	saveDhtCache(cache, [{ peerId: new Uint8Array(randomBytes(20)) as PeerId, ip: far, port: 6881, seen: Date.now() }]);
	const service = await startMainline({ ips: ["127.0.0.1"], port: null, timeoutMs: ANSWER_MS });
	const send = service.socket.send.bind(service.socket) as (...a: unknown[]) => void;
	const to = new Set<unknown>();
	service.socket.send = ((b: unknown, port: unknown, ip: unknown, done: unknown) => {
		to.add(ip);
		if (ip === "127.0.0.1") send(b, port, ip, done);
	}) as Socket["send"];
	const r = startMainlineRun(service, { identity: identity(1), kNets: () => [kNet], bootstrap: ["203.0.113.9:6881", ...net.bootstrap], addrs: () => [parseMultiaddr(ADDR)], tickMs: 50, cache });
	t.after(() => closeMainlineRun(r));
	await until("published", () => r.names[0]?.published === 3);
	assert.deepEqual([...to], ["127.0.0.1"]);
});

test("addresses that fit into no entry: no search, the status says why, and others go out again", async (t) => {
	const net = await network(t, 10);
	const long = (n: number) => `/dns/${`${"x".repeat(60)}.`.repeat(3)}n${n}.example/tcp/443/tls/ws`;
	let addrs = Array.from({ length: 8 }, (_, i) => long(i));
	assert.equal(mainlineFits(identity(1).peerId, kNet, addrs.map(parseMultiaddr)), false);
	assert.equal(mainlineFits(identity(1).peerId, kNet, [ADDR, ADDR].map(parseMultiaddr)), true);
	const service = await startMainline({ ips: ["127.0.0.1"], port: null, timeoutMs: ANSWER_MS });
	const r = startMainlineRun(service, { identity: identity(1), kNets: () => [kNet], bootstrap: net.bootstrap, addrs: () => addrs.map(parseMultiaddr), tickMs: 20, random: () => 0 });
	t.after(() => closeMainlineRun(r));
	await until("ready", () => r.state === "ready");
	await wait(300);
	assert.equal(net.nodes.flatMap((n) => n.asked).filter((x) => x.q === "get").length, 0);
	assert.deepEqual({ ...mainlineRunStatus(r), contacts: 0 }, { state: "ready", contacts: 0, published: 0, tooLarge: true });
	addrs = [ADDR];
	await until("published", () => r.names[0]?.published === 8);
	assert.equal(mainlineRunStatus(r).tooLarge, false);
});

test("names of start contacts: all at once, and one without an answer does not hold up the others", async () => {
	const never = new Promise<string[]>(() => {});
	const lookup = async (host: string) => (host === "good" ? ["192.0.2.1", "192.0.2.2"] : host === "bad" ? Promise.reject(new Error("no such name")) : never);
	const texts = (l: MainlineAddress[]) => l.map((a) => `${a.ip.join(".")}:${a.port}`);
	const t0 = monotonicNow();
	assert.deepEqual(texts(await mainlineResolve(false, ["slow:1", "192.0.2.9:5", "slower:2", "bad:3", "good:4"], lookup, 1000)), ["192.0.2.9:5", "192.0.2.1:4", "192.0.2.2:4"]);
	assert.ok(monotonicNow() - t0 < 1900, "both wait at the same time");
	assert.deepEqual(texts(await mainlineResolve(true, ["127.0.0.1:5", "good:4"], lookup, 200)), ["127.0.0.1:5"], "on loopback nobody asks for a name");
});

test("closed in the moment a request goes out: it ends without an answer", async () => {
	const s = await startMainline({ ips: ["127.0.0.1"], port: null });
	const asked = mainlineAsk(s, { ip: new Uint8Array([127, 0, 0, 1]), port: 9 }, mainlineRandomId(), { kind: "ping" });
	await closeMainline(s);
	assert.equal(await asked, undefined);
});

test("nobody there: the node runs as usual; a port that is taken is an error", async (t) => {
	const silent = (await udp(t)).address().port;
	const a = await node(t, 1, { mainline: { bootstrap: [`127.0.0.1:${silent}`, "does-not-exist.example.org:1"] } });
	await until("alone", () => nodeMainlineStatus(a.n)!.state === "alone");
	const b = await node(t, 2, {});
	await nodeConnect(b.n, a.n.peerId, { addrs: [parseMultiaddr(a.at)] });
	assert.equal(await nodeCall(b.n, a.n.peerId, "echo", [1]), 1);
	await assert.rejects(node(t, 3, { mainline: { bootstrap: [], port: silent } }), { code: "mainline" });
});

test("only public addresses go out", () => {
	const all = ["/ip4/203.0.113.5/tcp/4100", "/ip4/192.168.1.5/tcp/4100", "/ip6/2001:db8::5/tcp/4100", "/ip4/127.0.0.1/tcp/1"].map(parseMultiaddr);
	assert.deepEqual(texts(mainlineOwnAddrs(all, false)), ["/ip4/203.0.113.5/tcp/4100", "/ip6/2001:db8::5/tcp/4100"]);
	assert.deepEqual(mainlineOwnAddrs(all, true), all);
});

test("the drivers of the tests never start with a public start contact", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-mainline-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const check = (mainline: unknown) => {
		// without the seed: the node creates it when it starts
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", mainline }));
		mainlineTestOnly(join(dir, "node.json"));
	};
	for (const x of [true, {}, { port: 1 }, { bootstrap: ["127.0.0.1:1", MAINLINE_BOOTSTRAP[2]] }]) assert.throws(() => check(x), { code: "config" }, JSON.stringify(x));
	for (const x of [false, { bootstrap: [] }, { bootstrap: ["127.0.0.1:1"] }]) check(x);
});
