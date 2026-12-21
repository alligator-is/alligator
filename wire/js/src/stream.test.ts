import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { STREAM_REFILL, STREAM_WINDOW } from "./callstate.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { HASH_SIZE } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { callError, closeRpc, CODE, createService, invoke, isCallError, openStreamName, serveRpc, streamBuffered, streamCancel, streamCloseSend, streamRecv, streamResult, streamSend, type RpcConn, type Service } from "./rpc.ts";
import { connectHello, recv, send, type AcceptOptions, type SecureConn } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
type T = { after: (f: () => void) => void };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);

/** count (Source), sum (Sink), pipe (Duplex), flood (Source ohne Ende), hold (Sink ohne Lesen), broken. */
function streamService(probe: { flooded: number; floodEnd?: (e: unknown) => void }): Service {
	return createService([
		{
			name: "count",
			id: 20,
			kind: KIND.output,
			stream: async (c, input, output) => {
				const n = c.args[0] as number;
				for (let i = 0; i < n; i++) await output(i);
				return n;
			},
		},
		{
			name: "sum",
			id: 21,
			kind: KIND.input,
			stream: async (_c, input) => {
				let sum = 0;
				for await (const v of input) sum += v as number;
				return sum;
			},
		},
		{
			name: "pipe",
			id: 22,
			kind: KIND.duplex,
			stream: async (_c, input, output) => {
				let n = 0;
				for await (const v of input) {
					await output(v);
					n++;
				}
				return n;
			},
		},
		{
			name: "flood",
			id: 23,
			kind: KIND.output,
			stream: async (_c, input, output) => {
				try {
					for (;;) {
						await output("x");
						probe.flooded++;
					}
				} catch (e) {
					probe.floodEnd?.(e);
					throw e;
				}
			},
		},
		{
			name: "hold",
			id: 24,
			kind: KIND.input,
			stream: (_c, _input, _output, signal) => new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("abgebrochen")))),
		},
		{
			name: "broken",
			id: 25,
			kind: KIND.output,
			stream: async (_c, input, output) => {
				for (let i = 0; i < 3; i++) await output(i);
				throw callError(1001, "kaputt");
			},
		},
	]);
}

async function startNode(t: T, service: Service): Promise<number> {
	const conns: RpcConn[] = [];
	const server = serveNode(service, { accept: acceptOpts, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return (server.address() as AddressInfo).port;
}

async function pair(t: T) {
	const probe: { flooded: number; floodEnd?: (e: unknown) => void } = { flooded: 0 };
	const service = streamService(probe);
	const port = await startNode(t, service);
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, service);
	t.after(() => closeRpc(c));
	return { c, probe };
}

async function waitFor(what: string, cond: () => boolean): Promise<void> {
	const end = Date.now() + 3000;
	while (!cond()) {
		if (Date.now() > end) assert.fail(what);
		await sleep(5);
	}
}

test("Source, Sink und Duplex mit Ergebnis", async (t) => {
	const { c } = await pair(t);
	let s = await openStreamName(c, "count", [10000]);
	for (let i = 0; i < 10000; i++) assert.deepEqual(await streamRecv(s), { done: false, value: i });
	assert.deepEqual(await streamRecv(s), { done: true });
	assert.equal(await streamResult(s), 10000);

	s = await openStreamName(c, "sum");
	for (let i = 1; i <= 10000; i++) await streamSend(s, i);
	streamCloseSend(s);
	await assert.rejects(streamSend(s, 1));
	assert.equal(await streamResult(s), 50005000);

	s = await openStreamName(c, "pipe");
	const writer = (async () => {
		for (let i = 0; i < 1000; i++) await streamSend(s, i);
		streamCloseSend(s);
	})();
	for (let i = 0; i < 1000; i++) assert.deepEqual(await streamRecv(s), { done: false, value: i });
	await writer;
	assert.equal(await streamResult(s), 1000);

	s = await openStreamName(c, "broken");
	for (let i = 0; i < 3; i++) assert.deepEqual(await streamRecv(s), { done: false, value: i });
	await assert.rejects(streamRecv(s), (e) => codeOf(e) === 1001);
	await assert.rejects(streamResult(s), (e) => codeOf(e) === 1001 && isCallError(e) && e.callMessage === "kaputt");
});

test("Gegendruck: ohne Credit wartet der Sender", async (t) => {
	const { c, probe } = await pair(t);
	const floodEnd = new Promise((r) => (probe.floodEnd = r));
	let s = await openStreamName(c, "flood");
	await waitFor("16 Items gesendet", () => probe.flooded === STREAM_WINDOW);
	await sleep(100);
	assert.equal(probe.flooded, STREAM_WINDOW);
	assert.equal(streamBuffered(s), STREAM_WINDOW);
	for (let i = 0; i < 7; i++) await streamRecv(s);
	await sleep(50);
	assert.equal(probe.flooded, STREAM_WINDOW, "CREDIT zu früh");
	await streamRecv(s);
	await waitFor("nach CREDIT 8 weitere Items", () => probe.flooded === STREAM_WINDOW + STREAM_REFILL);
	streamCancel(s);
	await floodEnd;
	await waitFor("ID frei", () => c.out.size === 0);
	await assert.rejects(streamResult(s));

	s = await openStreamName(c, "hold");
	for (let i = 0; i < STREAM_WINDOW; i++) await streamSend(s, "x");
	await assert.rejects(streamSend(s, "x", AbortSignal.timeout(100)));
	await waitFor("ID nach Abbruch frei", () => c.out.size === 0);
	await assert.rejects(invoke(c, 8), (e) => codeOf(e) === CODE.notFound);
});

test("Frames direkt: Credit-Verletzung, CREDIT, ITEM nach DONE, Stillstand", async (t) => {
	const port = await startNode(t, streamService({ flooded: 0 }));
	const sc: SecureConn = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: new Uint8Array(HASH_SIZE), tokenRefs: [] });
	t.after(() => sc.socket.destroy());
	const sendFrames = (...frames: Frame[]) => send(sc, encodeFrames(frames));
	const recvOne = async () => {
		const fs = decodeFrames(await recv(sc));
		assert.equal(fs.length, 1);
		return fs[0]!;
	};

	sendFrames({ type: "call", id: 1, method: 24, args: [] }, ...Array.from({ length: 17 }, (): Frame => ({ type: "item", id: 1, value: "x" })));
	assert.deepEqual(await recvOne(), { type: "error", id: 1, code: CODE.badRequest });

	sendFrames({ type: "call", id: 3, method: 21, args: [] }, ...Array.from({ length: 8 }, (_, i): Frame => ({ type: "item", id: 3, value: i })));
	assert.deepEqual(await recvOne(), { type: "credit", id: 3, n: STREAM_REFILL });
	sendFrames({ type: "done", id: 3 });
	assert.deepEqual(await recvOne(), { type: "done", id: 3, result: 28 });

	sendFrames({ type: "call", id: 5, method: 24, args: [] }, { type: "done", id: 5 }, { type: "item", id: 5, value: "spät" });
	assert.deepEqual(await recvOne(), { type: "error", id: 5, code: CODE.badRequest });

	sendFrames({ type: "call", id: 7, method: 20, args: [20] });
	let got = 0;
	while (got < STREAM_WINDOW) {
		for (const f of decodeFrames(await recv(sc))) {
			assert.equal(f.type, "item");
			got++;
		}
	}
	const more = await Promise.race([recv(sc).then(() => true), sleep(150).then(() => false)]);
	assert.equal(more, false, "ITEM ohne Credit");
});
