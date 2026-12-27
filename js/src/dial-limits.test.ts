// Waiting time and limits of the connection manager (step 4f.4, PLANUNG VM8, VM17, VM20, Q9).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAddressRecord } from "./addrrecord.ts";
import type { TokenBundle } from "./authorizer.ts";
import type { PeerState } from "./connmgr.ts";
import { acquireDial, BACKOFF_MAX_MS, backoffDelay, backoffError, createDialLimits, repeatPause, type BackoffError } from "./dial-limits.ts";
import { isAlligatorError } from "./errors.ts";
import { RELAY_REFUSED, relayReason } from "./guests.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { cachedStaticKey, createKeyCache } from "./pq.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { nodeAddRecord, nodeConnect, runNode, type RunningNode, type RunOptions } from "./run.ts";
import { connectHelloOnce } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;
const ma = (s: string) => parseMultiaddr(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function node(t: T, own: number, json: Record<string, unknown> = {}, opts: RunOptions = {}): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-dial-limits-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	const profile = (json.profile as string | undefined) ?? "classic";
	if (profile === "classic") saveHeld(heldDir(join(dir, "node.json")), (await issueToken(root, { holder: peerOf(own), rights: ["echo"], expires: EXP })) as TokenBundle);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: profile === "classic" ? [rootIdText(root.rootId)] : [], limits: { datalogTimeMs: 1000 }, ...json }));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], ...opts });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

/** TCP listener that counts connections; `hold` keeps them open without answering, otherwise closed at once. */
async function listener(t: T, hold = false): Promise<{ addr: Uint8Array; count: () => number }> {
	let count = 0;
	const socks = new Set<Socket>();
	const server = createServer((s) => {
		count++;
		socks.add(s);
		s.on("error", () => {});
		if (!hold) s.destroy();
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const s of socks) s.destroy();
		server.close();
	});
	return { addr: ma(`/ip4/127.0.0.1/tcp/${(server.address() as { port: number }).port}`), count: () => count };
}

const backoffOf = (e: unknown) => (isAlligatorError(e, "backoff") ? (e as BackoffError).retryInMs : -1);

test("waiting times 1, 2, 4 … 300 s with ±20 % (VM8)", () => {
	const mid = Array.from({ length: 12 }, (_, i) => backoffDelay(i + 1, () => 0.5));
	assert.deepEqual(mid, [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300].map((s) => s * 1000));
	for (let n = 1; n <= 12; n++) {
		const base = Math.min(1000 * 2 ** (n - 1), BACKOFF_MAX_MS);
		assert.equal(backoffDelay(n, () => 0), base * 0.8);
		assert.ok(backoffDelay(n, () => 0.999999) <= base * 1.2 && backoffDelay(n, () => 0.999999) > base * 1.19);
	}
});

test("pauses between repetitions after 421: none, then 0.25, 0.5, 1, 2, 2 … s with ±20 % (12.1)", () => {
	assert.deepEqual(Array.from({ length: 8 }, (_, i) => repeatPause(i + 1, () => 0.5)), [0, 250, 500, 1000, 2000, 2000, 2000, 2000]);
	assert.deepEqual([repeatPause(1, () => 0.9), repeatPause(2, () => 0), repeatPause(99, () => 0)], [0, 200, 1600]);
});

test("waive: an attempt needs no place any more, and the queue goes on (4f.9, finding 5)", async () => {
	const d = createDialLimits(1, 10);
	const first = await acquireDial(d);
	const waive = new AbortController();
	const second = acquireDial(d, undefined, waive.signal);
	const third = acquireDial(d);
	waive.abort();
	(await second)(); // it had no place, so nobody gets one
	assert.deepEqual([d.running, d.waiting.length], [1, 1]);
	(await acquireDial(d, undefined, waive.signal))(); // also from the start
	first();
	(await third)();
	assert.deepEqual([d.running, d.waiting.length], [0, 0]);
});

test("the error repeats what a relay said at the last attempt (RF17)", () => {
	const plain = backoffError(1500);
	assert.equal(plain.message, "the last setup failed; next attempt in 2 s");
	assert.equal(relayReason(plain), undefined);
	const told = backoffError(1500, RELAY_REFUSED.absent);
	assert.equal(told.message, "the last setup failed (peer not at the relay); next attempt in 2 s");
	assert.equal(relayReason(told), RELAY_REFUSED.absent);
	assert.ok(isAlligatorError(told, "backoff"));
});

test("backoff without network traffic; doubled; new hints lift it (VM3, VM8)", async (t) => {
	let clock = Date.now();
	const states: PeerState[] = [];
	const a = await node(t, 3, { limits: { datalogTimeMs: 1000, dialsPerIp: 1000 } }, { now: () => clock, random: () => 0.5, onPeer: (_p, s) => states.push(s) });
	const dead = await listener(t);
	const peer = peerOf(9);
	await assert.rejects(nodeConnect(a, peer, { addrs: [dead.addr] }));
	assert.equal(dead.count(), 1);
	assert.deepEqual(states, ["connecting", "backoff"]);
	// within the waiting time: error backoff at once, no attempt
	const e1 = await nodeConnect(a, peer, { addrs: [dead.addr] }).catch((e: unknown) => e);
	assert.equal(backoffOf(e1), 1000);
	assert.equal(dead.count(), 1, "no network traffic");
	// after it: dialed again, the next waiting time twice as long
	for (const [wait, next] of [[1000, 2000], [2000, 4000], [4000, 8000]] as const) {
		clock += wait;
		await assert.rejects(nodeConnect(a, peer, { addrs: [dead.addr] }));
		const e = await nodeConnect(a, peer, { addrs: [dead.addr] }).catch((x: unknown) => x);
		assert.equal(backoffOf(e), next);
	}
	assert.equal(dead.count(), 4);
	// a new address of the application lifts the waiting time
	const other = await listener(t);
	await assert.rejects(nodeConnect(a, peer, { addrs: [dead.addr, other.addr] }));
	assert.equal(other.count(), 1);
	const e2 = await nodeConnect(a, peer, { addrs: [dead.addr, other.addr] }).catch((x: unknown) => x);
	assert.equal(backoffOf(e2), 1000, "back to 1 s");
});

