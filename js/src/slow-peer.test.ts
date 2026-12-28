// A peer that does not take what waits for it (SPEC 6.5, PLANUNG IN2–IN5, IN16): the memory it costs has a
// limit, it is closed after a while, and it stops nobody else.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Value } from "./cbor.ts";
import { CODE } from "./callstate.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { createIdentity } from "./identity.ts";
import { DEFAULT_LIMITS, serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import { MAX_WAITING, SEND_HIGH } from "./outbox.ts";
import { bufferedBytes, closeRpc, closeRpcGracefully, createService, invoke, notifyId, openStream, serveRpc, streamRecv, valueSize, type RpcConfig, type RpcConn } from "./rpc.ts";
import { connectHello, recv, send, type SecureConn } from "./transport.ts";
import { createAccess } from "./access.ts";
import { createAuthorizer } from "./authorizer.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const big = new Uint8Array(60_000);
// More than the buffers of the system take on both sides, some 10 MB under Linux: what is beyond waits in the node.
const CALLS = 1000;
const ITEMS = 800;
const until = async (what: string, ok: () => boolean, ms = 8000) => {
	for (const end = Date.now() + ms; !ok(); await sleep(5)) assert.ok(Date.now() < end, what);
};

/** A node, and a peer that speaks frames by hand and reads only what a test reads. */
async function pair(t: T, rpc: RpcConfig = {}) {
	const got = { notes: 0, sent: 0 };
	const service = createService([
		{ name: "big", id: 8, handler: () => big },
		{ name: "echo", id: 9, handler: (c) => c.args[0]! },
		{ name: "note", id: 10, kind: KIND.notify, handler: () => (got.notes++, null) },
		{
			name: "flood",
			id: 11,
			kind: KIND.output,
			stream: async (_c, _in, out) => {
				for (; got.sent < ITEMS; got.sent++) await out(big);
				return null;
			},
		},
	]);
	const conns: RpcConn[] = [];
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, limits: { ...DEFAULT_LIMITS, handshakeRate: 100 }, rpc, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => (conns.forEach(closeRpc), server.close()));
	const dial = async (): Promise<SecureConn> => {
		const sc = await connectHello({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }, { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId }, { features: 0n, tokenRefs: [], manifestHash: service.manifestHash });
		t.after(() => sc.socket.destroy());
		return sc;
	};
	return { service, got, conns, dial };
}
const say = (sc: SecureConn, ...frames: Frame[]) => send(sc, encodeFrames(frames));
/** Many calls with big answers that nobody takes. */
const askMuch = (sc: SecureConn) => {
	for (let i = 0; i < CALLS; i++) say(sc, { type: "call", id: 1 + 2 * i, method: 8, args: [] });
};
/**
 * The items sent, once they and the bytes that wait stay: the buffers of the system still grow for a while,
 * and on a slow computer the node writes for some time before the stream has its turn.
 */
const settled = async (got: { sent: number }, c: RpcConn) => {
	const now = () => `${got.sent} ${c.outbox.waiting}`;
	for (let before = ""; before !== now(); await sleep(300)) before = now();
	return got.sent;
};

test("answers a peer never takes: the node stops reading, then it closes (IN2)", { timeout: 20_000 }, async (t) => {
	const { conns, dial } = await pair(t, { writeTimeoutMs: 1500 });
	const sc = await dial();
	sc.socket.pause();
	for (let i = 0; i < 2000; i++) say(sc, { type: "call", id: 1 + 2 * i, method: 8, args: [] });
	await until("connected", () => conns.length === 1);
	const c = conns[0]!;
	let most = 0;
	await until("closed", () => ((most = Math.max(most, c.outbox.waiting)), c.closed));
	assert.ok(most > MAX_WAITING && most < MAX_WAITING + 65 * 61_000, `waiting: ${most}`);
	assert.deepEqual([c.outbox.frames.length, c.in.size], [0, 0]);
});

test("a peer that gives credits and does not read: the stream waits, then goes on (IN2)", { timeout: 20_000 }, async (t) => {
	const { conns, dial, got } = await pair(t);
	const sc = await dial();
	sc.socket.pause();
	say(sc, { type: "call", id: 1, method: 11, args: [] }, { type: "credit", id: 1, n: 1_000_000 });
	await until("connected", () => conns.length === 1);
	const c = conns[0]!;
	await until("full", () => c.outbox.waiting > SEND_HIGH);
	const stopped = await settled(got, c);
	assert.ok(stopped < ITEMS && c.outbox.waiting > SEND_HIGH, `sent: ${stopped}`);
	assert.ok(c.outbox.waiting <= SEND_HIGH + 61_000, `waiting: ${c.outbox.waiting}`);
	await sleep(100);
	assert.equal(got.sent, stopped);
	// a NOTIFY of the application waits as well, a call does not
	let noted = false;
	const note = notifyId(c, 10).then(() => (noted = true));
	await sleep(50);
	assert.equal(noted, false);
	sc.socket.resume();
	for (let items = 0; items < ITEMS; ) items += (await recv(sc)).length > 50_000 ? 1 : 0;
	await note;
	assert.equal(got.sent, ITEMS);
});

