// Liveness in three levels (SPEC 4, PLANUNG LB1–LB6): keepalive, $ping while calls are open,
// maximum duration of handlers and blocked sends (ERROR 504).
import assert from "node:assert/strict";
import { createServer, connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { test } from "node:test";
import { STREAM_WINDOW } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { closeRpc, CODE, createService, invoke, invokeName, isCallError, openStreamName, sentStats, serveRpc, streamRecv, streamResult, type RpcConfig, type RpcConn, type Service } from "./rpc.ts";
import { connectHello, KEEPALIVE_IDLE_MS, type AcceptOptions } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
type T = { after: (f: () => void) => void };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
const fastPing: RpcConfig = { pingAfterMs: 100, pingTimeoutMs: 200 };

/** hang waits for its cancellation; short (timeoutS 1) likewise; flood (timeoutS 1) and pausable send 40 items; slow answers after 600 ms. */
function service(ended: string[]): Service {
	const wait = (_c: unknown, signal: AbortSignal) =>
		new Promise<Value>((resolve) => signal.addEventListener("abort", () => (ended.push("aborted"), resolve(null)), { once: true }));
	const items = async (_c: unknown, _in: AsyncIterable<Value>, out: (v: Value) => Promise<void>) => {
		for (let n = 0; n < 40; n++) await out(n);
		return null;
	};
	return createService([
		{ name: "hang", id: 30, handler: wait },
		{ name: "short", id: 31, handler: wait, describe: { timeoutS: 1 } },
		{ name: "flood", id: 32, kind: KIND.output, stream: items, describe: { timeoutS: 1 } },
		{ name: "pausable", id: 33, kind: KIND.output, stream: items },
		{ name: "slow", id: 34, handler: async () => (await sleep(600), "ok") },
	]);
}

async function startNode(t: T, s: Service, rpc: RpcConfig = {}): Promise<number> {
	const conns: RpcConn[] = [];
	const server = serveNode(s, { accept: acceptOpts, rpc, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return (server.address() as AddressInfo).port;
}

async function dial(t: T, s: Service, port: number, rpc: RpcConfig = {}): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: s.manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, undefined, rpc);
	t.after(() => closeRpc(c));
	return c;
}

/** TCP proxy that can freeze: then it swallows everything in both directions without closing, like a computer that has crashed. */
async function freezingProxy(t: T, to: number): Promise<{ port: number; freeze: () => void }> {
	let frozen = false;
	const sockets: Socket[] = [];
	const server = createServer((a) => {
		const b = netConnect({ host: "127.0.0.1", port: to });
		sockets.push(a, b);
		a.on("data", (d) => frozen || b.write(d));
		b.on("data", (d) => frozen || a.write(d));
		a.on("error", () => {});
		b.on("error", () => {});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const s of sockets) s.destroy();
		server.close();
	});
	return { port: (server.address() as AddressInfo).port, freeze: () => (frozen = true) };
}

async function waitFor(what: string, cond: () => boolean): Promise<void> {
	const end = Date.now() + 30_000;
	while (!cond()) {
		if (Date.now() > end) assert.fail(what);
		await sleep(5);
	}
}

test("$ping answers null; with arguments 400", async (t) => {
	const s = service([]);
	const c = await dial(t, s, await startNode(t, s));
	assert.equal(await invoke(c, METHOD.ping, []), null);
	await assert.rejects(invoke(c, METHOD.ping, [1]), (e) => codeOf(e) === CODE.badRequest);
});

test("lost peer: open calls end with 502 after pingAfter + pingTimeout", async (t) => {
	const s = service([]);
	const proxy = await freezingProxy(t, await startNode(t, s));
	const c = await dial(t, s, proxy.port, fastPing);
	const call = invokeName(c, "hang").then(
		() => undefined,
		(e: unknown) => codeOf(e),
	);
	await sleep(50);
	proxy.freeze();
	const t0 = Date.now();
	assert.equal(await call, CODE.connectionLost);
	assert.equal(c.closed, true);
	assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
});

test("living peer with a quiet call stays connected (ping answered)", async (t) => {
	const s = service([]);
	const c = await dial(t, s, await startNode(t, s), fastPing);
	const before = sentStats(c).messages;
	assert.equal(await invokeName(c, "slow"), "ok");
	assert.equal(c.closed, false);
	assert.ok(sentStats(c).messages >= before + 3, "no ping sent"); // manifest, call, ping
});

test("idle connection sends nothing", async (t) => {
	const s = service([]);
	const c = await dial(t, s, await startNode(t, s), fastPing);
	const before = sentStats(c);
	await sleep(500);
	assert.deepEqual(sentStats(c), before);
	assert.equal(c.closed, false);
});

test("handler too long: ERROR 504, handler cancelled, slot free", async (t) => {
	const ended: string[] = [];
	const s = service(ended);
	const c = await dial(t, s, await startNode(t, s, { handlerTimeoutMs: 200 }));
	const t0 = Date.now();
	await assert.rejects(invokeName(c, "hang"), (e) => codeOf(e) === CODE.timeout);
	assert.ok(Date.now() - t0 < 2000);
	await waitFor("handler cancelled", () => ended.length === 1);
	assert.equal(await invoke(c, METHOD.ping, []), null);
});

test("timeoutS from $describe wins over the default", async (t) => {
	const ended: string[] = [];
	const s = service(ended);
	const c = await dial(t, s, await startNode(t, s, { handlerTimeoutMs: 60_000 }));
	const t0 = Date.now();
	await assert.rejects(invokeName(c, "short"), (e) => codeOf(e) === CODE.timeout);
	const d = Date.now() - t0;
	assert.ok(d >= 900 && d < 3000, `${d} ms`);
	await waitFor("handler cancelled", () => ended.length === 1);
});

test("reader without credits: 504 only with timeoutS, a pause is allowed", async (t) => {
	const s = service([]);
	// short default: it must not end streams (a reader may pause, PLANUNG LB4)
	const c = await dial(t, s, await startNode(t, s, { handlerTimeoutMs: 100 }));

	const p = await openStreamName(c, "pausable");
	await sleep(1500);
	let got = 0;
	while (!(await streamRecv(p)).done) got++;
	assert.equal(got, 40);
	assert.equal(await streamResult(p), null);

	const f = await openStreamName(c, "flood");
	await sleep(1600);
	got = 0;
	let code: number | undefined;
	try {
		while (!(await streamRecv(f)).done) got++;
		await streamResult(f);
	} catch (e) {
		code = codeOf(e);
	}
	assert.equal(code, CODE.timeout);
	assert.ok(got <= STREAM_WINDOW, `${got}`);
});

test("TCP keepalive after 30 s", () => {
	assert.equal(KEEPALIVE_IDLE_MS, 30_000);
});
