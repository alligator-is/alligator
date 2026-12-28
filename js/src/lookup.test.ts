import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAddressBook, createAddressRecord, getAddressRecord, parseAddressRecord } from "./addrrecord.ts";
import { toHex } from "./bytes.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { addrScope, createLookup, dialableForeignAddrs, LOOKUP_ASK_MS, LOOKUP_FRESH_MS, lookupAnswer, lookupConnOpened, ownRecord, publishableAddrs, setAnnounce, takeLookupResult } from "./lookup.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { connectAddrs } from "./dial.ts";
import { nodeFromConfig } from "./node.ts";
import { closeRpc, createService, isCallError, lookupPeer, serveRpc, type RpcConfig, type RpcConn } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type Vectors = {
	scopes: Array<[string, string]>;
	own: { seed: string; profile: "classic"; ttl: number; announce: string[]; steps: Array<{ now: number; announce?: string[]; seq: number }>; record: string };
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/lookup.json", import.meta.url), "utf8")) as Vectors;
const seed = (b: number) => new Uint8Array(32).fill(b);

test("vectors: kind of addresses, publishing and dialing (SPEC 2)", () => {
	for (const [t, scope] of v.scopes) {
		const b = parseMultiaddr(t);
		assert.equal(addrScope(b), scope, t);
		assert.equal(publishableAddrs([b]).length, scope === "public" ? 1 : 0, t);
		assert.equal(dialableForeignAddrs([b]).length, ["loopback", "unspecified", "multicast", "local"].includes(scope) ? 0 : 1, t);
	}
});

test("vectors: own record with seq = max(now, last + 1)", () => {
	const o = v.own;
	const l = createLookup(createIdentity(Buffer.from(o.seed, "hex"), o.profile), createAddressBook(), o.announce.map(parseMultiaddr), { ttlS: o.ttl });
	for (const s of o.steps) {
		if (s.announce) setAnnounce(l, s.announce.map(parseMultiaddr));
		ownRecord(l, s.now);
		assert.equal(l.own!.seq, s.seq, `now ${s.now}`);
	}
	assert.equal(toHex(l.own!.rec), o.record);
});

type Node = { id: PeerId; port: number; cfg: RpcConfig; conns: RpcConn[] };

/** Node without access control (everything allowed) with lookup and addresses. */
async function startNode(t: { after: (f: () => void) => void }, s: number, announce: string[]): Promise<Node> {
	const identity = createIdentity(seed(s), "classic");
	const cfg: RpcConfig = { lookup: createLookup(identity, createAddressBook(), announce.map(parseMultiaddr)) };
	const conns: RpcConn[] = [];
	const service = createService([]);
	const srv = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(s) }, failureDelayMs: 0 }, rpc: cfg, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => {
		conns.forEach(closeRpc);
		srv.close();
	});
	return { id: identity.peerId, port: (srv.address() as AddressInfo).port, cfg, conns };
}

async function dial(from: Node | undefined, s: number, to: Node): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port: to.port }, { profile: "classic", appKey: "test", seed: seed(s), remote: to.id }, { features: 0n, manifestHash: createService([]).manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, undefined, from?.cfg ?? {});
	from?.conns.push(c);
	return c;
}

test("$lookup: A finds C via B (one hop), addresses filtered", async (t) => {
	// C publishes 127.0.0.1 (only in the test) and a public address
	const b = await startNode(t, 2, []);
	const c = await startNode(t, 3, ["/ip4/203.0.113.9/tcp/1"]);
	// C connects to B and calls something there (afterwards B may send on this connection,
	// SPEC 4); B does not know C's record yet
	const cb = await dial(c, 3, b);
	assert.equal((await lookupPeer(cb, b.id)).length, 1);
	assert.equal(getAddressRecord(b.cfg.lookup!.book, c.id, Date.now()), undefined);
	// A asks B for C: B fetches C's own record over C's connection
	const a = await dial(undefined, 1, b);
	t.after(() => closeRpc(a));
	const recs = await lookupPeer(a, c.id);
	assert.equal(recs.length, 1);
	const r = parseAddressRecord(recs[0]!);
	assert.deepEqual(r.peerId, c.id);
	assert.deepEqual(r.addrs.map(multiaddrText), ["/ip4/203.0.113.9/tcp/1"]);
	// B has stored it now; A takes it over
	assert.ok(getAddressRecord(b.cfg.lookup!.book, c.id, Date.now()));
	const book = createAddressBook();
	assert.ok(takeLookupResult(book, c.id, recs, Date.now()));
	// records nobody asked for do not get in, however many there are
	const full = createAddressBook(3);
	const invented = Array.from({ length: 5 }, (_, i) => createAddressRecord(createIdentity(seed(100 + i), "classic"), [parseMultiaddr("/ip4/203.0.113.66/tcp/1")], 86_400, Date.now()));
	assert.ok(takeLookupResult(full, c.id, [...invented, recs[0]!, ...invented], Date.now()));
	assert.deepEqual([...full.entries.keys()], [toHex(c.id)]);
	assert.equal(takeLookupResult(full, b.id, invented, Date.now()), undefined);
	// B itself; unknown peer: empty; wrong arguments: 400
	assert.deepEqual(parseAddressRecord((await lookupPeer(a, b.id))[0]!).peerId, b.id);
	assert.deepEqual(await lookupPeer(a, createIdentity(seed(9), "classic").peerId), []);
	await assert.rejects(lookupPeer(a, new Uint8Array(3)), (e) => isCallError(e) && e.callCode === 400);
});

