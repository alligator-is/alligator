// "verify" of the DHT on 127.0.0.1 (SPEC 2.3, PLANUNG DH14, 4d.5): first services with a check
// that only this file decides, then whole nodes with tokens.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { createDhtEntry, dhtBlindKey, dhtNodeId, dhtTarget } from "./dht-entry.ts";
import { createDhtJoin, dhtJoinMethod, type DhtJoinOptions, DHT_JOIN } from "./dht-join.ts";
import { dhtFind, dhtLookup } from "./dht-lookup.ts";
import { DHT_CHECK_SOURCE_MS, DHT_RENEW_MS } from "./dht-check.ts";
import { closeDhtRun, dhtRunStatus, startDhtRun, type DhtRun, type DhtRunOptions } from "./dht-run.ts";
import { closeDht, dhtAsk, dhtForget, dhtHint, dhtNodeAt, dhtStatus, startDht, type DhtService, type DhtServiceOptions } from "./dht-service.ts";
import { dhtCheck, dhtGrant, dhtRenew, dhtVerifyKnown, DHT_VERIFIED_MS } from "./dht-verify.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { ipBytes, netKey } from "./mdns.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createRoot, inspectToken, issueToken, rootIdText, signRevocation } from "./roots.ts";
import { isCallError } from "./rpc.ts";
import { nodeCall, nodeConnect, nodeConns, nodeDhtLookup, nodeDhtStatus, runNode, type RunningNode } from "./run.ts";
import { toHex } from "./bytes.ts";

const kNet = netKey("dht-verify-test");
const LOOP = ipBytes("127.0.0.1")!;
const DAY = 86_400_000;
const seed = (n: number) => new Uint8Array(32).fill(n);
const idOf = (n: number) => createIdentity(seed(n), "classic");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 500; i++) {
		if (await ok()) return;
		await sleep(20);
	}
	assert.fail(`not reached: ${what}`);
}

// ---- services ----

/** A network whose rule is a list: who is on it may call `node.dht.join` everywhere. */
type Net = { all: Map<number, DhtService>; allowed: Set<number>; version: number; calls: [number, number][]; until: number };
const network = (...allowed: number[]): Net => ({ all: new Map(), allowed: new Set(allowed), version: 0, calls: [], until: Infinity });

/** Node `n` calls at node `m`; both hear of it like over a connection. */
async function mockJoin(net: Net, n: number, m: number): Promise<boolean> {
	net.calls.push([n, m]);
	await sleep(5);
	const grant = (at: number, peer: number) => {
		if (net.allowed.has(peer)) dhtGrant(net.all.get(at)!, idOf(peer).peerId, { until: net.until, holds: () => net.allowed.has(peer) });
		return net.allowed.has(peer);
	};
	if (!grant(m, n)) throw new Error("403");
	grant(n, m);
	return false;
}

async function service(t: TestContext, net: Net, n: number, o: Partial<DhtServiceOptions> = {}): Promise<DhtService> {
	const nodeOf = (peer: Uint8Array) => [...net.all].find(([, s]) => toHex(s.options.identity.peerId) === toHex(peer))![0];
	const verify = { join: (node: { peerId: Uint8Array }) => mockJoin(net, n, nodeOf(node.peerId)), version: () => net.version };
	const s = await startDht({ identity: idOf(n), kNet, ips: ["127.0.0.1"], port: 0, server: () => true, tcpPort: 4100, scope: "public", perSubnet: 2, limits: { requestsPerIp: 1_000_000 }, verify, ...o });
	net.all.set(n, s);
	t.after(() => closeDht(s));
	return s;
}

const at = (s: DhtService) => ({ ip: LOOP, port: s.port, peerId: s.options.identity.peerId });
const known = (s: DhtService) => s.table.buckets.flatMap((b) => [...b.contacts, ...b.replacements]).map((c) => toHex(c.node.peerId)).sort();
const peers = (...n: number[]) => n.map((x) => toHex(idOf(x).peerId)).sort();

