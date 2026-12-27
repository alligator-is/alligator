/**
 * An accepted connection counts only from the first valid message of its peer on (SPEC 4, 5.2, PLANUNG HS1),
 * connections that send nothing keep nobody out (HS2), and every failed handshake closes alike (HS3).
 */
import assert from "node:assert/strict";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { test } from "node:test";
import { auditEntries, createAuditLog } from "./audit.ts";
import { createIdentity, type PeerId, type Profile } from "./identity.ts";
import { DEFAULT_LIMITS, createGate, serveNode, type Gate, type Limits } from "./limits.ts";
import { createKeyCache } from "./pq.ts";
import { createPool, poolAdd, poolClose, poolConns, poolPeek, type Pool } from "./pool.ts";
import { sendFrame } from "./outbox.ts";
import { closeRpc, createService, invokeName, serveRpc, type RpcConn } from "./rpc.ts";
import type { HandshakeConfig, NetworkKeys } from "./noise.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }]);
const hello = { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] };

type Node = { id: PeerId; port: number; pool: Pool; gate: Gate; reported: RpcConn[]; rejected: () => string[] };

async function startNode(t: T, profile: Profile, o: { limits?: Partial<Limits>; timeoutMs?: number; failureDelayMs?: number; net?: NetworkKeys } = {}): Promise<Node> {
	const id = createIdentity(seed(1), profile).peerId;
	const pool = createPool(id, () => Promise.reject(new Error("no dialing here")));
	const n: Node = { id, port: 0, pool, gate: createGate({ ...DEFAULT_LIMITS, handshakeRate: 1000, ...o.limits }), reported: [], rejected: () => auditEntries(log).filter((e) => e.kind === "rejected").map((e) => e.detail ?? "") };
	const accept = { handshake: { profile, appKey: "test", seed: seed(1), keys: createKeyCache(), ...(o.net ? { net: o.net } : {}) }, failureDelayMs: o.failureDelayMs ?? 0, timeoutMs: o.timeoutMs ?? 1000 };
	const log = createAuditLog();
	const onConn = (c: RpcConn) => {
		n.reported.push(c);
		poolAdd(pool, c);
	};
	const server = serveNode(service, { accept, gate: n.gate, onConn, rpc: { audit: log } });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	n.port = (server.address() as AddressInfo).port;
	t.after(() => {
		poolClose(pool);
		server.close();
	});
	return n;
}

/** A socket that notes what comes in and when it is closed. */
type Raw = { socket: Socket; got: number; closedAfter?: number };

async function raw(t: T, port: number, bytes?: Uint8Array, localAddress?: string): Promise<Raw> {
	const socket = connect({ host: "127.0.0.1", port, ...(localAddress ? { localAddress } : {}) });
	const r: Raw = { socket, got: 0 };
	t.after(() => void socket.destroy());
	socket.on("error", () => {});
	await new Promise((ok) => socket.once("connect", ok));
	const start = performance.now();
	socket.on("data", (d) => (r.got += d.length));
	socket.on("close", () => (r.closedAfter = performance.now() - start));
	if (bytes) socket.write(bytes);
	return r;
}

const closed = async (r: Raw): Promise<number> => {
	for (let i = 0; r.closedAfter === undefined && i < 1000; i++) await sleep(10);
	return r.closedAfter ?? Number.POSITIVE_INFINITY;
};

