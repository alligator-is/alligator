/**
 * How much of a fast stream may be under way (SPEC 5.7): first over a way that is only calculated, in a time of its
 * own, then over TCP. Same tests as go/fast_pace_test.go and rust/src/fast_pace_tests.rs.
 */
import assert from "node:assert/strict";
import { type AddressInfo } from "node:net";
import { test } from "node:test";
import type { Value } from "./cbor.ts";
import { isSlow, mayPace, newPace, paceCredit, pacedOut } from "./fast-pace.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { closeRpc, createService, openStreamName, serveRpc, streamLine, streamPace, streamRecv, streamSend, type RpcConn } from "./rpc.ts";
import { connectHello } from "./transport.ts";

const SIZE = 1000;
const QUEUE = 128;
type Arrival = { at: number; waited: number };

/**
 * An application that offers an item each millisecond, and a way with 20 ms in each direction that takes `rate(ms)`
 * bytes a second. Gives back for each item that arrived when that was and how long it waited on the way, and how
 * often `isSlow` was said.
 */
function run(ms: number, aheadMs: number | undefined, rate: (ms: number) => number): { arrived: Arrival[]; slow: number } {
	const p = aheadMs === undefined ? undefined : newPace(aheadMs);
	const [way, credits, arrived]: [number[], number[], Arrival[]] = [[], [], []];
	let [waiting, out, room, slow] = [0, QUEUE, 0, 0];
	for (let t = 0; t < ms; t++) {
		waiting = Math.min(waiting + 1, QUEUE);
		while (credits.length > 0 && credits[0]! <= t) {
			credits.shift();
			out += 8;
			if (p) paceCredit(p, t, 8);
		}
		while (waiting > 0 && out > 0 && (!p || mayPace(p, t))) {
			waiting--;
			if (p) pacedOut(p, t, SIZE, QUEUE - out, waiting > 0);
			out--;
			way.push(t);
		}
		if (p && isSlow(p, t)) slow++;
		room = way.length === 0 ? 0 : room + rate(t) / 1000;
		while (room >= SIZE && way.length > 0) {
			room -= SIZE;
			arrived.push({ at: t + 20, waited: t - way.shift()! });
			if (arrived.length % 8 === 0) credits.push(t + 40);
		}
	}
	return { arrived, slow };
}

/** The longest wait on the way, and how many bytes a second came through. */
function seen(arrived: Arrival[], from: number, to: number): { waits: number; rate: number } {
	const of = arrived.filter((x) => x.at >= from && x.at < to);
	return { waits: Math.max(0, ...of.map((x) => x.waited)), rate: (of.length * SIZE * 1000) / (to - from) };
}

test("a slow way does not fill up", () => {
	const free = seen(run(5000, undefined, () => 125_000).arrived, 2000, 5000);
	assert.ok(free.waits > 900, `${free.waits} ms without a pace`); // the whole queue is on the way
	const { arrived, slow } = run(5000, 50, () => 125_000);
	const { waits, rate } = seen(arrived, 2000, 5000);
	assert.ok(waits <= 170 && rate > 115_000 && slow > 2000, `${waits} ms, ${rate} bytes/s, slow for ${slow} ms`);
});

test("a free way is not held up", () => {
	const { arrived, slow } = run(3000, 50, () => 10_000_000);
	const { waits, rate } = seen(arrived, 500, 3000);
	assert.ok(waits <= 2 && rate > 990_000 && slow === 0, `${waits} ms, ${rate} bytes/s, slow for ${slow} ms`);
});

test("a way that becomes slower and free again", () => {
	const { arrived } = run(6000, 50, (t) => (t >= 2000 && t < 4000 ? 60_000 : 2_000_000));
	const slowly = seen(arrived, 2800, 4000);
	assert.ok(slowly.waits < 400 && slowly.rate > 50_000, `${slowly.waits} ms, ${slowly.rate} bytes/s`);
	const free = seen(arrived, 4600, 6000);
	assert.ok(free.waits <= 20 && free.rate > 950_000, `${free.waits} ms, ${free.rate} bytes/s`);
});

test("items that were under way before the pace began are not confused with later ones", () => {
	const p = newPace(50);
	for (let i = 0; i < 10; i++) pacedOut(p, 100, SIZE, 5 + i, true); // 5 were under way
	paceCredit(p, 110, 8);
	assert.deepEqual([p.sent.length, p.bytes], [7, 7 * SIZE]);
	paceCredit(p, 130, 8);
	assert.deepEqual([p.sent.length, p.bytes, p.lastTrip], [0, 0, 30]);
});

test("paced items all arrive over TCP, in both directions", async (t) => {
	const hs = (own: number, remote?: number): HandshakeConfig => ({ profile: "classic", appKey: "test", seed: new Uint8Array(32).fill(own), ...(remote === undefined ? {} : { remote: createIdentity(new Uint8Array(32).fill(remote), "classic").peerId }) });
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const describe = { delivery: "fast", queue: 64 };
	const got: Value[] = [];
	const conns = new Set<RpcConn>();
	const svc = createService([
		{ name: "flow", id: 50, kind: KIND.input, describe, stream: async (_c, input) => { for await (const v of input) got.push(v); return null; } },
		{
			name: "film", id: 51, kind: KIND.output, describe,
			stream: async (call, _i, output, signal) => {
				streamPace(call.stream!, 50);
				for (let i = 0; i < 100; i++) {
					await output(i);
					if (i % 10 === 9) await sleep(1);
				}
				return new Promise((r) => signal.addEventListener("abort", () => r(null)));
			},
		},
	]);
	const server = serveNode(svc, { accept: { handshake: hs(2), failureDelayMs: 0 }, onConn: (c) => conns.add(c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const sc = await connectHello({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }, hs(1, 2), { features: 0n, tokenRefs: [] });
	const c = serveRpc(sc, undefined);
	t.after(() => {
		for (const x of [c, ...conns]) closeRpc(x);
		server.close();
	});
	const until = async (what: string, ready: () => boolean) => {
		for (const end = Date.now() + 5000; !ready(); await sleep(1)) assert.ok(Date.now() < end, what);
	};
	const up = await openStreamName(c, "flow");
	streamPace(up, 50);
	await until("no $fast", () => !!c.peerFast);
	for (let i = 0; i < 300; i++) {
		await streamSend(up, i);
		if (i % 10 === 9) await sleep(1);
	}
	await until("not all came", () => got.length === 300);
	assert.deepEqual(got, Array.from({ length: 300 }, (_, i) => i));
	const l = streamLine(up);
	assert.ok(l.waiting === 0 && l.dropped === 0 && l.rate > 0 && l.tripMs >= l.quickestMs && l.quickestMs > 0, JSON.stringify(l));
	const down = await openStreamName(c, "film");
	for (let i = 0; i < 100; i++) assert.deepEqual(await streamRecv(down), { done: false, value: i });
});