test("a newer record lifts the waiting time (VM8)", async (t) => {
	let clock = Date.now();
	const b = await node(t, 2);
	const a = await node(t, 3, {}, { now: () => clock, random: () => 0.5, dialLoopback: true });
	const dead = await listener(t);
	await assert.rejects(nodeConnect(a, b.peerId, { addrs: [dead.addr] }));
	await assert.rejects(nodeConnect(a, b.peerId), (e) => isAlligatorError(e, "backoff"));
	// B's record with its loopback address arrives (e.g. from another node)
	const at = ma(`/ip4/127.0.0.1/tcp/${b.addresses[0]!.split(":")[1]}`);
	assert.equal(nodeAddRecord(a, createAddressRecord(createIdentity(seed(2), "classic"), [at], 3600, clock)), "ok");
	const c = await nodeConnect(a, b.peerId);
	assert.ok(c.peer);
	clock += 1; // the same record again is no new hint
	assert.notEqual(nodeAddRecord(a, createAddressRecord(createIdentity(seed(2), "classic"), [at], 3600, clock - 1)), "ok");
});

// also with "connect": false: without a search each attempt still takes a place (4f.9)
for (const connect of [true, false]) {
	test(`the ninth concurrent attempt waits (limits.dials 8, VM17), connect ${connect}`, async (t) => {
		const a = await node(t, 3, { connect });
		const hole = await listener(t, true);
		const first = new AbortController();
		const all = Array.from({ length: 9 }, (_, i) => nodeConnect(a, peerOf(40 + i), { addrs: [hole.addr], ...(i === 0 ? { signal: first.signal } : {}) }).catch(() => undefined));
		for (let i = 0; i < 500 && hole.count() < 8; i++) await sleep(10);
		await sleep(200);
		assert.equal(hole.count(), 8, "eight run, the ninth waits");
		first.abort();
		for (let i = 0; i < 500 && hole.count() < 9; i++) await sleep(10);
		assert.equal(hole.count(), 9, "the ninth starts once a place is free");
		await a.close();
		await Promise.all(all);
	});
}

test("the eleventh attempt at the same IP within a minute is skipped (limits.dialsPerIp 10, VM17)", async (t) => {
	let clock = Date.now();
	const a = await node(t, 3, {}, { now: () => clock });
	const dead = await listener(t);
	for (let i = 0; i < 10; i++) await assert.rejects(nodeConnect(a, peerOf(60 + i), { addrs: [dead.addr] }));
	assert.equal(dead.count(), 10);
	await assert.rejects(nodeConnect(a, peerOf(70), { addrs: [dead.addr] }), (e) => isAlligatorError(e, "limit"));
	assert.equal(dead.count(), 10, "skipped without traffic");
	clock += 60_000;
	await assert.rejects(nodeConnect(a, peerOf(71), { addrs: [dead.addr] }));
	assert.equal(dead.count(), 11, "a minute later again");
});

test("own connections count for limits.connections (VM17)", async (t) => {
	const b = await node(t, 2);
	const c = await node(t, 4);
	const a = await node(t, 3, { limits: { datalogTimeMs: 1000, connections: 1 } });
	await nodeConnect(a, b.peerId, { addrs: [ma(`/ip4/127.0.0.1/tcp/${b.addresses[0]!.split(":")[1]}`)] });
	const probe = await listener(t);
	await assert.rejects(nodeConnect(a, c.peerId, { addrs: [probe.addr] }), (e) => isAlligatorError(e, "limit"));
	assert.equal(probe.count(), 0, "not dialed");
});

test("at most 10 fetches of the static key per IP and minute (9.2, Q9)", async (t) => {
	const n = await node(t, 5, { profile: "pq", mode: "open", limits: { datalogTimeMs: 1000, handshakeRate: 1000 } });
	const target = { host: "127.0.0.1", port: Number(n.addresses[0]!.split(":")[1]) };
	const got: boolean[] = [];
	for (let i = 0; i < 11; i++) {
		const keys = createKeyCache();
		const cfg = { profile: "pq" as const, appKey: "test", seed: seed(80 + i), remote: n.peerId, keys };
		await connectHelloOnce(target, cfg, { features: 1n, tokenRefs: [] }, 2000).then(
			() => assert.fail("only a fetch"),
			() => {},
		);
		got.push(cachedStaticKey(keys, n.peerId) !== undefined);
	}
	assert.deepEqual(got, [...Array(10).fill(true), false]);
});