/** Message 1 of `cfg` as it goes over the line, written down by somebody without any key. */
async function firstMessage(cfg: HandshakeConfig): Promise<Uint8Array> {
	let done!: (b: Uint8Array) => void;
	const got = new Promise<Uint8Array>((r) => (done = r));
	const server = createServer((s) => {
		let buf = Buffer.alloc(0);
		s.on("error", () => {});
		s.on("data", (d: Buffer) => {
			buf = Buffer.concat([buf, d]);
			if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
				done(new Uint8Array(buf));
				s.destroy();
			}
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	await assert.rejects(connectHello({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }, cfg, hello));
	server.close();
	return got;
}

for (const profile of ["classic", "pq"] as const) {
	test(`${profile}: a message 1 that is sent again counts for nothing (HS1)`, async (t) => {
		const n = await startNode(t, profile, { limits: { perPeer: 1 } });
		const victim = createIdentity(seed(2), profile).peerId;
		const cfg = { profile, appKey: "test", seed: seed(2), remote: n.id, keys: createKeyCache() };
		const dial = async () => {
			const c = serveRpc(await connectHello({ host: "127.0.0.1", port: n.port }, cfg, hello), service);
			t.after(() => closeRpc(c));
			return c;
		};
		// once for real: in pq each side has the key of the other from then on
		const c = await dial();
		assert.equal(await invokeName(c, "echo", [1]), 1);
		assert.equal(n.reported.length, 1);
		closeRpc(c);
		await n.reported[0]!.done;
		const m1 = await firstMessage(cfg);

		const ghosts = await Promise.all([1, 2, 3].map(() => raw(t, n.port, m1)));
		for (let i = 0; ghosts.some((g) => g.got < 50) && i < 50; i++) await sleep(10);
		assert.ok(ghosts.every((g) => g.got > 50 && g.closedAfter === undefined), "it is answered: nobody can tell yet");
		assert.equal(n.gate.handshakes.size, 3, "still running handshakes");
		assert.equal(n.gate.perPeer.size, 0, "no place of the peer is taken");
		assert.deepEqual([n.reported.length, poolConns(n.pool, victim).length, poolPeek(n.pool, victim)], [1, 0, undefined]);
		// the real one comes in, although only one connection per peer is allowed, and it is the one in use
		const real = await dial();
		assert.equal(await invokeName(real, "echo", [2]), 2);
		assert.equal(poolPeek(n.pool, victim), n.reported[1]);
		// after the time for a handshake they are gone
		for (const g of ghosts) assert.ok((await closed(g)) < 2000);
		assert.deepEqual([n.gate.handshakes.size, n.gate.total, n.reported.length], [0, 1, 2]);
		assert.equal(await invokeName(real, "echo", [3]), 3);
	});
}

test("the time for the first message is what is left of the time for the handshake; a wrong one ends it at once (HS1)", async (t) => {
	const n = await startNode(t, "classic", { timeoutMs: 2000 });
	const m1 = await firstMessage({ profile: "classic", appKey: "test", seed: seed(2), remote: n.id });
	const [late, wrong] = [await raw(t, n.port), await raw(t, n.port, m1)];
	for (let i = 0; wrong.got < 50 && i < 100; i++) await sleep(10);
	wrong.socket.write(new Uint8Array(34).fill(0).with(1, 32));
	assert.ok((await closed(wrong)) < 1500);
	await sleep(1300);
	late.socket.write(m1);
	const ms = await closed(late);
	assert.ok(ms > 1800 && ms < 3000, `${ms} ms, not 2 s after the first message`);
	assert.deepEqual([n.gate.total, n.gate.handshakes.size, n.reported.length], [0, 0, 0]);
});

test("between the HELLO and the first message the peer was excluded, or others of it have come (HS1)", async (t) => {
	let out = false;
	const n = await startNode(t, "classic", { limits: { perPeer: 1 }, net: { now: () => ({ active: "test", accept: ["test"] }), excluded: () => out } });
	const dial = async () => {
		const c = serveRpc(await connectHello({ host: "127.0.0.1", port: n.port }, { profile: "classic", appKey: "test", seed: seed(2), remote: n.id }, hello), service);
		t.after(() => closeRpc(c));
		return c;
	};
	const speak = (c: RpcConn) => sendFrame(c, { type: "pad", bytes: new Uint8Array(0) });
	const [one, two] = [await dial(), await dial()];
	assert.equal(await invokeName(one, "echo", [1]), 1);
	speak(two);
	await two.done;
	assert.deepEqual(n.rejected(), ["peer"]);
	assert.equal(await invokeName(one, "echo", [2]), 2);
	closeRpc(one);
	await n.reported[0]!.done;
	const three = await dial();
	out = true;
	speak(three);
	await three.done;
	assert.deepEqual([n.rejected(), n.reported.length, n.gate.total], [["peer"], 1, 0]);
});

test("who dials and has nothing to say yet stays connected (HS1)", async (t) => {
	const n = await startNode(t, "classic", { timeoutMs: 2500 });
	const c = serveRpc(await connectHello({ host: "127.0.0.1", port: n.port }, { profile: "classic", appKey: "test", seed: seed(2), remote: n.id }, hello), service);
	t.after(() => closeRpc(c));
	const busy = serveRpc(await connectHello({ host: "127.0.0.1", port: n.port }, { profile: "classic", appKey: "test", seed: seed(3), remote: n.id }, hello), service);
	t.after(() => closeRpc(busy));
	await sleep(1000);
	assert.deepEqual([c.sentMessages, n.reported.length], [0, 0]);
	assert.equal(await invokeName(busy, "echo", [1]), 1);
	n.reported.length = 0;
	const sent = busy.sentMessages;
	await sleep(1800);
	assert.deepEqual([c.closed, c.sentMessages, n.reported.length], [false, 1, 1]);
	assert.equal(await invokeName(c, "echo", [1]), 1);
	assert.equal(busy.sentMessages, sent, "who has said something sends nothing more");
});

test("connections that send nothing keep nobody out: the oldest handshake makes room (HS2)", async (t) => {
	const n = await startNode(t, "classic", { limits: { handshakes: 8, perIp: 100 }, timeoutMs: 5000 });
	const idle: Raw[] = [];
	for (let i = 0; i < 8; i++) idle.push(await raw(t, n.port));
	await sleep(50);
	assert.equal(n.gate.handshakes.size, 8);
	const cfg = { profile: "classic" as const, appKey: "test", seed: seed(2), remote: n.id };
	const c = serveRpc(await connectHello({ host: "127.0.0.1", port: n.port }, cfg, hello), service);
	t.after(() => closeRpc(c));
	assert.equal(await invokeName(c, "echo", [1]), 1);
	assert.ok((await closed(idle[0]!)) < 1000, "the oldest one went");
	assert.ok(idle.slice(1).every((x) => x.closedAfter === undefined));
	assert.deepEqual([n.gate.handshakes.size, n.gate.total, n.rejected()], [7, 8, ["handshakes"]]);
	// a connection that is there is none of them
	for (let i = 0; i < 20; i++) await raw(t, n.port);
	assert.equal(await invokeName(c, "echo", [2]), 2);
	assert.equal(n.gate.handshakes.size, 8);
});

test("every failed handshake closes after a random time: length 0, garbage, too late (HS3)", async (t) => {
	const n = await startNode(t, "classic", { failureDelayMs: 400, timeoutMs: 300, limits: { perIp: 100 } });
	const garbage = Uint8Array.of(0, 96, ...new Uint8Array(96).fill(7));
	const times = async (bytes?: Uint8Array) => Promise.all((await Promise.all(Array.from({ length: 12 }, () => raw(t, n.port, bytes)))).map(closed));
	const [zero, wrong, late] = await Promise.all([times(Uint8Array.of(0, 0)), times(garbage), times()]);
	for (const [what, ms, from] of [["length 0", zero, 0], ["garbage", wrong, 0], ["nothing", late, 290]] as const) {
		assert.ok(Math.max(...ms) - from > 100, `${what}: ${ms.map(Math.round).join(" ")}`);
		assert.ok(Math.min(...ms) >= from && Math.max(...ms) < from + 1000, `${what}: ${ms.map(Math.round).join(" ")}`);
	}
});

test("what comes after the time for the handshake is not answered any more (HS3)", async (t) => {
	const n = await startNode(t, "classic", { failureDelayMs: 1000, timeoutMs: 100 });
	const m1 = await firstMessage({ profile: "classic", appKey: "test", seed: seed(2), remote: n.id });
	const all = await Promise.all(Array.from({ length: 6 }, () => raw(t, n.port)));
	await sleep(150);
	for (const x of all) if (x.closedAfter === undefined) x.socket.write(m1);
	await Promise.all(all.map(closed));
	assert.deepEqual(all.map((x) => x.got), all.map(() => 0));
});
