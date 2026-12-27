// The own DHT while the network key changes (SPEC 2.4, 2.6): two keys on one UDP port, the way from
// the old to the new one, and what somebody finds who knows only the old key. Same cases in
// go/dht_switch_test.go and rust/tests/dht_switch.rs.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseAddressRecord } from "./addrrecord.ts";
import { loadDhtCache } from "./dht-cache.ts";
import { dhtLookup } from "./dht-lookup.ts";
import { dhtRunStatus } from "./dht-run.ts";
import { closeDht, dhtAsk, dhtNodeAt, startDht, startDhtBeside, type DhtService } from "./dht-service.ts";
import { activeDht, closeNodeDht, dhtServices, nodeDhtForget, nodeDhtPeer, startNodeDhtRuns, switchDht, type NodeDht } from "./dht-switch.ts";
import { createIdentity } from "./identity.ts";
import { netKey } from "./mdns.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { createKeyRing, makeRenewal, RENEWAL_SPREAD_MS, RENEWALS_FILE, saveKeyRing, takeRenewal } from "./renewals.ts";
import { createRoot } from "./roots.ts";
import { nodeDhtLookup, nodeDhtStatus, runNode, type RunningNode } from "./run.ts";

const [ONE, TWO] = [netKey("one"), netKey("two")];
const seed = (b: number) => new Uint8Array(32).fill(b);
const idOf = (n: number) => createIdentity(seed(n), "classic");
const LOCAL = new Uint8Array([127, 0, 0, 1]);

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 1500; i++) {
		if (await ok()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail(`not reached: ${what}`);
}

function tempDir(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-switch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const service = (n: number, kNet: Uint8Array, server = true, now = Date.now, timeoutMs = 300): Promise<DhtService> =>
	startDht({ now, identity: idOf(n), kNet, ips: ["127.0.0.1"], port: 0, server: () => server, tcpPort: 4100, scope: "public", perSubnet: 2, limits: { requestsPerIp: 1_000_000, storesPerIp: 1_000_000 }, timeoutMs });

const pingAt = (s: DhtService, n: number, port: number) => dhtAsk(s, dhtNodeAt(s, idOf(n).peerId, LOCAL, port, null), { kind: "ping" }).then(() => "answer", (e: Error & { code: string }) => e.code);
const ping = (s: DhtService, to: DhtService) => dhtAsk(s, dhtNodeAt(s, to.options.identity.peerId, LOCAL, to.port, null), { kind: "ping" }).then(() => "answer", (e: Error & { code: string }) => e.code);

test("two keys on one port: each packet reaches the service of its key; the last one closes the socket", async (t) => {
	const a = await service(1, ONE);
	const b = startDhtBeside(a, TWO);
	const [one, two, other] = [await service(2, ONE), await service(3, TWO), await service(4, netKey("three"))];
	t.after(() => Promise.all([a, b, one, two, other].map(closeDht)));
	assert.equal(a.port, b.port);
	assert.deepEqual([await ping(one, a), await ping(two, b), await ping(other, a)], ["answer", "answer", "dht-timeout"]);
	assert.deepEqual([await ping(a, one), await ping(b, two), await ping(a, two)], ["answer", "answer", "dht-timeout"]);
	// a server that has asked is a contact only under its key
	const peers = (s: DhtService) => s.table.buckets.flatMap((x) => x.contacts.map((c) => c.node.peerId));
	assert.deepEqual([peers(a), peers(b)], [[idOf(2).peerId], [idOf(3).peerId]]);
	await closeDht(a);
	assert.deepEqual([await ping(one, a), await ping(two, b)], ["dht-timeout", "answer"]);
	assert.throws(() => startDhtBeside(a, ONE), { code: "dht-closed" });
	await closeDht(b);
	assert.equal(await ping(two, b), "dht-timeout");
	const again = await startDht({ ...b.options, port: b.port, kNet: ONE });
	assert.equal(again.port, b.port, "the port is free again");
	await closeDht(again);
});

test("the servers move to the new key without a new start contact, also one that hears of it later", async (t) => {
	const dir = tempDir(t);
	const nets = new Map<number, Uint8Array[]>();
	const start = async (n: number, bootstrap: string[]): Promise<NodeDht> => {
		nets.set(n, [ONE]);
		const options = { addrs: () => [parseMultiaddr(`/ip4/192.0.2.${n}/tcp/4100`)], bootstrap, cache: join(dir, `${n}.cache`), tickMs: 50 };
		// time enough for an answer also on a slow computer: after a failure the next attempt is seconds away
		const d = startNodeDhtRuns(await service(n, ONE, true, Date.now, 3000), options, () => nets.get(n)!, 50);
		t.after(() => closeNodeDht(d));
		return d;
	};
	const a = await start(1, []);
	const all = [a];
	for (const n of [2, 3, 4]) all.push(await start(n, [`/ip4/127.0.0.1/udp/${activeDht(a).service.port}`]));
	const find = async (s: DhtService, n: number) => {
		const rec = await dhtLookup(s, idOf(n).peerId);
		return rec && parseAddressRecord(rec).addrs.map(multiaddrText).join();
	};
	const ready = (d: NodeDht, contacts: number) => dhtRunStatus(d.runs.at(-1)!).contacts >= contacts && d.runs.at(-1)!.published > 0;
	await until("all know each other", () => all.every((d) => ready(d, 3)));
	// an hour before the switch: 1 to 3 have the new key, 4 not yet
	for (const n of [1, 2, 3]) nets.set(n, [ONE, TWO]);
	await until("three under the new key", () => all.slice(0, 3).every((d) => d.runs.length === 2 && ready(d, 2)));
	assert.equal(activeDht(a).service.options.kNet, ONE);
	assert.deepEqual(new Set(dhtServices(a).map((s) => s.port)).size, 1);
	assert.equal(await find(a.runs[1]!.service, 3), "/ip4/192.0.2.3/tcp/4100");
	assert.equal(await find(a.runs[1]!.service, 4), null);
	assert.equal(await find(activeDht(a).service, 4), "/ip4/192.0.2.4/tcp/4100");
	nets.set(4, [ONE, TWO]);
	await until("4 under the new key", () => ready(all[3]!, 3));
	// the switch, then five minutes later the end of the old key
	for (const n of [1, 2, 3, 4]) nets.set(n, [TWO, ONE]);
	await until("the new one applies", () => all.every((d) => activeDht(d).service.options.kNet === TWO));
	assert.deepEqual(all.map((d) => d.runs.length), [2, 2, 2, 2]);
	const old = a.runs[1]!;
	for (const n of [1, 2, 3, 4]) nets.set(n, [TWO]);
	await until("the old one is over", () => all.every((d) => d.runs.length === 1) && old.service.closed);
	assert.equal(await find(activeDht(all[3]!).service, 2), "/ip4/192.0.2.2/tcp/4100");
	// somebody with only the old key, who knows the address of a server
	const left = await service(9, ONE, false);
	t.after(() => closeDht(left));
	assert.equal(await ping(left, activeDht(a).service), "dht-timeout");
	assert.equal(await find(left, 2), null);
});

test("dht.cache holds the contacts of the key that applies; a peer is shown and forgotten under both", async (t) => {
	const dir = tempDir(t);
	let kNets = [ONE];
	const cache = join(dir, "dht.cache");
	const s = await service(1, ONE);
	const d = startNodeDhtRuns(s, { addrs: () => [], cache, tickMs: 50 }, () => kNets, 60_000);
	t.after(() => closeNodeDht(d));
	const [one, two] = [await service(2, ONE), await service(3, TWO)];
	t.after(() => Promise.all([one, two].map(closeDht)));
	assert.equal(await ping(s, one), "answer");
	const started: number[] = [];
	d.started = (r) => void started.push(r.service.port);
	kNets = [ONE, TWO];
	await switchDht(d);
	assert.deepEqual(started, [s.port]);
	assert.equal(await ping(d.runs[1]!.service, two), "answer");
	assert.equal(nodeDhtPeer(d, idOf(3).peerId).contact?.port, two.port);
	kNets = [TWO];
	await switchDht(d);
	assert.equal(existsSync(cache), false, "the old one writes nothing at its end");
	assert.equal(nodeDhtForget(d, idOf(2).peerId), true, "from the start contacts of the new one");
	assert.equal(nodeDhtForget(d, idOf(2).peerId), false);
	await closeNodeDht(d);
	assert.deepEqual(loadDhtCache(cache, Date.now()).map((c) => c.peerId), [idOf(3).peerId]);
});

test("running nodes find each other before, at and after the switch; who missed it does not", async (t) => {
	const real = Date.now();
	const from = real + 90 * 60_000;
	let ahead = 0;
	let others = 0;
	const now = () => Date.now() + ahead;
	const root = createRoot(seed(90), "classic");
	const m = makeRenewal(createKeyRing("one"), { root }, from - RENEWAL_SPREAD_MS, {}, "two");
	const node = async (n: number, knows: boolean, bootstrap: string[], mode = "server"): Promise<RunningNode> => {
		const dir = tempDir(t);
		writeFileSync(join(dir, "node.seed"), n.toString(16).padStart(2, "0").repeat(32));
		const at = ["/ip4/127.0.0.1/tcp/0"];
		const announce = [`/ip4/127.0.0.1/tcp/${4100 + n}`];
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: at, announce, mdns: false, local: false, roots: [], connect: { lookup: false }, dht: { mode, bootstrap, port: null } }));
		const ring = createKeyRing("one");
		if (knows) takeRenewal(ring, m.entry, [m.key], real, () => true);
		if (knows) saveKeyRing(join(dir, RENEWALS_FILE), ring);
		const r = await runNode(join(dir, "node.json"), { dialLoopback: true, now: n === 1 ? now : () => Date.now() + others, dhtTest: { tickMs: 50, timeoutMs: 300 } });
		t.after(() => r.close());
		return r;
	};
	const a = await node(1, true, []);
	const at = [`/ip4/127.0.0.1/udp/${a.dhtPort}`];
	const [b, c] = [await node(2, true, at), await node(3, true, at, "client")];
	const missed = await node(4, false, at, "client"); // as a server it would still have the old entries itself for an hour
	const finds = async (x: RunningNode, n: number) => (await nodeDhtLookup(x, idOf(n).peerId)) !== null;
	await until("everyone under the old key", async () => (await finds(c, 2)) && (await finds(b, 3)) && (await finds(c, 4)) && (await finds(missed, 2)));
	assert.equal(nodeDhtStatus(a)!.mode, "server");
	// Half an hour before the switch. Somebody who only knows the new key looks whether they are there:
	// first the server, so that the first try of the others does not go to nobody and is repeated only
	// after a minute.
	ahead = 60 * 60_000;
	const fresh = await service(9, TWO, false, now);
	t.after(() => closeDht(fresh));
	await until("the server under the new key", async () => (await pingAt(fresh, 1, a.dhtPort!)) === "answer");
	others = ahead;
	await until("the others under the new key", async () => (await dhtLookup(fresh, idOf(2).peerId)) !== null && (await dhtLookup(fresh, idOf(3).peerId)) !== null);
	assert.equal(await dhtLookup(fresh, idOf(4).peerId), null);
	await until("still everyone under the old key", async () => (await finds(missed, 2)) && (await finds(c, 4)));
	ahead = others = 91 * 60_000;
	await until("right after the switch", async () => !(await finds(c, 4)));
	await until("everyone who has the new key", async () => (await finds(c, 2)) && (await finds(b, 3)));
	ahead = others = 96 * 60_000;
	await until("the old key is over", async () => !(await finds(missed, 2)));
	await until("everyone who has the new key", async () => (await finds(c, 2)) && (await finds(b, 3)));
});
