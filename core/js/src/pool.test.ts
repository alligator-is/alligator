import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { call } from "./api.ts";
import { EMPTY_MANIFEST_HASH, encodeHello } from "./hello.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { compareBytes, createPool, poolAdd, poolClose, poolConns, poolGet, type Pool } from "./pool.ts";
import { closeRpc, createService, remoteManifest, serveRpc, type RpcConn, type Service } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A node: service, listener and pool; `who` answers with its name. */
type Node = { name: string; seed: Uint8Array; id: PeerId; port: number; pool: Pool; service: Service; dials: number; release: () => void };

async function startNode(t: T, name: string, seedByte: number): Promise<Node> {
	const seed = new Uint8Array(32).fill(seedByte);
	let release!: () => void;
	const released = new Promise<void>((r) => (release = r));
	const service = createService([
		{ name: "who", id: 8, handler: () => name },
		{ name: "slow", id: 9, handler: async () => (await released, "done") },
	]);
	const node = { name, seed, id: createIdentity(seed, "classic").peerId, port: 0, service, dials: 0, release } as Node;
	node.pool = createPool(node.id, async () => {
		throw new Error("dial not set");
	}, { drainGraceMs: 50 });
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed }, failureDelayMs: 0 }, onConn: (c) => poolAdd(node.pool, c) });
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
	const end = Date.now() + 3000;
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
	await waitFor("one connection each", () => poolConns(a.pool, b.id).length === 1 && poolConns(b.pool, a.id).length === 1);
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
	await sleep(20);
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
