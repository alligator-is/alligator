/** Fast streams with `queue` (SPEC 5.7): the newest few items wait instead of one. Same tests as go/fast_queue_test.go. */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { STREAM_WINDOW } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { dropOwn, fastArgs, keepOwn, MAX_FAST_BYTES } from "./fast-queue.ts";
import { MAX_FAST_FRAME, MAX_FAST_METHODS, onFast } from "./fast.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { closeRpc, createService, openStreamName, serveRpc, streamCancel, streamRecv, streamSend, type RpcConn, type ServiceMethod, type Stream } from "./rpc.ts";
import type { CallEntry } from "./rpc-calls.ts";
import { MAX_FAST_QUEUE } from "./schema.ts";
import { connectHello } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const client: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const queued = (queue: Value) => ({ delivery: "fast", queue });
const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

async function until(what: string, ready: () => boolean): Promise<void> {
	for (const end = Date.now() + 5_000; !ready(); await sleep(1)) assert.ok(Date.now() < end, what);
}

/** With as many credits as each of these calls has from a `queue`. */
const haveCredits = (calls: Map<number, CallEntry>, queue: number) => () => [...calls.values()].every((e) => e.st.out >= Math.max(queue, STREAM_WINDOW));

type Probe = { sent: number; got: Value[]; release: () => void };

/** `burst` and `few` send the numbers up to their argument; `take` reads none of its items before the release. */
function methods(p: Probe, hold: Promise<void>): ServiceMethod[] {
	const burst = (name: string, id: number, queue: number): ServiceMethod => ({
		name,
		id,
		kind: KIND.output,
		describe: queued(queue),
		stream: async (c, _input, output, signal) => {
			await until("no credits", haveCredits(c.conn.in, queue)); // the caller says how many may come
			for (let i = 1; i <= (c.args[0] as number); i++) await output(i);
			p.sent++;
			await new Promise((r) => signal.addEventListener("abort", r));
			return null;
		},
	});
	return [
		burst("burst", 30, 32),
		burst("few", 31, 4),
		{
			name: "take",
			id: 32,
			kind: KIND.input,
			describe: queued(32),
			stream: async (_c, input) => {
				await hold;
				for await (const v of input) p.got.push(v);
				return "end";
			},
		},
	];
}

async function connected(t: { after: (f: () => void) => void }): Promise<{ c: RpcConn; p: Probe }> {
	const p: Probe = { sent: 0, got: [], release: () => {} };
	const service = createService(methods(p, new Promise<void>((r) => (p.release = r))));
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, onConn: (x) => void conns.push(x) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	const { port } = node.address() as AddressInfo;
	const c = serveRpc(await connectHello({ host: "127.0.0.1", port }, client, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }), createService([]));
	t.after(() => {
		closeRpc(c);
		for (const x of conns) closeRpc(x);
		node.close();
	});
	return { c, p };
}

async function readUpTo(s: Stream, last: number): Promise<Value[]> {
	const got: Value[] = [];
	while (got.at(-1) !== last) {
		const r = await streamRecv(s, AbortSignal.timeout(5_000));
		assert.ok(!r.done, `ended after ${got}`);
		got.push(r.value);
	}
	return got;
}

test("the newest few items of the output wait", async (t) => {
	const { c, p } = await connected(t);
	for (const [name, queue] of [["burst", 32], ["few", 4]] as const) {
		p.sent = 0;
		const s = await openStreamName(c, name, [100]);
		await until("the sender waits", () => p.sent === 1); // although nobody reads
		// first as many as there were credits
		assert.deepEqual(await readUpTo(s, 100), [...numbers(1, Math.max(queue, STREAM_WINDOW)), ...numbers(101 - queue, 100)], name);
		streamCancel(s);
	}
	assert.ok(c.peerFast && !c.peerFast.has(30), "a queue alone makes no input fast");
	assert.deepEqual([...c.peerQueues!], [[30, 32], [32, 32]]);
});

test("the newest few items of the input wait", async (t) => {
	const { c, p } = await connected(t);
	const s = await openStreamName(c, "take");
	await until("no $fast", () => !!c.peerFast?.has(32));
	await until("no credits", haveCredits(c.out, 32));
	for (let i = 1; i <= 100; i++) await streamSend(s, i);
	p.release();
	await until("the newest is missing", () => p.got.at(-1) === 100);
	assert.deepEqual(p.got, [...numbers(1, 32), ...numbers(69, 100)]);
});