test("only verified contacts come into the table and into answers", async (t) => {
	const net = network(1, 2, 3);
	const [a, b, c] = [await service(t, net, 1), await service(t, net, 2), await service(t, net, 3)];
	const open = await service(t, net, 4, { verify: undefined }); // no token, asks without checking
	dhtHint(a, at(b));
	dhtHint(c, at(b));
	dhtHint(open, at(a));
	dhtHint(open, at(b));
	dhtHint(a, at(open));
	await until("A, B and C", () => known(b).length === 2 && known(a).length >= 1 && known(c).length >= 1);
	await until("the other one knows A and B", () => known(open).length === 2);
	await sleep(100);
	assert.deepEqual(known(b), peers(1, 3), "4 has asked B and answered it, but shown no token");
	assert.ok(!known(a).includes(peers(4)[0]!) && !known(c).includes(peers(4)[0]!));
	const reply = (await dhtAsk(open, at(b), { kind: "find_node", target: idOf(9).peerId.subarray(0, 32) })).reply;
	assert.deepEqual("contacts" in reply && reply.contacts.map((x) => toHex(x.peerId)).sort(), peers(1, 3), "it may still ask");
	assert.deepEqual([dhtStatus(b).verified, dhtStatus(open).verified], [2, null]);
	// whoever 4 names is not even asked
	const other = network(1, 2, 3);
	for (const [n, x] of net.all) other.all.set(n, x);
	const d = await service(t, other, 5);
	await dhtAsk(d, at(open), { kind: "find_node", target: seed(1) }).catch(() => {});
	await sleep(50);
	assert.deepEqual([known(d), other.calls.filter(([, m]) => m !== 4)], [[], []]);
	// store stays open for everyone
	const now = Date.now();
	const entry = createDhtEntry(idOf(4), kNet, [parseMultiaddr("/ip4/192.0.2.4/tcp/4100")], 3600, now, Math.floor(now / DAY), seed(1).subarray(0, 12));
	assert.deepEqual((await dhtAsk(open, at(b), { kind: "store", entry })).reply, { kind: "store", result: "ok" });
});

test("a search checks whom it hears of; an answer of an unverified server does not count", async (t) => {
	const net = network(1, 2, 3, 5);
	const [a, b, c, bad] = [await service(t, net, 1), await service(t, net, 2), await service(t, net, 3), await service(t, net, 4, { verify: undefined })];
	const s = await service(t, net, 5, { server: () => false });
	const now = Date.now();
	const day = Math.floor(now / DAY);
	const entry = createDhtEntry(idOf(9), kNet, [parseMultiaddr("/ip4/192.0.2.9/tcp/4100")], 3600, now, day, seed(1).subarray(0, 12));
	await dhtAsk(a, at(bad), { kind: "store", entry });
	// A and B know the one without a token, although they should not (as if their rule were another)
	for (const x of [a, b]) x.table.buckets[0]!.contacts.push({ node: dhtNodeAt(x, idOf(4).peerId, LOOP, bad.port, 4100), lastSeen: now, fails: 0 });
	dhtHint(b, at(c));
	dhtHint(s, at(b));
	await until("contacts", () => known(s).length === 1 && known(b).length >= 1);
	assert.equal(await dhtLookup(s, idOf(9).peerId), null, "only 4 has the entry");
	assert.ok(net.calls.some(([x, y]) => x === 5 && y === 4), "it was checked");
	await dhtAsk(a, at(c), { kind: "store", entry });
	assert.notEqual(await dhtLookup(s, idOf(9).peerId), null, "now C has it too");
	const found = await dhtFind(s, dhtTarget(dhtBlindKey(kNet, idOf(9).peerId, day)));
	assert.ok(found.length > 0 && found.every((n) => toHex(n.peerId) !== peers(4)[0]));
});