test("graceful close: what waits still arrives, and a peer that does not read holds nobody up (6.6)", { timeout: 20_000 }, async (t) => {
	const { service, got, conns, dial } = await pair(t);
	const c = serveRpc(await dial(), service);
	t.after(() => closeRpc(c));
	const notes = 10;
	for (let i = 0; i < notes; i++) await notifyId(c, 10, [big]);
	await closeRpcGracefully(c);
	await until("all arrived", () => got.notes === notes);
	const slow = await dial();
	slow.socket.pause();
	askMuch(slow);
	await until("waits", () => conns.length === 2 && conns[1]!.outbox.waiting > SEND_HIGH);
	const start = Date.now();
	await closeRpcGracefully(conns[1]!, 300);
	assert.ok(conns[1]!.closed && Date.now() - start < 1000);
	await until("the socket is gone", () => conns[1]!.sc.socket.destroyed);
});

test("two nodes that send each other as much as they may do not stop each other", { timeout: 60_000 }, async (t) => {
	// if they did, both would end after that; a slow computer may be quiet for more than a second
	const { service, conns, dial } = await pair(t, { writeTimeoutMs: 10_000 });
	const c = serveRpc(await dial(), service, { writeTimeoutMs: 10_000 });
	t.after(() => closeRpc(c));
	await invoke(c, 9, [1]);
	const calls = (x: RpcConn) => Array.from({ length: 200 }, () => invoke(x, 9, [big]));
	const all = await Promise.all([...calls(c), ...calls(conns[0]!)]);
	assert.ok(all.every((v) => (v as Uint8Array).length === big.length));
});

test("the budget counts what a value takes in memory, also for waiting calls (IN5)", { timeout: 20_000 }, async (t) => {
	assert.ok(valueSize([new Map(), new Map()]) >= 500, "not two bytes");
	const az = await createAuthorizer({ profile: "classic", node: createIdentity(seed(2), "classic").peerId, roots: [] });
	const access = createAccess(az, { mode: "closed" });
	const { conns, dial } = await pair(t, { access });
	const sc = await dial();
	const maps = (n: number): Value => Array.from({ length: n }, () => new Map());
	// a call waits for the admission; what no longer fits is refused, and the node still reads
	say(sc, { type: "call", id: 1, method: 9, args: [maps(20_000)] });
	say(sc, { type: "call", id: 3, method: 9, args: [maps(20_000)] });
	say(sc, { type: "call", id: 5, method: 9, args: [maps(20_000)] });
	const answers: number[] = [];
	const read = async (n: number) => {
		while (answers.length < n)
			for (const f of decodeFrames(await recv(sc))) if (f.type === "error" || f.type === "done") answers.push(f.id, f.type === "error" ? f.code : 0);
	};
	await read(2);
	const c = conns[0]!;
	assert.deepEqual(answers, [5, CODE.tooMany]);
	assert.ok(bufferedBytes(c) > 7_000_000 && bufferedBytes(c) <= c.maxBuffered);
	// a result kept for a waiting call counts too: that call is refused, its bytes are free again
	say(sc, { type: "done", id: 3, result: maps(20_000) });
	await read(4);
	assert.deepEqual(answers.slice(2), [3, CODE.tooMany]);
	assert.ok(bufferedBytes(c) < 5_000_000);
	say(sc, { type: "call", id: 7, method: METHOD.ping, args: [] });
	await read(6);
	assert.deepEqual(answers.slice(4), [7, 0]);
});

test("who does not read because its budget is full does not count the silence (IN16)", { timeout: 20_000 }, async (t) => {
	const { service, dial } = await pair(t);
	const c = serveRpc(await dial(), service, { maxBufferedBytes: 50_000, pingAfterMs: 200, pingTimeoutMs: 1000 });
	t.after(() => closeRpc(c));
	const s = await openStream(c, 11, KIND.output);
	await until("full", () => c.readWaiter !== undefined);
	await sleep(1500); // longer than both together
	assert.equal(c.closed, false);
	for (let i = 0; i < ITEMS; i++) assert.equal((await streamRecv(s)).done, false);
	assert.equal(c.closed, false);
});

test("a peer that never ends canceled calls takes no slot away (IN17)", { timeout: 20_000 }, async (t) => {
	const { dial, conns } = await pair(t);
	const sc = await dial();
	say(sc, { type: "pad", bytes: new Uint8Array(0) });
	await until("connected", () => conns.length === 1);
	const c = conns[0]!;
	for (let i = 0; i < 64 + 1024; i += 64) {
		const ac = new AbortController();
		const calls = Array.from({ length: 64 }, () => invoke(c, 8, [], ac.signal).catch(() => "canceled"));
		await sleep(1);
		ac.abort();
		assert.deepEqual(new Set(await Promise.all(calls)), new Set(["canceled"]));
	}
	assert.equal(c.out.size, 64 + 1024);
	// now they count again: the next call waits for an answer to one of them
	const waits = invoke(c, 8);
	await sleep(50);
	assert.equal(c.out.size, 64 + 1024);
	say(sc, { type: "error", id: 0, code: 499 });
	await until("the call goes out", () => c.out.get(0)?.st.phase === "open");
	say(sc, { type: "done", id: 0, result: 7 });
	assert.equal(await waits, 7);
});
