import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { call } from "./api.ts";
import { EMPTY_MANIFEST_HASH, encodeHello, FEATURE_PROBE } from "./hello.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { compareBytes, createPool, poolAdd, poolClose, poolConns, poolGet, poolPeek, type Pool } from "./pool.ts";
import { closeRpc, createService, remoteManifest, serveRpc, type RpcConn, type Service } from "./rpc.ts";
import { freezingProxy } from "./test-proxy.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A node: service, listener and pool; `who` answers with its name. */
type Node = { name: string; seed: Uint8Array; id: PeerId; port: number; pool: Pool; service: Service; dials: number; slow: number; release: () => void };

async function startNode(t: T, name: string, seedByte: number): Promise<Node> {
	const seed = new Uint8Array(32).fill(seedByte);
	let release!: () => void;
	const released = new Promise<void>((r) => (release = r));
	const service = createService([
		{ name: "who", id: 8, handler: () => name },
		{ name: "slow", id: 9, handler: async () => (node.slow++, await released, "done") },
	]);
	const node = { name, seed, id: createIdentity(seed, "classic").peerId, port: 0, service, dials: 0, slow: 0, release } as Node;
	node.pool = createPool(node.id, async () => {
		throw new Error("dial not set");
	}, { drainGraceMs: 50 });
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed }, failureDelayMs: 0 }, rpc: { pingTimeoutMs: 1000 }, onConn: (c) => poolAdd(node.pool, c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	node.port = (server.address() as AddressInfo).port;
	t.after(() => {
		poolClose(node.pool);
		server.close();
	});
	return node;
}

/** Sets the dial function from `from` to `to`. */
function canDial(from: Node, to: Node): void {
	from.pool.dial = async (peer) => {
		from.dials++;
		const sc = await connectHello({ host: "127.0.0.1", port: to.port }, { profile: "classic", appKey: "test", seed: from.seed, remote: peer }, { features: 0n, manifestHash: from.service.manifestHash, tokenRefs: [] });
		return serveRpc(sc, from.service);
	};
}

async function waitFor(what: string, cond: () => boolean): Promise<void> {
	const end = Date.now() + 30_000;
	while (!cond()) {
		if (Date.now() > end) assert.fail(what);
		await sleep(5);
	}
}

/** a has the smaller peer ID. */
async function twoNodes(t: T): Promise<[Node, Node]> {
	const x = await startNode(t, "x", 1);
	const y = await startNode(t, "y", 2);
	const [a, b] = compareBytes(x.id, y.id) < 0 ? [x, y] : [y, x];
	canDial(a, b);
	canDial(b, a);
	return [a, b];
}

test("simultaneous dialing: both sides keep the same connection (SPEC 5.2)", async (t) => {
	const [a, b] = await twoNodes(t);
	const [ca, cb] = await Promise.all([poolGet(a.pool, b.id), poolGet(b.pool, a.id)]);
	assert.equal(a.dials, 1);
	assert.equal(b.dials, 1);
	// Preferred is the connection that a (smaller peer ID) dialed.
	await waitFor("one connection each", () => poolConns(a.pool, b.id).length === 1 && poolConns(b.pool, a.id).length === 1 && !poolPeek(b.pool, a.id)!.sc.initiator);
	const [keepA] = poolConns(a.pool, b.id);
	const [keepB] = poolConns(b.pool, a.id);
	assert.equal(keepA!.sc.initiator, true, "a dialed");
	assert.equal(keepB!.sc.initiator, false, "b accepted");
	assert.equal(await call(keepA!, "who"), b.name);
	assert.equal(await call(keepB!, "who"), a.name);
	// What poolGet returned at the start is the same one or was drained.
	for (const c of [ca, cb]) assert.ok(c === keepA || c === keepB || c.closed || c.draining);
	assert.equal(await call(await poolGet(a.pool, b.id), "who"), b.name);
	assert.equal(a.dials, 1, "no new dial");
});