test("queue in a description", () => {
	const stream = () => null;
	const create = (describe: { [key: string]: Value }) => () => createService([{ name: "a", id: 8, kind: KIND.output, describe, stream }]);
	create(queued(1))();
	create(queued(MAX_FAST_QUEUE))();
	for (const n of [0, 257, -1, 1.5, "8", null]) assert.throws(create(queued(n)), /schema queue: range$/, String(n));
	assert.throws(create({ queue: 8 }), /schema queue: delivery$/);
	assert.throws(() => createService([{ name: "a", id: 8, kind: KIND.notify, describe: queued(8), handler: () => null }]), /schema queue: kind$/);
});

test("what $fast says of queues", () => {
	const m = (id: number, kind: number, describe?: { [key: string]: Value }): ServiceMethod => ({ name: `m${id}`, id, kind, ...(describe ? { describe } : {}) });
	const args = fastArgs([m(8, KIND.output, queued(256)), m(9, KIND.duplex, queued(2)), m(10, KIND.output, queued(16)), m(11, KIND.input, queued(1)), m(12, KIND.notify, { delivery: "fast" }), m(13, KIND.duplex)]);
	assert.deepEqual(args, [9, 11, 12, [8, 256], [9, 2]]);
	// what is neither an ID nor a pair is ignored
	const c: { peerFast?: Set<number>; peerQueues?: Map<number, number> } = {};
	onFast(c, [...args, "x", [14, 0], [15, 257], ["a", 8], [16], [17, 8, 8]]);
	assert.deepEqual([[...c.peerFast!], [...c.peerQueues!]], [[9, 11, 12], [[8, 256], [9, 2]]]);
	const many = fastArgs(Array.from({ length: 1000 }, (_, i) => m(i + 8, KIND.duplex, queued(8))));
	assert.equal(many.length, MAX_FAST_METHODS);
	assert.equal(typeof many[999], "number", "the IDs come first");
});

test("ordered in a description", () => {
	const create = (describe: { [key: string]: Value }) => () => createService([{ name: "a", id: 8, kind: KIND.duplex, describe, stream: () => null }]);
	for (const ordered of [true, false]) {
		create({ delivery: "fast", ordered })();
		assert.throws(() => createService([{ name: "a", id: 8, kind: KIND.notify, describe: { delivery: "fast", ordered }, handler: () => null }]), /schema ordered: kind$/);
	}
	assert.throws(create({ delivery: "fast", ordered: 0 }), /schema ordered: value$/);
	assert.throws(create({ ordered: false }), /schema ordered: delivery$/);
});

test("what $fast says of the order", () => {
	const m = (id: number, kind: number, queue: number, ordered: boolean): ServiceMethod => ({ name: `m${id}`, id, kind, describe: { delivery: "fast", queue, ordered } });
	const args = fastArgs([m(8, KIND.output, 1, false), m(9, KIND.duplex, 32, false), m(10, KIND.input, 32, false), m(11, KIND.input, 1, false), m(12, KIND.output, 32, true), m(13, KIND.output, 8, true)]);
	assert.deepEqual(args, [9, 10, 11, [8, 1, false], [9, 32, false], [10, 32], [12, 32]]);
	const c: { peerQueues?: Map<number, number> } = {};
	onFast(c, [...args, [14, 8, true], [15, 8, false, "from a later draft"], [16, 8, "no"], [17, 0, false]]);
	assert.deepEqual([...c.peerQueues!], [[8, 1], [9, 32], [10, 32], [12, 32], [14, 8], [15, 8]]);
});

test("the queues of a connection share their bytes, and the newest item always waits (FQ2)", () => {
	const c: { fastBytes?: number } = {};
	const entry = (): Parameters<typeof keepOwn>[1] => ({ callee: true, method: 8, queue: MAX_FAST_QUEUE });
	const frame = new Uint8Array(MAX_FAST_FRAME);
	const calls = Array.from({ length: 8 }, entry);
	for (let value = 0; value < MAX_FAST_QUEUE; value++) for (const e of calls) keepOwn(c, e, { value, frame });
	for (const e of calls) assert.equal(e.own!.at(-1)!.value, MAX_FAST_QUEUE - 1);
	assert.equal(c.fastBytes, calls.reduce((n, e) => n + e.own!.length * frame.length, 0));
	assert.ok(c.fastBytes! <= MAX_FAST_BYTES);
	const late = entry();
	for (const value of ["old", "new"]) keepOwn(c, late, { value, frame });
	assert.deepEqual(late.own!.map((x) => x.value), ["new"]);
	for (const e of [...calls, late]) dropOwn(c, e);
	assert.equal(c.fastBytes, 0);
});
