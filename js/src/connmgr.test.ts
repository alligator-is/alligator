// Connection manager in the node (step 4f.2, PLANUNG VM1, VM2, VM6b, VM6c, VM21).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as tcpConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { type PeerState, wasLetIn } from "./connmgr.ts";
import { createIdentity, peerIdText, type PeerId } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { relayedConn } from "./pool.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, createService, GOAWAY, goawayRpc, isCallError, type RpcConn } from "./rpc.ts";
import { nodeCall, nodeConnect, nodeConns, nodeDial, runNode, type RunningNode } from "./run.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;

async function token(holder: number, rights: string[]): Promise<TokenBundle> {
	return (await issueToken(root, { holder: peerOf(holder), rights, expires: EXP })) as TokenBundle;
}

async function node(t: T, own: number, json: Record<string, unknown> = {}, rights: string[] = ["echo"], onPeer?: (p: PeerId, s: PeerState) => void): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-connmgr-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	if (rights.length) saveHeld(heldDir(join(dir, "node.json")), await token(own, rights));
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], ...(onPeer ? { onPeer } : {}) });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

const addrOf = (n: RunningNode) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":")[1]}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) assert.fail(what);
		await sleep(10);
	}
}

/** TCP proxy in front of a node that counts the connections (one dial = one connection). */
async function countingProxy(t: T, n: RunningNode): Promise<{ addr: Uint8Array; count: () => number }> {
	let count = 0;
	const port = Number(n.addresses[0]!.split(":")[1]);
	const socks = new Set<Socket>();
	const server = createServer((s) => {
		count++;
		const up = tcpConnect(port, "127.0.0.1");
		socks.add(s).add(up);
		s.pipe(up).pipe(s);
		s.on("error", () => up.destroy());
		up.on("error", () => s.destroy());
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const s of socks) s.destroy();
		server.close();
	});
	const p = (server.address() as { port: number }).port;
	return { addr: parseMultiaddr(`/ip4/127.0.0.1/tcp/${p}`), count: () => count };
}

test("concurrent nodeConnect to the same peer dial once (VM3)", async (t) => {
	const b = await node(t, 2);
	const states: PeerState[] = [];
	const a = await node(t, 3, {}, ["echo"], (_p, s) => states.push(s));
	const proxy = await countingProxy(t, b);
	const cs = await Promise.all(Array.from({ length: 5 }, () => nodeConnect(a, b.peerId, { addrs: [proxy.addr] })));
	assert.ok(cs.every((c) => c === cs[0]), "the same connection");
	assert.equal(proxy.count(), 1, "one dial");
	assert.deepEqual(states, ["connecting", "direct"]);
	// later: the open one, without dialing; nodeCall over it
	assert.equal(await nodeConnect(a, b.peerId), cs[0]);
	assert.equal(await nodeCall(a, b.peerId, "echo", ["hi"]), "hi");
	assert.equal(proxy.count(), 1);
	// no connection and no hint: an error without network traffic
	await assert.rejects(nodeConnect(a, peerOf(9)), /no address/);
});

test("both sides dial each other at the same time and keep the same one (5.2)", async (t) => {
	const a = await node(t, 2);
	const b = await node(t, 3);
	const [ca, cb] = await Promise.all([nodeDial(a, b.peerId, [addrOf(b)]), nodeDial(b, a.peerId, [addrOf(a)])]);
	assert.ok(ca && cb);
	const ends = () => [nodeConns(a, b.peerId), nodeConns(b, a.peerId)] as const;
	await until("the same connection left on both sides", () => ends().every((l) => l.length === 1) && ends()[0][0]!.sc.socket.localPort === ends()[1][0]!.sc.socket.remotePort);
	const [[x], [y]] = ends();
	// it is the one the smaller peer ID dialed (5.2)
	const smaller = Buffer.compare(Buffer.from(a.peerId), Buffer.from(b.peerId)) < 0 ? x! : y!;
	assert.equal(smaller.sc.initiator, true);
	assert.equal(await nodeCall(a, b.peerId, "echo", [1]), 1);
});

