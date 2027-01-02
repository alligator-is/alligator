/** Fast data (SPEC 5.7) over a connection without datagrams. Same tests as go/fast_test.go, as far as they need no QUIC. */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Value } from "./cbor.ts";
import { isAlligatorError } from "./errors.ts";
import { MAX_FAST_METHODS, onFast } from "./fast.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { sendFrame } from "./outbox.ts";
import { closeRpc, createService, hasDatagrams, invoke, MAX_FAST_FRAME, notifyName, openStreamName, serveRpc, streamCancel, streamCloseSend, streamRecv, streamResult, streamSend, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { connectHello } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const client: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fast = { delivery: "fast" };

async function until(what: string, ready: () => boolean): Promise<void> {
	for (const end = Date.now() + 5_000; !ready(); await sleep(1)) assert.ok(Date.now() < end, what);
}

type Probe = { notes: Value[]; sent: boolean; release: () => void };

function methods(p: Probe, hold: Promise<void>): ServiceMethod[] {
	return [
		{
			name: "ticks",
			id: 20,
			kind: KIND.output,
			describe: fast,
			stream: async (_c, _input, output, signal) => {
				for (let i = 0; !signal.aborted; i++) {
					await output(i);
					await sleep(1);
				}
				return null;
			},
		},
		{
			name: "flood",
			id: 21,
			kind: KIND.output,
			describe: fast,
			stream: async (c, _input, output) => {
				for (let i = 1; i <= (c.args[0] as number); i++) await output(i);
				p.sent = true;
				await hold;
				return "end";
			},
		},
		{
			name: "moves",
			id: 22,
			kind: KIND.duplex,
			describe: fast,
			stream: async (_c, input, output) => {
				for await (const v of input) await output(v);
				return "end";
			},
		},
		{ name: "note", id: 23, kind: KIND.notify, describe: fast, handler: (c) => (p.notes.push(c.args[0]!), null) },
		{ name: "sum", id: 24, kind: KIND.input, stream: async () => 0 },
		{
			name: "large",
			id: 25,
			kind: KIND.output,
			describe: fast,
			stream: async (c, _input, output) => {
				try {
					await output("a".repeat(c.args[0] as number));
					return "sent";
				} catch (e) {
					if (isAlligatorError(e, "value")) return "too large";
					throw e;
				}
			},
		},
	];
}

async function connected(t: { after: (f: () => void) => void }): Promise<{ c: RpcConn; s: RpcConn; p: Probe }> {
	const p: Probe = { notes: [], sent: false, release: () => {} };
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
	await invoke(c, METHOD.ping);
	await until("no connection", () => conns.length === 1);
	return { c, s: conns[0]!, p };
}

const number = async (s: Parameters<typeof streamRecv>[0]): Promise<number> => {
	const r = await streamRecv(s, AbortSignal.timeout(5_000));
	assert.ok(!r.done && typeof r.value === "number");
	return r.value;
};

test("fast items come in order, and nobody has datagrams", async (t) => {
	const { c, s } = await connected(t);
	assert.deepEqual([hasDatagrams(c), hasDatagrams(s)], [false, false]);
	const ticks = await openStreamName(c, "ticks");
	let least = 0;
	for (let i = 0; i < 50; i++) {
		const n = await number(ticks);
		assert.ok(n >= least, `${n} after ${least}`);
		least = n + 1;
	}
	streamCancel(ticks);
});

test("the sender does not wait, and the newest item arrives", async (t) => {
	const { c, p } = await connected(t);
	const flood = await openStreamName(c, "flood", [5000]);
	await until("the sender waits", () => p.sent);
	const got: number[] = [];
	while (got.at(-1) !== 5000) got.push(await number(flood));
	assert.ok(got.length <= 200 && got.every((n, i) => i === 0 || n > got[i - 1]!), `${got.length} items`);
	p.release();
	assert.equal(await streamResult(flood), "end");
});

test("the input goes fast once $fast is there", async (t) => {
	const { c, s } = await connected(t);
	assert.ok(!c.peerFast && !s.fastTold);
	const moves = await openStreamName(c, "moves");
	await until("no $fast", () => !!c.peerFast);
	assert.deepEqual([...c.peerFast!], [22, 23]);
	for (let i = 1; i <= 30; i++) {
		await streamSend(moves, i);
		assert.equal(await number(moves), i);
	}
	// without credits it does not wait either; what waits last goes out with the next credit
	for (let i = 100; i < 1100; i++) await streamSend(moves, i);
	for (let n = 0; n !== 1099; ) n = await number(moves);
	streamCloseSend(moves);
	assert.equal(await streamResult(moves), "end");
	await assert.rejects(streamSend(moves, 1), (e) => isAlligatorError(e, "closed"));
});

test("fast NOTIFYs", async (t) => {
	const { c, p } = await connected(t);
	await notifyName(c, "note", [0]);
	await until("no $fast", () => !!c.peerFast?.has(23));
	for (let i = 1; i <= 20; i++) await notifyName(c, "note", [i]);
	await until("a NOTIFY is missing", () => p.notes.length === 21);
	assert.deepEqual(p.notes, Array.from({ length: 21 }, (_, i) => i));
	await assert.rejects(notifyName(c, "note", ["a".repeat(MAX_FAST_FRAME)]), (e) => isAlligatorError(e, "value"));
});

test("a fast item has at most 1024 bytes", async (t) => {
	const { c } = await connected(t);
	// [2, id, text]: 1 + 1 + 1 bytes and 3 in front of the text
	for (const [size, want] of [
		[MAX_FAST_FRAME - 6, "sent"],
		[MAX_FAST_FRAME - 5, "too large"],
	]) assert.equal(await streamResult(await openStreamName(c, "large", [size!])), want);
});

test("a simple call is never fast", () => {
	const handler = () => null;
	assert.throws(() => createService([{ name: "a", id: 8, describe: fast, handler }]), /delivery: kind/);
	assert.throws(() => createService([{ name: "a", id: 8, kind: KIND.notify, describe: { delivery: "slow" }, handler }]), /delivery: value/);
});

test("only the first $fast counts, and strange entries do no harm", async (t) => {
	const c: { peerFast?: Set<number> } = {};
	assert.ok(onFast(c, [5, "x", null, -1, 1.5, 6]));
	assert.ok(!onFast(c, [7]), "no reason to look at the calls");
	assert.deepEqual([...c.peerFast!], [5, 6]);
	const many: { peerFast?: Set<number> } = {};
	onFast(many, Array.from({ length: 5000 }, (_, i) => i));
	assert.equal(many.peerFast!.size, MAX_FAST_METHODS);
	// over a connection, also before anybody has called anything
	const x = await connected(t);
	sendFrame(x.c, { type: "notify", method: METHOD.fast, args: [9] });
	await until("not taken", () => !!x.s.peerFast?.has(9));
});