test("drain: open call on the old connection runs to completion", async (t) => {
	const [a, b] = await twoNodes(t);
	// b dials first; this connection is not the preferred one (b has the larger ID).
	const old = await poolGet(b.pool, a.id);
	assert.equal(old.sc.initiator, true);
	const pending = call(old, "slow");
	await waitFor("the call at a", () => a.slow === 1);
	// a now dials itself (e.g. because it did not know the old one yet): the preferred
	// connection; the old one is drained.
	const keep = await a.pool.dial(b.id);
	poolAdd(a.pool, keep);
	await waitFor("b sees the new connection", () => poolConns(b.pool, a.id).length === 2);
	await waitFor("old one draining", () => old.draining);
	await sleep(120); // longer than drainGraceMs: still open because a call is still running
	assert.equal(old.closed, false);
	a.release();
	assert.equal(await pending, "done");
	await waitFor("old one closed", () => old.closed);
	assert.equal(keep.closed, false);
	assert.equal(await call(keep, "who"), b.name);
	assert.equal((await poolGet(b.pool, a.id)).sc.initiator, false, "b now uses the one dialed by a");
});

test("concurrent poolGet dial only once; closed connection is replaced", async (t) => {
	const [a, b] = await twoNodes(t);
	const conns = await Promise.all(Array.from({ length: 10 }, () => poolGet(a.pool, b.id)));
	assert.equal(a.dials, 1);
	assert.ok(conns.every((c) => c === conns[0]));
	closeRpc(conns[0]!);
	await waitFor("out of the pool", () => poolConns(a.pool, b.id).length === 0);
	assert.equal(await call(await poolGet(a.pool, b.id), "who"), b.name);
	assert.equal(a.dials, 2);
});

/** A connection from `from` to `to` that nobody has added to a pool yet: a race may still drop it. */
async function rawDial(from: Node, to: Node, features = 0n): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port: to.port }, { profile: "classic", appKey: "test", seed: from.seed, remote: to.id }, { features, manifestHash: from.service.manifestHash, tokenRefs: [] });
	return serveRpc(sc, from.service);
}

test("two dialed at once: the acceptor waits which one the initiator keeps (SPEC 5.2, PLANUNG 4f.8)", async (t) => {
	const [a, b] = await twoNodes(t);
	const first = await rawDial(a, b);
	const second = await rawDial(a, b);
	await sleep(120); // longer than drainGraceMs
	assert.equal(poolConns(b.pool, a.id).length, 0, "neither counts yet");
	// a keeps the older one and closes the other without a word
	poolAdd(a.pool, first);
	closeRpc(second);
	await waitFor("b sees it", () => poolConns(b.pool, a.id).length === 1);
	assert.equal(await call(await poolGet(b.pool, a.id), "who"), a.name, "b may send too, without a call of a");
	assert.equal(poolConns(b.pool, a.id).length, 1);
	assert.ok(!first.draining && !first.closed);
	assert.equal(b.dials, 0);
});

test("a new accepted connection replaces the old one only with its first message (SPEC 5.2)", async (t) => {
	const [a, b] = await twoNodes(t);
	const old = await poolGet(a.pool, b.id);
	await waitFor("b counts it", () => poolPeek(b.pool, a.id) !== undefined);
	const inOld = poolPeek(b.pool, a.id)!;
	const fresh = await rawDial(a, b);
	await sleep(120);
	assert.deepEqual(poolConns(b.pool, a.id), [inOld], "still the old one");
	assert.ok(!old.draining && !old.closed);
	poolAdd(a.pool, fresh);
	await waitFor("the old one is gone", () => old.closed);
	await waitFor("b uses the new one", () => poolPeek(b.pool, a.id) !== inOld && poolConns(b.pool, a.id).length === 1);
	assert.equal(await call(await poolGet(b.pool, a.id), "who"), a.name);
});

