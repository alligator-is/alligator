import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Value } from "./cbor.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { HASH_SIZE } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { closeRpc, closeRpcGracefully, CODE, createService, invoke, isCallError, notifyId, notifyName, serveRpc, type RpcConfig, type RpcConn, type Service } from "./rpc.ts";
import { connectHello, recv, send, type AcceptOptions, type SecureConn } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
type T = { after: (f: () => void) => void };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);

/** Collects what the handlers see. */
function probe() {
	const seen: Value[] = [];
	let release!: () => void;
	const released = new Promise<void>((r) => (release = r));
	const ended: Array<"released" | "aborted"> = [];
	return { seen, release, released, ended };
}

function notifyService(p: ReturnType<typeof probe>): Service {
	return createService([
		{ name: "event", id: 30, kind: KIND.notify, handler: (c) => (p.seen.push(c.args[0]!), "is discarded") },
		{ name: "seen", id: 31, handler: (c) => (p.seen.push(c.args[0]!), null) },
		{
			name: "slow",
			id: 32,
			kind: KIND.notify,
			handler: (_c, signal) =>
				new Promise<Value>((resolve) => {
					p.released.then(() => (p.ended.push("released"), resolve(null)));
					signal.addEventListener("abort", () => (p.ended.push("aborted"), resolve(null)));
				}),
		},
		{
			name: "crash",
			id: 33,
			kind: KIND.notify,
			handler: () => {
				throw new Error("x");
			},
		},
	]);
}

async function startNode(t: T, service: Service, rpc: RpcConfig = {}): Promise<number> {
	const conns: RpcConn[] = [];
	const server = serveNode(service, { accept: acceptOpts, rpc, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return (server.address() as AddressInfo).port;
}

async function waitFor(what: string, cond: () => boolean): Promise<void> {
	const end = Date.now() + 30_000;
	while (!cond()) {
		if (Date.now() > end) assert.fail(what);
		await sleep(5);
	}
}

test("NOTIFY: handler runs, no response, CALL to kind 4 → 400", async (t) => {
	const p = probe();
	const service = notifyService(p);
	const port = await startNode(t, service);
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, service);
	t.after(() => closeRpc(c));

	assert.equal(encodeFrames([{ type: "notify", method: 8, args: ["hi"] }]).length, 7);
	await notifyName(c, "event", ["hi"]);
	await waitFor("NOTIFY arrived", () => p.seen.length === 1);
	assert.equal(p.seen[0], "hi");
	await assert.rejects(notifyName(c, "seen", ["x"]), (e) => codeOf(e) === CODE.badRequest);

	await notifyId(c, 33);
	await notifyId(c, 30, ["after"]);
	await waitFor("after crash", () => p.seen.length === 2);

	await assert.rejects(invoke(c, 30, ["x"]), (e) => codeOf(e) === CODE.badRequest);
	await sleep(50);
	assert.equal(p.seen.length, 2);
	assert.equal(c.out.size, 0);

	await notifyId(c, 32);
	await sleep(50);
	closeRpc(c);
	await waitFor("handler aborted", () => p.ended.length === 1);
	assert.deepEqual(p.ended, ["aborted"]);
});

test("graceful close: a queued NOTIFY still goes out (SPEC 6.6)", async (t) => {
	const p = probe();
	const service = notifyService(p);
	const port = await startNode(t, service);
	for (let round = 0; round < 5; round++) {
		const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
		const c = serveRpc(sc, service);
		await notifyName(c, "event", [round]);
		await closeRpcGracefully(c);
		assert.equal(c.closed, true);
		await waitFor(`NOTIFY ${round} arrived`, () => p.seen.length === round + 1);
		assert.equal(p.seen[round], round);
	}
});

test("NOTIFY direct: misaddressed discarded, limit of open calls", async (t) => {
	const p = probe();
	const port = await startNode(t, notifyService(p), { maxInbound: 1 });
	const sc: SecureConn = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: new Uint8Array(HASH_SIZE), tokenRefs: [] });
	t.after(() => sc.socket.destroy());
	const sendFrames = (...frames: Frame[]) => send(sc, encodeFrames(frames));
	const recvOne = async () => {
		const fs = decodeFrames(await recv(sc));
		assert.equal(fs.length, 1);
		return fs[0]!;
	};

	sendFrames({ type: "notify", method: 31, args: ["a"] }, { type: "notify", method: 99, args: [] }, { type: "notify", method: METHOD.manifest, args: [] }, { type: "call", id: 1, method: 31, args: ["b"] });
	assert.deepEqual(await recvOne(), { type: "done", id: 1, result: null });
	await sleep(50);
	assert.deepEqual(p.seen, ["b"]);

	sendFrames({ type: "notify", method: 32, args: [] });
	await sleep(50);
	sendFrames({ type: "notify", method: 30, args: ["too many"] }, { type: "call", id: 3, method: 31, args: ["too many"] });
	assert.deepEqual(await recvOne(), { type: "error", id: 3, code: CODE.tooMany });
	await sleep(50);
	assert.deepEqual(p.seen, ["b"]);
	p.release();
	await waitFor("handler released", () => p.ended.length === 1);
	await sleep(20);
	sendFrames({ type: "notify", method: 30, args: ["free again"] });
	await waitFor("after release", () => p.seen.length === 2);
	assert.equal(p.seen[1], "free again");
});