/** Relay R, target B with a reservation at R; returns the relay address of B. */
async function relayed(t: T, targets: number[]): Promise<{ r: RunningNode; ts: RunningNode[]; relayAddr: string }> {
	const r = await node(t, 20, { relay: { serve: true } }, []);
	const relayAddr = `/ip4/127.0.0.1/tcp/${r.addresses[0]!.split(":")[1]}/alg-relay/${r.peer}`;
	const ts: RunningNode[] = [];
	for (const s of targets) ts.push(await node(t, s, { relay: { use: [relayAddr] } }, ["node.relay.reserve", "node.relay.accept", "echo"]));
	return { r, ts, relayAddr };
}

async function dialRelayed(a: RunningNode, b: RunningNode, relayAddr: string): Promise<RpcConn> {
	for (let i = 0; ; i++) {
		try {
			return await nodeDial(a, b.peerId, [parseMultiaddr(`${relayAddr}`)]);
		} catch (e) {
			if (i > 100) throw e;
			await sleep(50); // until the reservation holds
		}
	}
}

test("a direct connection wins over one through a relay on both sides (VM6b)", async (t) => {
	const { ts, relayAddr } = await relayed(t, [31]);
	const b = ts[0]!;
	const a = await node(t, 32, {}, ["node.relay.connect", "echo"]);
	const viaRelay = await dialRelayed(a, b, relayAddr);
	assert.ok(relayedConn(viaRelay));
	assert.equal(await nodeCall(a, b.peerId, "echo", ["r"]), "r");
	await until("B sees it over the relay", () => nodeConns(b, a.peerId).some(relayedConn));
	const direct = await nodeDial(a, b.peerId, [addrOf(b)]);
	assert.equal(await nodeConnect(a, b.peerId), direct, "A prefers the direct one");
	await until("the relayed one closes", () => viaRelay.closed);
	assert.equal(viaRelay.goawaySent ?? viaRelay.goawayRecv, 4, "reason 4: direct");
	await until("B keeps only the direct one", () => nodeConns(b, a.peerId).length === 1 && !relayedConn(nodeConns(b, a.peerId)[0]!));
	assert.equal(await nodeCall(a, b.peerId, "echo", ["d"]), "d");
});

test("two dials over the same relay open one connection to it (VM6c)", async (t) => {
	const { r, ts, relayAddr } = await relayed(t, [31, 33]);
	// without hole punching by itself (VM7): the connections stay relayed
	const a = await node(t, 32, { connect: { punch: false } }, ["node.relay.connect", "echo"]);
	const c1 = await dialRelayed(a, ts[0]!, relayAddr);
	const c2 = await dialRelayed(a, ts[1]!, relayAddr);
	assert.equal(await nodeCall(a, ts[0]!.peerId, "echo", [1]), 1);
	assert.equal(await nodeCall(a, ts[1]!.peerId, "echo", [2]), 2);
	assert.equal(nodeConns(r, a.peerId).length, 1, "one connection from A at the relay");
	assert.equal(nodeConns(a, r.peerId).length, 1);
	// the inner ones end: the connection to the relay, opened for them, closes too
	c1.sc.socket.destroy();
	c2.sc.socket.destroy();
	await until("the connection to the relay closes", () => nodeConns(a, r.peerId).length === 0);
});

test("over a relay one place among limits.dials is enough (VM17)", async (t) => {
	const { ts, relayAddr } = await relayed(t, [31]);
	const other = await node(t, 34, { connect: false }, ["node.relay.connect", "echo"]);
	await dialRelayed(other, ts[0]!, relayAddr); // the reservation holds
	const a = await node(t, 32, { connect: false, limits: { datalogTimeMs: 1000, dials: 1 } }, ["node.relay.connect", "echo"]);
	const c = await nodeConnect(a, ts[0]!.peerId, { addrs: [parseMultiaddr(relayAddr)] });
	assert.ok(relayedConn(c), "dialing the relay takes no place of its own");
});

