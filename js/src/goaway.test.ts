// Clean close with $goaway and ERROR 421 (PLANUNG VM11–VM13, step 4f.1).
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Value } from "./cbor.ts";
import { closeBalancer, createBalancer, balancedCall } from "./distribute.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { HASH_SIZE } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { closeRpc, closeRpcGracefully, CODE, createService, GOAWAY, goawayRpc, invokeName, isCallError, sendGoaway, serveRpc, type RpcConfig, type RpcConn, type Service } from "./rpc.ts";
import { connectHello, recv, send } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const serverId = createIdentity(seed(2), "classic").peerId;
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: serverId };
type T = { after: (f: () => void) => void };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);

async function waitFor(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) assert.fail(what);
		await sleep(5);
	}
}

/** A service that counts its runs; `wait` runs until `release`. */
function counting() {
	const seen: Value[] = [];
	let release!: () => void;
	const released = new Promise<void>((r) => (release = r));
	const service = createService([
		{ name: "seen", id: 31, handler: (c) => (seen.push(c.args[0]!), null) },
		{ name: "wait", id: 32, handler: async () => (await released, "done") },
	]);
	return { seen, release, service };
}

async function startNode(t: T, service: Service, rpc: RpcConfig = {}) {
	const conns: RpcConn[] = [];
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, rpc, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return { port: (server.address() as AddressInfo).port, conns };
}

async function connect(port: number, service: Service, rpc: RpcConfig = {}): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	return serveRpc(sc, service, rpc);
}

test("$goaway: a CALL that arrives after it gets 421 and does not run", async (t) => {
	const k = counting();
	const n = await startNode(t, k.service);
	const sc = await connectHello({ host: "127.0.0.1", port: n.port }, clientCfg, { features: 0n, manifestHash: new Uint8Array(HASH_SIZE), tokenRefs: [] });
	t.after(() => sc.socket.destroy());
	const sendFrames = (...frames: Frame[]) => send(sc, encodeFrames(frames));
	const recvFrames = async () => decodeFrames(await recv(sc));

	sendFrames({ type: "call", id: 1, method: 31, args: ["a"] });
	assert.deepEqual(await recvFrames(), [{ type: "done", id: 1, result: null }]);
	await waitFor("server connection", () => n.conns.length === 1);
	sendGoaway(n.conns[0]!, GOAWAY.end);
	assert.deepEqual(await recvFrames(), [{ type: "notify", method: METHOD.goaway, args: [0] }]);
	// the other side did not see the $goaway yet: its CALL crosses it
	sendFrames({ type: "call", id: 3, method: 31, args: ["b"] });
	assert.deepEqual(await recvFrames(), [{ type: "error", id: 3, code: CODE.goingAway }]);
	await sleep(30);
	assert.deepEqual(k.seen, ["a"]);
});

test("$goaway received: no new own calls, running ones finish, then both close", async (t) => {
	const k = counting();
	const n = await startNode(t, k.service);
	const c = await connect(n.port, k.service);
	t.after(() => closeRpc(c));
	const slow = invokeName(c, "wait");
	await waitFor("server connection", () => n.conns.length === 1);
	await waitFor("call arrived", () => n.conns[0]!.in.size === 1);
	void goawayRpc(n.conns[0]!, GOAWAY.idle);
	await waitFor("$goaway arrived", () => c.goawayRecv === GOAWAY.idle);
	await assert.rejects(invokeName(c, "seen", ["late"]), (e) => codeOf(e) === CODE.goingAway);
	assert.equal(c.closed, false); // the running call keeps it open
	k.release();
	assert.equal(await slow, "done");
	await waitFor("both closed", () => c.closed && n.conns[0]!.closed);
	assert.deepEqual(k.seen, []);
});

test("$goaway: a reason that is no unsigned integer counts as 0", async (t) => {
	const k = counting();
	const n = await startNode(t, k.service);
	for (const [i, reason] of [-1, 1.5, -0, 2 ** 64, "x"].entries()) {
		const sc = await connectHello({ host: "127.0.0.1", port: n.port }, clientCfg, { features: 0n, manifestHash: new Uint8Array(HASH_SIZE), tokenRefs: [] });
		t.after(() => sc.socket.destroy());
		send(sc, encodeFrames([{ type: "notify", method: METHOD.goaway, args: [reason] }]));
		await waitFor(`$goaway ${reason} arrived`, () => n.conns[i]?.goawayRecv !== undefined);
		assert.ok(Object.is(n.conns[i]!.goawayRecv, GOAWAY.end), String(reason));
	}
});

test("$goaway: idle timeout and graceful close tell the other side", async (t) => {
	const k = counting();
	const n = await startNode(t, k.service, { idleTimeoutMs: 150 });
	const c = await connect(n.port, k.service, { idleTimeoutMs: 0 });
	t.after(() => closeRpc(c));
	await invokeName(c, "seen", [1]);
	await waitFor("closed after idle", () => c.closed);
	assert.equal(c.goawayRecv, GOAWAY.idle);

	const d = await connect(n.port, k.service);
	await invokeName(d, "seen", [2]);
	await waitFor("server connection", () => n.conns.length === 2);
	await closeRpcGracefully(d);
	await waitFor("server side closed", () => n.conns[1]!.closed);
	assert.equal(n.conns[1]!.goawayRecv, GOAWAY.end);

	// a call that comes too late did not run: 421, it may go elsewhere (DX18); 502 only without $goaway
	for (const x of [c, d]) await assert.rejects(invokeName(x, "seen", ["late"]), (e) => codeOf(e) === CODE.goingAway);
	const lost = await connect(n.port, k.service);
	closeRpc(lost);
	await assert.rejects(invokeName(lost, "seen", ["late"]), (e) => codeOf(e) === CODE.connectionLost);
	assert.deepEqual(k.seen, [1, 2]);
});

test("$goaway: a peer that ignores it is closed after the quiet time", async (t) => {
	const k = counting();
	const n = await startNode(t, k.service);
	const sc = await connectHello({ host: "127.0.0.1", port: n.port }, clientCfg, { features: 0n, manifestHash: new Uint8Array(HASH_SIZE), tokenRefs: [] });
	t.after(() => sc.socket.destroy());
	send(sc, encodeFrames([{ type: "call", id: 1, method: 31, args: ["a"] }]));
	await recv(sc);
	await waitFor("server connection", () => n.conns.length === 1);
	const t0 = Date.now();
	await goawayRpc(n.conns[0]!, GOAWAY.end, { graceMs: 100 });
	assert.ok(Date.now() - t0 < 2000);
});

test("closeBalancer: waits for a running call, then closes its own connection", async (t) => {
	const k = counting();
	const n = await startNode(t, k.service);
	let own: RpcConn | undefined;
	const b = createBalancer({ providers: [serverId], only: true, watch: false, dial: async () => (own = await connect(n.port, createService([]))) });
	const running = balancedCall(b, "wait", []);
	await waitFor("call arrived", () => n.conns.length === 1 && n.conns[0]!.in.size === 1);
	const closing = closeBalancer(b);
	await sleep(50);
	assert.equal(own!.closed, false);
	k.release();
	assert.equal(await running, "done");
	await closing;
	assert.equal(own!.closed, true);
	assert.equal(n.conns[0]!.goawayRecv, GOAWAY.end);
});