test("verified ends with the token, after a day, and at once with a revocation", async (t) => {
	const net = network(1, 2, 3);
	let [now, ms] = [Date.now(), 0];
	const o = { now: () => now, clock: () => ms };
	const pass = (x: number) => void ((now += x), (ms += x));
	net.until = now + 3 * DAY;
	const [a, b, c] = [await service(t, net, 1, o), await service(t, net, 2, o), await service(t, net, 3, o)];
	dhtHint(a, at(b));
	dhtHint(a, at(c));
	await until("contacts", () => known(a).length === 2);
	net.allowed.delete(2);
	assert.equal(dhtStatus(a).contacts, 2, "nobody has said so yet");
	net.version++;
	assert.deepEqual([dhtStatus(a).contacts, known(a), [...a.verify!.ended]], [1, peers(3), peers(2)]);
	const until24 = now + DHT_VERIFIED_MS;
	assert.deepEqual([dhtVerifyKnown(a, idOf(2).peerId), dhtVerifyKnown(a, idOf(3).peerId)], [undefined, { until: until24, failed: [] }], "for the access (14.4)");
	pass(DHT_VERIFIED_MS - 1);
	assert.equal(dhtStatus(a).verified, 1);
	assert.equal(dhtVerifyKnown(a, idOf(3).peerId)!.until, until24);
	pass(1);
	assert.deepEqual([dhtStatus(a).verified, a.verify!.ended.size], [0, 1], "after a day it is only to be asked again");
	net.until = now + 60_000;
	// a ping under way when the clock jumps is out of date, so it asks until one arrives
	const back = () => (dhtHint(a, at(c)), known(a).length === 1);
	await until("again", back);
	pass(59_999);
	assert.equal(dhtStatus(a).verified, 1);
	pass(1);
	assert.deepEqual([dhtStatus(a).verified, [...a.verify!.ended].sort()], [0, peers(2, 3)]);
	// a deletion (14.4) forgets that it was verified too
	net.until = now + 60_000;
	await until("once more", back);
	assert.equal(dhtVerifyKnown(a, idOf(3).peerId)!.until, net.until, "its token ends first");
	assert.equal(dhtForget(a, idOf(3).peerId), true);
	assert.deepEqual([known(a), a.verify!.peers.size, dhtVerifyKnown(a, idOf(3).peerId)], [[], 0, undefined]);
	assert.equal(dhtForget(a, idOf(3).peerId), false);
});

test("before the time is over a contact is checked again and stays", async (t) => {
	const net = network(1, 2);
	let ms = 0;
	const a = await service(t, net, 1, { clock: () => ms });
	const b = await service(t, net, 2, { server: () => true });
	dhtHint(a, at(b));
	await until("contact", () => known(a).length === 1);
	await sleep(50);
	const count = () => net.calls.filter(([x]) => x === 1).length;
	const before = count();
	ms = DHT_VERIFIED_MS - DHT_RENEW_MS - 1;
	dhtRenew(a);
	assert.equal(count(), before);
	ms++;
	dhtRenew(a);
	assert.equal(count(), before + 1);
	assert.equal(known(a).length, 1);
	await until("verified again", () => [...a.verify!.peers.values()][0]!.at === ms);
	dhtRenew(a);
	assert.equal(count(), before + 1);
});

test("a check that fails waits a minute, unless the other side shows its token", async (t) => {
	const net = network(1);
	let ms = 0;
	const a = await service(t, net, 1, { clock: () => ms });
	const b = await service(t, net, 2);
	const node = dhtNodeAt(a, idOf(2).peerId, LOOP, b.port, 4100);
	assert.equal(await dhtCheck(a, node, { urgent: true }), false);
	assert.equal(net.calls.length, 1);
	net.allowed.add(2);
	assert.equal(await dhtCheck(a, node, { urgent: true }), false, "pauses");
	assert.equal(net.calls.length, 1);
	assert.deepEqual(dhtVerifyKnown(a, node.peerId)?.failed.map((x) => x.port), [b.port], "for the access (14.4)");
	dhtGrant(a, node.peerId, { until: Infinity, holds: () => true });
	await until("asked again at once", () => known(a).length === 1);
	a.verify!.peers.clear();
	net.allowed.delete(2);
	assert.equal(await dhtCheck(a, node, { urgent: true }), false);
	net.allowed.add(2);
	assert.equal(net.calls.length, 2);
	ms = 60_000;
	assert.equal(await dhtCheck(a, node, { urgent: true }), true);
	assert.equal(await dhtCheck(a, { ...node, tcpPort: null }, { urgent: true }), true, "verified is the peer");
	const other = dhtNodeAt(a, idOf(3).peerId, LOOP, 9, null);
	assert.equal(await dhtCheck(a, other, { urgent: true }), false, "without a TCP port there is no check");
});

test("the source of a failed check is forgotten an hour later, the contact is not", async (t) => {
	const net = network(1);
	let ms = 0;
	const a = await service(t, net, 1, { clock: () => ms });
	const b = await service(t, net, 2);
	assert.equal(await dhtCheck(a, dhtNodeAt(a, idOf(2).peerId, LOOP, b.port, 4100), { urgent: true }), false);
	const kept = () => [a.verify!.checks.sources.size, a.verify!.checks.failed.size];
	ms = DHT_CHECK_SOURCE_MS - 1;
	dhtRenew(a);
	assert.deepEqual(kept(), [1, 1], "it still counts");
	ms++;
	dhtRenew(a);
	assert.deepEqual(kept(), [0, 1], "the next pause of the contact doubles (14.3)");
});