test("$lookup: a connected peer is asked again, so new addresses count at once (CI33)", async (t) => {
	const b = await startNode(t, 2, []);
	const c = await startNode(t, 3, []);
	const cb = await dial(c, 3, b);
	await lookupPeer(cb, b.id);
	const a = await dial(undefined, 1, b);
	t.after(() => closeRpc(a));
	const addrs = async () => parseAddressRecord((await lookupPeer(a, c.id))[0]!).addrs.map(multiaddrText);
	// A asks before C has its reservation at the relay: a record without addresses
	assert.deepEqual(await addrs(), []);
	setAnnounce(c.cfg.lookup!, [parseMultiaddr("/ip4/203.0.113.9/tcp/1")]);
	assert.deepEqual(await addrs(), [], "within a second the stored one");
	await new Promise((r) => setTimeout(r, LOOKUP_FRESH_MS + 50));
	assert.deepEqual(await addrs(), ["/ip4/203.0.113.9/tcp/1"]);
	// C is gone: the stored one
	closeRpc(cb);
	await cb.done;
	await new Promise((r) => setTimeout(r, 50));
	assert.deepEqual(await addrs(), ["/ip4/203.0.113.9/tcp/1"]);
});

test("$lookup: a connected peer that does not answer costs 2 s at most, once a second (CI33)", async () => {
	const c = createIdentity(seed(3), "classic");
	const l = createLookup(createIdentity(seed(2), "classic"), createAddressBook(), []);
	const rec = createAddressRecord(c, [parseMultiaddr("/ip4/203.0.113.9/tcp/1")], 3600, Date.now());
	assert.ok(takeLookupResult(l.book, c.peerId, [rec], Date.now()));
	let asked = 0;
	lookupConnOpened(l, { peer: c.peerId, ask: (_, signal) => (asked++, new Promise((_, no) => signal!.addEventListener("abort", () => no(new Error("late"))))), ready: () => true });
	const alive = setTimeout(() => {}, 10_000);
	const t0 = Date.now();
	assert.deepEqual(await lookupAnswer(l, c.peerId, true), [rec]);
	clearTimeout(alive);
	const ms = Date.now() - t0;
	assert.ok(ms >= LOOKUP_ASK_MS - 50 && ms < LOOKUP_ASK_MS + 1500, `${ms} ms`);
	assert.deepEqual(await lookupAnswer(l, c.peerId, true), [rec]);
	assert.equal(asked, 1);
});

test("$lookup: loopback from foreign records is not dialed", async (t) => {
	const b = await startNode(t, 4, []);
	const c = await startNode(t, 5, []);
	setAnnounce(c.cfg.lookup!, [parseMultiaddr(`/ip4/127.0.0.1/tcp/${c.port}`)]);
	const cb = await dial(c, 5, b);
	await lookupPeer(cb, b.id);
	const a = await dial(undefined, 1, b);
	t.after(() => closeRpc(a));
	const r = parseAddressRecord((await lookupPeer(a, c.id))[0]!);
	assert.equal(dialableForeignAddrs(r.addrs).length, 0);
	// If the test dials the address anyway (only for checking), C is reachable there.
	const sc = await connectAddrs(r.addrs, { profile: "classic", appKey: "test", seed: seed(1), remote: c.id }, { features: 0n, manifestHash: createService([]).manifestHash, tokenRefs: [] });
	sc.socket.destroy();
});

test("$lookup in the node from node.json: own record for everyone, foreign ones only with the right", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-lookup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "06".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", mode: "open", listen: ["/ip4/0.0.0.0/tcp/4100", "/ip4/192.168.1.5/tcp/4100", "/ip4/203.0.113.6/tcp/4100"] }));
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	// without announce: only the public addresses from listen
	assert.deepEqual(n.lookup.announce.map(multiaddrText), ["/ip4/203.0.113.6/tcp/4100"]);
	const conns: RpcConn[] = [];
	const srv = serveNode(createService([]), { accept: { handshake: n.handshake, failureDelayMs: 0 }, rpc: n.rpc, limits: n.limits, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => {
		conns.forEach(closeRpc);
		srv.close();
	});
	const a = await dial(undefined, 1, { id: n.identity.peerId, port: (srv.address() as AddressInfo).port, cfg: {}, conns: [] });
	t.after(() => closeRpc(a));
	assert.equal((await lookupPeer(a, n.identity.peerId)).length, 1);
	await assert.rejects(lookupPeer(a, createIdentity(seed(9), "classic").peerId), (e) => isCallError(e) && e.callCode === 403);
	assert.equal(toHex(n.identity.peerId).length > 0, true);
});