test("an own dial to a relay needs no place once an attempt over the relay waits for it (4f.9, finding 5)", async (t) => {
	const { r, ts, relayAddr } = await relayed(t, [31]);
	const other = await node(t, 34, { connect: false }, ["node.relay.connect", "echo"]);
	await dialRelayed(other, ts[0]!, relayAddr); // the reservation holds
	const a = await node(t, 32, { connect: false, limits: { datalogTimeMs: 1000, dials: 1 } }, ["node.relay.connect", "echo"]);
	// somebody who never answers has the only place; then the way over the relay waits for it, then the dial to the relay
	const silent: Socket[] = [];
	const server = createServer((s) => void silent.push(s.on("error", () => {})));
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	t.after(() => void server.close());
	const first = nodeConnect(a, peerOf(50), { addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${(server.address() as { port: number }).port}`)] });
	first.catch(() => {});
	await until("the place is taken", () => silent.length === 1);
	const over = nodeConnect(a, ts[0]!.peerId, { addrs: [parseMultiaddr(relayAddr)] });
	await sleep(100);
	const own = nodeConnect(a, r.peerId, { addrs: [addrOf(r)] });
	await sleep(100);
	const start = performance.now();
	silent[0]!.destroy();
	assert.ok(relayedConn(await over));
	assert.equal((await own).closed, false);
	assert.ok(performance.now() - start < 10_000, "not only at the deadline of 15 s");
	assert.equal(nodeConns(a, r.peerId).length, 1, "one connection to the relay");
});

test("a dialed connection stays open in closed mode without a further call (VM21)", async (t) => {
	// B holds no tokens: A has nothing to fetch from it
	const b = await node(t, 2, { limits: { datalogTimeMs: 1000, admissionS: 1 } }, []);
	// without NAT help A sends no node.nat.observed of its own; in TS A still polls the
	// revocations at once, so in TS the check holds also without VM21
	const a = await node(t, 3, { nat: false });
	const c = await nodeDial(a, b.peerId, [addrOf(b)]);
	await sleep(2500);
	assert.equal(c.closed, false, "still open after the deadline of 1 s");
	assert.equal(await nodeCall(a, b.peerId, "echo", ["late"]), "late");
});

test("onPeer reports closing and idle after $goaway (VM2)", async (t) => {
	const b = await node(t, 2);
	const states: string[] = [];
	const a = await node(t, 3, {}, ["echo"], (p, s) => states.push(`${peerIdText(p) === b.peer ? "b" : "?"}:${s}`));
	const c = await nodeConnect(a, b.peerId, { addrs: [addrOf(b)] });
	await until("B has it too", () => nodeConns(b, a.peerId).length === 1);
	const bs = nodeConns(b, a.peerId)[0]!;
	const { goawayRpc, GOAWAY } = await import("./rpc.ts");
	await goawayRpc(bs, GOAWAY.idle);
	await until("A closed", () => c.closed);
	await until("idle reported", () => states.at(-1) === "b:idle");
	assert.deepEqual(states, ["b:connecting", "b:direct", "b:closing", "b:idle"]);
});

/** Seed byte 9: says `$goaway` at once on the first `closing` connections; counts them and the calls that ran. */
async function closingNode(t: T, closing: number): Promise<{ addr: Uint8Array; count: () => number; ran: () => number }> {
	let count = 0;
	let ran = 0;
	const service = createService([{ name: "echo", id: 8, handler: (c) => (ran++, c.args[0] ?? null) }]);
	const onConn = (c: RpcConn) => void (++count <= closing && goawayRpc(c, GOAWAY.duplicate));
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(9) }, failureDelayMs: 0 }, rpc: {}, onConn });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	return { addr: parseMultiaddr(`/ip4/127.0.0.1/tcp/${(server.address() as { port: number }).port}`), count: () => count, ran: () => ran };
}

test("nodeCall repeats after 421 until a connection stays (QU4zzj)", async (t) => {
	const b = await closingNode(t, 3);
	const a = await node(t, 1);
	assert.equal(await nodeCall(a, peerOf(9), "echo", ["x"], { addrs: [b.addr] }), "x");
	assert.deepEqual([b.count(), b.ran()], [4, 1], "three connections that close, one that stays");
});

test("nodeCall ends with 421 once the deadline has passed, with pauses in between (QU4zzj)", async (t) => {
	const b = await closingNode(t, Infinity);
	const a = await node(t, 1);
	const t0 = performance.now();
	await assert.rejects(nodeCall(a, peerOf(9), "echo", ["x"], { addrs: [b.addr], timeoutMs: 1500 }), (e) => isCallError(e, 421));
	const ms = performance.now() - t0;
	assert.ok(ms >= 1400 && ms < 5000, `after ${ms} ms`);
	assert.ok(b.count() >= 4 && b.count() <= 6, `${b.count()} connections`);
	assert.equal(b.ran(), 0);
	// the caller gives up earlier
	const c = await node(t, 2);
	const t1 = performance.now();
	await assert.rejects(nodeCall(c, peerOf(9), "echo", ["x"], { addrs: [b.addr], signal: AbortSignal.timeout(500) }), (e) => !isCallError(e, 421));
	assert.ok(performance.now() - t1 < 1400);
});

test("closing connections that still count for connectionsPerPeer do not end the repeating (9.2)", async (t) => {
	const b = await closingNode(t, 3);
	const a = await node(t, 1, { limits: { datalogTimeMs: 1000, connectionsPerPeer: 1 } });
	assert.equal(await nodeCall(a, peerOf(9), "echo", ["x"], { addrs: [b.addr] }), "x");
	assert.equal(b.ran(), 1);
});

/**
 * Seed byte 9: `safe` (idempotent) and `once`; the first `losing` runs of them cut the connection. With
 * "deaf" every connection ends before it answers anything, as for a caller that is not let in; with "wrong"
 * its answer to `$manifest` is wrong, which costs whoever asks the connection.
 */
async function losingNode(t: T, losing: number, how?: "deaf" | "wrong"): Promise<{ addr: Uint8Array; ran: () => number; count: () => number }> {
	let ran = 0;
	let count = 0;
	let last: RpcConn | undefined;
	const handler = (c: { args: Value[] }) => {
		if (++ran <= losing) closeRpc(last!);
		return c.args[0] ?? null;
	};
	const service = createService([
		{ name: "safe", id: 8, describe: { idempotent: true }, handler },
		{ name: "once", id: 9, handler },
	]);
	if (how === "wrong") service.manifestBytes = Uint8Array.of(0x80);
	const onConn = (c: RpcConn) => {
		count++;
		last = c;
		if (how === "deaf") closeRpc(c);
	};
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(9) }, failureDelayMs: 0 }, rpc: {}, onConn });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	return { addr: parseMultiaddr(`/ip4/127.0.0.1/tcp/${(server.address() as { port: number }).port}`), ran: () => ran, count: () => count };
}

test("nodeCall repeats after 502 once, and only an idempotent method (VM16)", async (t) => {
	const b = await losingNode(t, 1);
	const a = await node(t, 1);
	assert.equal(await nodeCall(a, peerOf(9), "safe", ["x"], { addrs: [b.addr] }), "x");
	assert.equal(b.ran(), 2);
	const c = await losingNode(t, 1);
	await assert.rejects(nodeCall(await node(t, 2), peerOf(9), "once", ["x"], { addrs: [c.addr] }), (e) => isCallError(e, 502));
	assert.equal(c.ran(), 1);
});

test("nodeCall ends with 502 when the second connection is lost too, and at once without an answer before (VM16)", async (t) => {
	const b = await losingNode(t, Infinity);
	const a = await node(t, 1);
	await assert.rejects(nodeCall(a, peerOf(9), "safe", ["x"], { addrs: [b.addr] }), (e) => isCallError(e, 502));
	assert.equal(b.ran(), 2);
	// no answer before the loss: the peer never let this side in (8.10)
	const c = await losingNode(t, 0, "deaf");
	await assert.rejects(nodeCall(await node(t, 2), peerOf(9), "safe", ["x"], { addrs: [c.addr] }), (e) => isCallError(e, 502));
	assert.deepEqual([c.count(), c.ran()], [1, 0]);
});

test("a node asks for the manifest of a peer once, not once per connection (VM23)", async (t) => {
	const a = await node(t, 1);
	const call = async (losing: number, how?: "wrong") => {
		const b = await losingNode(t, losing, how);
		assert.equal(await nodeCall(a, peerOf(9), "safe", ["x"], { addrs: [b.addr] }), "x");
		const c = await nodeConnect(a, peerOf(9));
		closeRpc(c);
		await c.done;
		return b.ran();
	};
	assert.equal(await call(0), 1);
	assert.equal(await call(0, "wrong"), 1);
	// the first call of a connection is lost: repeated, though nothing has come over it before (VM16)
	assert.equal(await call(1, "wrong"), 2);
});

test("a lost connection without an answer: whether the peer had let this side in (8.10)", () => {
	for (const [answered, known, openMs, want] of [
		[true, false, 10_000, true],
		[false, false, 100, false],
		[false, false, 90_000, false],
		[false, true, 100, true],
		[false, true, 10_000, false],
		[false, true, 60_000, false],
		[false, true, 90_000, true],
	] as const) assert.equal(wasLetIn(answered, known, openMs), want, `${answered} ${known} ${openMs}`);
});
