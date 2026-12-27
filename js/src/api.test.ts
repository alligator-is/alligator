import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { call, duplex, notify, sink, source } from "./api.ts";
import type { Value } from "./cbor.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { callError, closeRpc, CODE, createService, isCallError, sentStats, serveRpc, type RpcConfig, type RpcConn, type Service } from "./rpc.ts";
import { connectHello, type AcceptOptions } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
type T = { after: (f: () => void) => void };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);

type Probe = { ended: string[]; errors: Array<[string, unknown]>; seen: Value[] };

function apiService(p: Probe): Service {
	return createService([
		{ name: "add", id: 10, handler: (c) => (c.args[0] as number) + (c.args[1] as number) },
		{
			name: "oops",
			id: 11,
			handler: () => {
				throw new Error("internal");
			},
		},
		{
			name: "nope",
			id: 12,
			handler: () => {
				throw callError(1001, "no");
			},
		},
		{ name: "event", id: 13, kind: KIND.notify, handler: (c) => (p.seen.push(c.args[0]!), null) },
		{
			name: "event_fails",
			id: 14,
			kind: KIND.notify,
			handler: () => {
				throw new Error("notify broken");
			},
		},
		{
			name: "count",
			id: 20,
			kind: KIND.output,
			stream: async (c, input, output) => {
				const n = c.args[0] as number;
				try {
					for (let i = 0; i < n; i++) await output(i);
				} catch (e) {
					p.ended.push("count canceled");
					throw e;
				}
				return n;
			},
		},
		{
			name: "sum",
			id: 21,
			kind: KIND.input,
			stream: async (_c, input, output) => {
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
			name: "first",
			id: 23,
			kind: KIND.input,
			stream: async (_c, input, output) => {
				for await (const v of input) return v; // ends with open input (SPEC 6.2)
				return null;
			},
		},
		{
			name: "broken",
			id: 24,
			kind: KIND.output,
			stream: async (_c, input, output) => {
				for (let i = 0; i < 3; i++) await output(i);
				throw callError(1001, "broken");
			},
		},
	]);
}

async function pair(t: T, server: RpcConfig = {}): Promise<{ c: RpcConn; p: Probe }> {
	const p: Probe = { ended: [], errors: [], seen: [] };
	const service = apiService(p);
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: acceptOpts, rpc: { ...server, onHandlerError: (m, e) => p.errors.push([m, e]) }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	const port = (node.address() as AddressInfo).port;
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, service);
	t.after(() => {
		closeRpc(c);
		for (const x of conns) closeRpc(x);
		node.close();
	});
	return { c, p };
}

async function waitFor(what: string, cond: () => boolean): Promise<void> {
	const end = Date.now() + 30_000;
	while (!cond()) {
		if (Date.now() > end) assert.fail(what);
		await sleep(5);
	}
}

async function* numbers(n: number, from = 1): AsyncGenerator<number> {
	for (let i = from; i < from + n; i++) yield i;
}

test("call and notify by name and ID, wrong kind rejected locally", async (t) => {
	const { c, p } = await pair(t);
	assert.equal(await call(c, "add", [1, 2]), 3);
	assert.equal(await call(c, 10, [2, 3]), 5);
	await assert.rejects(call(c, "missing"), (e) => codeOf(e) === CODE.notFound);

	// By name: wrong kind → 400 without sending (manifest is already loaded).
	const before = sentStats(c).messages;
	await assert.rejects(call(c, "count", [1]), (e) => codeOf(e) === CODE.badRequest && /source/.test((e as Error).message));
	await assert.rejects(notify(c, "add", [1]), (e) => codeOf(e) === CODE.badRequest);
	await assert.rejects(sink(c, "count", [], [1]), (e) => codeOf(e) === CODE.badRequest);
	assert.equal(sentStats(c).messages, before);

	await notify(c, "event", ["hi"]);
	await waitFor("NOTIFY arrived", () => p.seen.length === 1);
	assert.equal(p.seen[0], "hi");
});