// ---- nodes ----

const root = createRoot(seed(77), "classic");
const JOIN = ["node.dht."];
type Obj = { [k: string]: Value };
type Made = { n: RunningNode; port: number; dir: string; bundle: TokenBundle };

/** A free port for UDP and TCP comes from the system: listen on 0, then the DHT takes any port. */
async function node(t: TestContext, own: number, dht: Record<string, unknown> | boolean, o: { prefixes?: string[]; expires?: number; json?: Record<string, unknown> } = {}): Promise<Made> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-dht-verify-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	const bundle = (await issueToken(root, { holder: idOf(own).peerId, rights: ["echo"], prefixes: o.prefixes ?? JOIN, expires: new Date(o.expires ?? Date.now() + 30 * DAY) })) as TokenBundle;
	saveHeld(heldDir(join(dir, "node.json")), bundle);
	const limits = { datalogTimeMs: 1000, dhtRequestsPerIp: 10_000, dialsPerIp: 1000, connectionsPerIp: 1000, handshakeRate: 1000 };
	const json = { v: 1, seed: "node.seed", appKey: "verify", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], announce: [`/ip4/192.0.2.${own}/tcp/4100`], mdns: false, local: false, roots: [rootIdText(root.rootId)], connect: { lookup: false }, limits, dht, ...o.json };
	writeFileSync(join(dir, "node.json"), JSON.stringify(json));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], dialLoopback: true, dhtTest: { tickMs: 50 } });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { n, port: Number(n.addresses[0]!.split(":").pop()), dir, bundle };
}