test("a replaced connection whose other side is gone: asked once, then closed, although a call still runs (SPEC 5.2, PLANUNG ND1)", async (t) => {
	const [a, b] = await twoNodes(t);
	const proxy = await freezingProxy(t, b.port);
	canDial(a, { ...b, port: proxy.port });
	void call(await poolGet(a.pool, b.id), "slow").catch(() => {});
	await waitFor("the call at b", () => b.slow === 1);
	const inOld = poolPeek(b.pool, a.id)!;
	proxy.freeze();
	const start = Date.now();
	canDial(a, b);
	poolAdd(a.pool, await a.pool.dial(b.id));
	await waitFor("b lets go of it", () => inOld.closed);
	assert.ok(Date.now() - start < 15_000, `${Date.now() - start} ms`);
	assert.equal(poolConns(b.pool, a.id).length, 1);
	assert.equal(await call(poolPeek(b.pool, a.id)!, "who"), a.name);
});

test("a much newer connection replaces the old one, whoever dialed it (SPEC 5.2, PLANUNG 4f.8)", async (t) => {
	const [a, b] = await twoNodes(t);
	a.pool.replaceAfterMs = b.pool.replaceAfterMs = 100;
	const old = await poolGet(a.pool, b.id); // by a, the smaller peer ID: preferred otherwise
	await sleep(200);
	// b dials again, as if the old one were gone at b
	const fresh = await rawDial(b, a);
	poolAdd(b.pool, fresh);
	await waitFor("the old one is gone", () => old.closed);
	await sleep(120);
	assert.ok(!fresh.closed && !fresh.draining);
	assert.equal(poolPeek(b.pool, a.id), fresh);
	assert.equal((await poolGet(a.pool, b.id)).sc.initiator, false, "a uses the one dialed by b");
	assert.equal(await call(await poolGet(a.pool, b.id), "who"), b.name);
});

test("a connection that only asks a question never competes, but closes with the pool (FEATURE_PROBE)", async (t) => {
	const [a, b] = await twoNodes(t);
	const keep = await poolGet(a.pool, b.id);
	const probe = await rawDial(a, b, FEATURE_PROBE);
	t.after(() => closeRpc(probe));
	assert.equal(await call(probe, "who"), b.name);
	await sleep(120);
	assert.equal(poolConns(b.pool, a.id).length, 1);
	assert.ok(!keep.draining && !keep.closed);
	assert.ok(!probe.draining && !probe.closed);
	closeRpc(keep);
	await waitFor("gone", () => poolConns(b.pool, a.id).length === 0);
	assert.equal(poolPeek(b.pool, a.id), undefined, "never preferred");
	poolClose(b.pool);
	await waitFor("the probe closes too", () => probe.closed);
});

test("without offer: HELLO carries the hash of the empty manifest (SPEC 7)", { timeout: 10_000 }, async (t) => {
	const b = await startNode(t, "b", 2);
	let inbound: RpcConn | undefined;
	b.pool = createPool(b.id, async () => assert.fail());
	const server = serveNode(b.service, { accept: { handshake: { profile: "classic", appKey: "test", seed: b.seed }, failureDelayMs: 0 }, onConn: (c) => (inbound = c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => server.close());
	const port = (server.address() as AddressInfo).port;
	const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: new Uint8Array(32).fill(3), remote: b.id }, { features: 0n, tokenRefs: [] });
	const c = serveRpc(sc, undefined);
	t.after(() => closeRpc(c));
	assert.equal(await call(c, "who"), "b"); // lifts the responder's send block (B7)
	await waitFor("accepted", () => inbound !== undefined);
	assert.deepEqual(inbound!.sc.remoteHello!.manifestHash, EMPTY_MANIFEST_HASH);
	// b loads the caller's manifest: empty, and the hash matches.
	assert.deepEqual(await remoteManifest(inbound!), []);
	closeRpc(inbound!);

	assert.throws(() => encodeHello({ features: 0n, manifestHash: new Uint8Array(15), tokenRefs: [] }, false), /manifestHash must have 16 bytes/);
});