test("source: items, result, errors, break and cancel", async (t) => {
	const { c, p } = await pair(t);

	const s = source(c, "count", [10000]);
	let i = 0;
	for await (const v of s) assert.equal(v, i++);
	assert.equal(i, 10000);
	assert.equal(await s.result, 10000);
	assert.throws(() => s[Symbol.asyncIterator](), /only be read once/);

	// Error after 3 items: first the items, then the error (SPEC 6.2)
	const b = source(c, "broken");
	const got: Value[] = [];
	await assert.rejects(
		(async () => {
			for await (const v of b) got.push(v);
		})(),
		(e) => codeOf(e) === 1001,
	);
	assert.deepEqual(got, [0, 1, 2]);
	await assert.rejects(b.result, (e) => codeOf(e) === 1001 && (e as { callMessage?: string }).callMessage === "broken");

	// break cancels: ERROR 499, the handler ends, the ID becomes free.
	const x = source(c, "count", [1_000_000]);
	for await (const v of x) if (v === 5) break;
	await waitFor("handler canceled", () => p.ended.length === 1);
	await waitFor("ID free", () => c.out.size === 0);
	await assert.rejects(x.result);

	// Cancel via signal in the middle of reading
	const ac = new AbortController();
	const y = source(c, "count", [1_000_000], { signal: ac.signal });
	await assert.rejects(
		(async () => {
			for await (const v of y) if (v === 100) ac.abort();
		})(),
		{ name: "AbortError" },
	);
	await waitFor("ID free after signal", () => c.out.size === 0);

	// cancel() before the call is even open
	const z = source(c, "count", [1_000_000]);
	z.cancel();
	await assert.rejects(z.result);
	await waitFor("ID free after cancel", () => c.out.size === 0);
	assert.equal(await call(c, "add", [1, 1]), 2, "connection continues");
});

test("sink: array and async iterable, early end, input error", async (t) => {
	const { c } = await pair(t);
	assert.equal(await sink(c, "sum", [], [1, 2, 3]), 6);
	assert.equal(await sink(c, "sum", [], numbers(10000)), 50005000);
	assert.equal(await sink(c, 21, [], []), 0);

	// The callee ends after the first item; sending stops.
	let pulled = 0;
	async function* endless() {
		for (;;) {
			pulled++;
			yield pulled;
		}
	}
	assert.equal(await sink(c, "first", [], endless()), 1);
	assert.ok(pulled < 100, `read too much: ${pulled}`);

	// The input throws: cancel with 499, the error comes through.
	async function* failing() {
		yield 1;
		throw new Error("input broken");
	}
	await assert.rejects(sink(c, "sum", [], failing()), /input broken/);
	await waitFor("ID free", () => c.out.size === 0);
});

test("duplex: send and read concurrently, result", async (t) => {
	const { c } = await pair(t);
	const d = duplex(c, "pipe");
	const writer = (async () => {
		for (let i = 0; i < 1000; i++) await d.send(i);
		await d.close();
	})();
	let i = 0;
	for await (const v of d) assert.equal(v, i++);
	await writer;
	assert.equal(i, 1000);
	assert.equal(await d.result, 1000);

	const e = duplex(c, "pipe");
	await e.send("a");
	const it = e[Symbol.asyncIterator]();
	assert.deepEqual(await it.next(), { done: false, value: "a" });
	e.cancel();
	await assert.rejects(e.result);
	await assert.rejects(e.send("b"));
	await waitFor("ID free", () => c.out.size === 0);
});

test("onHandlerError: reports NOTIFY errors and 500, but not sent errors", async (t) => {
	const { c, p } = await pair(t);
	await assert.rejects(call(c, "oops"), (e) => codeOf(e) === CODE.internal && (e as { callMessage?: string }).callMessage === undefined);
	await assert.rejects(call(c, "nope"), (e) => codeOf(e) === 1001);
	await notify(c, "event_fails");
	await waitFor("hook for NOTIFY", () => p.errors.length === 2);
	assert.deepEqual(
		p.errors.map(([m, e]) => [m, (e as Error).message]),
		[
			["oops", "internal"],
			["event_fails", "notify broken"],
		],
	);
});