const contact = (...m: Made[]) => m.map((x) => `/ip4/127.0.0.1/udp/${x.n.dhtPort}`);
const tcp = (m: Made) => ({ addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${m.port}`)] });
const contacts = (m: Made) => nodeDhtStatus(m.n)!.contacts;
const callCode = (p: Promise<unknown>) => p.then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));

test("nodes with a token find each other, one without comes into no table", async (t) => {
	const verify = { mode: "server", verify: true };
	const a = await node(t, 1, verify);
	const b = await node(t, 2, { ...verify, bootstrap: contact(a) });
	const c = await node(t, 3, { ...verify, bootstrap: contact(a) });
	const bad = await node(t, 4, { ...verify, bootstrap: contact(a, b) }, { prefixes: ["other."] });
	await until("the three know each other", () => [a, b, c].every((m) => contacts(m) === 2));
	const open = await node(t, 5, { mode: "server", bootstrap: contact(a, b) }, { prefixes: [] }); // without "verify"
	await until("all but one are published", async () => (await Promise.all([1, 2, 3, 5].map((n) => nodeDhtLookup(c.n, idOf(n).peerId)))).every((r) => r !== null));
	await until("the open one knows the three", () => contacts(open) >= 3);
	await sleep(300);
	assert.deepEqual([a, b, c].map(contacts), [2, 2, 2]);
	assert.deepEqual([nodeDhtStatus(a.n)!.verified, nodeDhtStatus(open.n)!.verified], [2, null]);
	// 4 may know the others, but nobody knows 4: ask the three for whoever is near it
	const net = netKey("verify");
	const spy = await startDht({ identity: idOf(9), kNet: net, ips: ["127.0.0.1"], port: 0, server: () => false, tcpPort: null, scope: "public", perSubnet: 2 });
	t.after(() => closeDht(spy));
	const named = async (m: Made) => {
		const r = (await dhtAsk(spy, { ip: LOOP, port: m.n.dhtPort! }, { kind: "find_node", target: dhtNodeId(net, idOf(4).peerId) })).reply;
		return "contacts" in r ? r.contacts.map((x) => toHex(x.peerId)).sort() : [];
	};
	assert.deepEqual(await Promise.all([a, b, c].map(named)), [peers(2, 3), peers(1, 3), peers(1, 2)]);
	assert.ok(contacts(bad) <= 3);
	assert.notEqual(await nodeDhtLookup(open.n, idOf(2).peerId), null, "it may still ask");
});

test("two that check each other at the same moment do not block each other", async (t) => {
	const [a, b] = [await node(t, 1, { mode: "server", verify: true }), await node(t, 2, { mode: "server", verify: true })];
	const conn = await nodeConnect(a.n, idOf(2).peerId, tcp(b));
	const [back] = await (async () => {
		await until("B has the connection", () => nodeConns(b.n, idOf(1).peerId).length > 0);
		return nodeConns(b.n, idOf(1).peerId);
	})();
	const t0 = Date.now();
	const both = await Promise.all([nodeCall(a.n, idOf(2).peerId, DHT_JOIN), nodeCall(b.n, idOf(1).peerId, DHT_JOIN), nodeCall(a.n, idOf(2).peerId, DHT_JOIN)]);
	assert.deepEqual(both, [null, null, null]);
	assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
	assert.ok(!conn.closed && !back!.closed);
	await until("in both tables", () => contacts(a) === 1 && contacts(b) === 1);
});

test("node.dht.join: only with the right, over a direct connection, and with verify", async (t) => {
	const a = await node(t, 1, { mode: "server", verify: true });
	const b = await node(t, 2, { mode: "server" }); // the token has the right, but "verify" is off
	const c = await node(t, 3, false, { prefixes: ["admin."] });
	await nodeConnect(b.n, idOf(1).peerId, tcp(a));
	await nodeConnect(c.n, idOf(1).peerId, tcp(a));
	await nodeConnect(c.n, idOf(2).peerId, tcp(b));
	assert.equal(await callCode(nodeCall(c.n, idOf(1).peerId, DHT_JOIN)), 403);
	assert.equal(await callCode(nodeCall(c.n, idOf(2).peerId, DHT_JOIN)), 404);
	assert.equal(await callCode(nodeCall(b.n, idOf(1).peerId, DHT_JOIN, [1])), 400);
	assert.equal(await nodeCall(b.n, idOf(1).peerId, DHT_JOIN), null, "calling back finds no method, that changes nothing");
	await until("B is a contact of A", () => contacts(a) === 1);
	assert.equal(contacts(b), 1, "without verify as before");
});

test("over the local transport or a relay there is no address to verify", async () => {
	const conn = (remote: object) => ({ sc: { socket: remote } });
	const m = dhtJoinMethod(createDhtJoin({ run: () => undefined } as unknown as DhtJoinOptions));
	const call = (remote: object) => callCode(Promise.resolve().then(() => m.handler!({ args: [], peer: idOf(1).peerId, conn: conn(remote) } as never, new AbortController().signal)));
	assert.equal(await call({}), 403);
	assert.equal(await call({ remoteAddress: "127.0.0.1", remotePort: 1 }), 503, "the DHT has not started yet");
});

test("a revocation ends it at once, an expired token too", async (t) => {
	const verify = { mode: "server", verify: true };
	const a = await node(t, 1, verify);
	const b = await node(t, 2, { ...verify, bootstrap: contact(a) });
	const soon = Date.now() + 6000;
	const c = await node(t, 3, { ...verify, bootstrap: contact(a, b) }, { expires: soon });
	await until("A knows both", () => contacts(a) === 2);
	const admin = await node(t, 4, false, { prefixes: ["admin."] });
	await nodeConnect(admin.n, idOf(1).peerId, tcp(a));
	const exported = async (n: number) => ((await nodeCall(admin.n, idOf(1).peerId, "admin.privacy.export", [idOf(n).peerId])) as Record<string, Value>)["dht-verify"];
	const [{ until: end, failed }] = (await exported(3)) as [{ until: number; failed: Value }];
	assert.ok(Math.abs(end - soon) <= 1000, "until its token ends");
	assert.deepEqual([failed, await exported(4)], [[], []]);
	const id = (await inspectToken(b.bundle.token, root.rootId)).blocks[0]!.revocationId;
	await nodeCall(admin.n, idOf(1).peerId, "admin.revocations.put", [signRevocation(root, 1, id, 0)]);
	assert.equal(contacts(a), 1, "at once");
	await until("C is over", () => contacts(a) === 0);
	assert.ok(Date.now() >= soon - 1000, "not before its token ends");
	await until("no longer at B either", () => contacts(b) === 1);
	await sleep(300);
	assert.equal(contacts(a), 0, "nobody comes back");
	assert.deepEqual([contacts(b), nodeDhtStatus(c.n)!.verified! <= 2], [1, true], "B was revoked only at A, C may still know the others");
});
