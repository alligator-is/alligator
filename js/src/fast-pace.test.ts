/**
 * How much of a fast stream may be under way (SPEC 5.7): first over a way that is only calculated, in a time of its
 * own, then over TCP. Same tests as go/fast_pace_test.go and rust/src/fast_pace_tests.rs.
 */
import assert from "node:assert/strict";
import { type AddressInfo } from "node:net";
import { test } from "node:test";
import type { Value } from "./cbor.ts";
import { isSlow, mayPace, newPace, onCredit, paceCredit, pacedOut, tellsSlow, underWay, widens } from "./fast-pace.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import type { CallEntry } from "./rpc-calls.ts";
import { closeRpc, createService, openStreamName, serveRpc, streamLine, streamPace, streamRecv, streamSend, type RpcConn } from "./rpc.ts";
import { MAX_FAST_QUEUE } from "./schema.ts";
import { connectHello } from "./transport.ts";

const SIZE = 1000;
const QUEUE = 128;
type Arrival = { at: number; waited: number };

/**
 * An application that offers an item each millisecond, or `pictures` items each 33 ms, and a way with 20 ms in each
 * direction, or `oneWay(ms)`, that takes `rate(ms)` bytes a second. Gives back for each item that arrived when that was and how long it waited
 * on the way, and when `tellsSlow` was said.
 */
function run(ms: number, aheadMs: number | undefined, rate: (ms: number) => number, oneWay: (ms: number) => number = () => 20, queue = QUEUE, pictures = 0): { arrived: Arrival[]; slow: number[] } {
	const p = aheadMs === undefined ? undefined : newPace(aheadMs);
	const [way, credits, arrived, slow]: [number[], number[], Arrival[], number[]] = [[], [], [], []];
	const waiting: number[] = []; // since when
	const window = Math.max(queue, 16);
	let [out, room] = [window, 0];
	for (let t = 0; t < ms; t++) {
		while (credits.length > 0 && credits[0]! <= t) {
			credits.shift();
			out += 8;
			if (p) paceCredit(p, t, 8);
		}
		const offered = pictures === 0 ? 1 : t % 33 === 0 ? pictures : 0;
		for (let i = 0; i <= offered; i++) {
			if (i > 0 && waiting.push(t) > queue) {
				waiting.shift();
				if (p) p.droppedAt = t;
			}
			while (waiting.length > 0 && out > 0 && (!p || mayPace(p, t))) {
				waiting.shift();
				if (p) pacedOut(p, t, SIZE, window - out, waiting.length > 0);
				out--;
				way.push(t);
			}
		}
		if (p && tellsSlow(p, t, t - (waiting[0] ?? t))) slow.push(t);
		room = way.length === 0 ? 0 : room + rate(t) / 1000;
		while (room >= SIZE && way.length > 0) {
			room -= SIZE;
			arrived.push({ at: t + oneWay(t), waited: t - way.shift()! });
			if (arrived.length % 8 === 0) credits.push(t + 2 * oneWay(t));
		}
		if (way.length === 0) room = 0; // what the way could have taken is over
	}
	return { arrived, slow };
}

/** The longest wait on the way, that which four of five do not exceed, and how many bytes a second came through. */
function seen(arrived: Arrival[], from: number, to: number): { waits: number; most: number; rate: number } {
	const of = arrived.filter((x) => x.at >= from && x.at < to);
	const waited = of.map((x) => x.waited).sort((a, b) => a - b);
	return { waits: waited.at(-1) ?? 0, most: waited[Math.floor(waited.length * 0.8)] ?? 0, rate: (of.length * SIZE * 1000) / (to - from) };
}

test("a slow way does not fill up", () => {
	const free = seen(run(5000, undefined, () => 125_000).arrived, 2000, 5000);
	assert.ok(free.waits > 900, `${free.waits} ms without a pace`); // the whole queue is on the way
	const { arrived, slow } = run(5000, 50, () => 125_000);
	const { waits, rate } = seen(arrived, 2000, 5000);
	assert.ok(waits <= 170 && rate > 115_000 && slow.length > 2000, `${waits} ms, ${rate} bytes/s, slow for ${slow.length} ms`);
});

test("a free way is not held up", () => {
	const { arrived, slow } = run(3000, 50, () => 10_000_000);
	const { waits, rate } = seen(arrived, 500, 3000);
	assert.ok(waits <= 2 && rate > 990_000 && slow.length === 0, `${waits} ms, ${rate} bytes/s, slow for ${slow.length} ms`);
});

test("a way that becomes slower and free again", () => {
	const { arrived } = run(9000, 50, (t) => (t >= 2000 && t < 7000 ? 60_000 : 2_000_000));
	const slowly = seen(arrived, 5000, 7000); // until then what was on the way has gone through
	assert.ok(slowly.most < 200 && slowly.waits < 400 && slowly.rate > 58_000, `${slowly.most} ms, at most ${slowly.waits} ms, ${slowly.rate} bytes/s`);
	const free = seen(arrived, 7600, 9000);
	assert.ok(free.waits <= 20 && free.rate > 950_000, `${free.waits} ms, ${free.rate} bytes/s`);
});

// From one network to another: the CREDITs take longer, but nothing waits on the way.
test("a way that becomes longer", () => {
	const { arrived, slow } = run(10_000, 50, () => 10_000_000, (t) => (t < 3000 ? 20 : 60));
	const { waits, rate } = seen(arrived, 5000, 10_000);
	const late = slow.filter((t) => t >= 5000).length;
	assert.ok(waits <= 2 && rate > 990_000 && late === 0, `${waits} ms, ${rate} bytes/s, slow for ${late} ms`);
});

// Over WLAN hardly a trip is as short as the quickest. The CREDITs are late then, but nothing waits here.
test("a free way whose trip varies is not slow", () => {
	for (const [aheadMs, by, queue, pictures] of [[20, 20, QUEUE, 0], [50, 30, QUEUE, 0], [20, 20, 1, 1], [50, 30, 1, 1]] as const) {
		const { slow } = run(10_000, aheadMs, () => 10_000_000, (t) => 20 + ((t * 7) % by), queue, pictures);
		const late = slow.filter((t) => t >= 1000).length;
		assert.equal(late, 0, `${aheadMs} ms ahead, up to ${by} ms longer, queue ${queue}: slow for ${late} ms`);
	}
});

// What is known about the way without anything on it counts only for a time; it has to be looked at again.
// With a short queue the oldest is dropped before it gets old here.
test("a slow way is said with a short queue, too", () => {
	for (const queue of [1, 4]) {
		for (const part of [0.3, 0.9]) {
			const { slow } = run(10_000, 50, (t) => (t < 3000 ? 10_000_000 : (part * SIZE * 3 * 1000) / 33), () => 20, queue, 3);
			const before = slow.filter((t) => t < 3000).length, then = slow.filter((t) => t >= 5000).length;
			assert.ok(before === 0 && then > 4000, `queue ${queue}, ${part} of what is sent: slow for ${before} ms, then for ${then} ms`);
		}
	}
});

test("a way that stays slow does not fill up later", () => {
	const { arrived, slow } = run(60_000, 50, (t) => (t < 2000 ? 2_000_000 : 40_000));
	const { most, rate } = seen(arrived, 40_000, 60_000);
	const said = slow.filter((t) => t >= 40_000).length;
	assert.ok(most <= 300 && rate > 38_000 && said > 19_000, `${most} ms, ${rate} bytes/s, slow for ${said} ms`);
});

// The longer the way, the later the sender learns what it did. It must not send too much, then nothing, and again.
test("a way that is far and slow does not run dry", () => {
	for (const [aheadMs, oneWay, slowly] of [
		[50, 50, 125_000],
		[50, 100, 60_000],
		[50, 100, 250_000],
		[20, 100, 125_000],
		[20, 100, 250_000],
	] as const) {
		const { arrived } = run(20_000, aheadMs, (t) => (t < 3000 ? 5 * slowly : slowly), () => oneWay);
		const { most, rate } = seen(arrived, 8000, 20_000);
		assert.ok(rate > 0.97 * slowly && most <= 135, `${aheadMs} ms ahead, ${oneWay} ms, ${slowly} bytes/s: ${rate} bytes/s, ${most} ms`);
	}
});

// Two things at once: the way is slow, and then it becomes longer, too. The sender has to tell one from the other.
test("a way that becomes slower and then longer", () => {
	for (const [queue, aheadMs, before, slowly, least] of [
		[128, 60, 30, 60_000, 58_000],
		[128, 60, 60, 60_000, 58_000],
		[128, 20, 60, 125_000, 121_000],
		[24, 50, 60, 60_000, 58_000],
		[24, 60, 30, 125_000, 121_000],
		[16, 50, 30, 60_000, 58_000],
	] as const) {
		const { arrived } = run(40_000, aheadMs, (t) => (t < 3000 ? 5 * slowly : slowly), (t) => (t < 8000 ? before : 2 * before), queue);
		const { most, rate } = seen(arrived, 28_000, 40_000);
		assert.ok(rate > least && most <= 200, `queue ${queue}, ${aheadMs} ms ahead, ${before} ms, ${slowly} bytes/s: ${rate} bytes/s, ${most} ms`);
	}
});

// To see how long the way is now, the sender lets less out for a moment. Pictures must not stand still because of that.
test("pictures keep coming while the sender looks", () => {
	for (const rate of [500_000, 1_250_000]) {
		const { arrived, slow } = run(10_000, 50, () => rate, (t) => (t < 3000 ? 20 : 60), QUEUE, 10);
		const at = arrived.map((x) => x.at).filter((t) => t >= 3200);
		const pause = Math.max(...at.slice(1).map((t, i) => t - at[i]!));
		const late = slow.filter((t) => t >= 8500).length;
		assert.ok(pause < 120 && late === 0, `${rate} bytes/s: nothing for ${pause} ms, slow for ${late} ms`);
	}
});

// Where 8 items take long, holding back for a look costs a pause. So nothing is held back at first: `slow` is said all the time.
test("the sender waits with a look that would cost a pause", () => {
	const { slow } = run(9000, 50, (t) => (t < 2000 ? 2_000_000 : 37_500));
	const [first, then] = [slow.filter((t) => t >= 3000 && t < 6000).length, slow.filter((t) => t >= 6000).length];
	assert.ok(first > 2900 && then < 2000, `slow for ${first} ms, then for ${then} ms`);
});

// If hardly anything is under way by itself for a moment, the look costs nothing.
test("the sender sees a longer way without holding back", () => {
	const { slow } = run(12_000, 50, () => 500_000, (t) => (t < 3000 ? 60 : 120), QUEUE, 3);
	const [first, late] = [slow.filter((t) => t >= 3500 && t < 4500).length, slow.filter((t) => t >= 6000).length];
	assert.ok(first === 1000 && late === 0, `slow for ${first} ms, later for ${late} ms`);
});

test("an application that stops is not told for ever that the way is slow", () => {
	const p = newPace(50);
	for (let i = 0; i < 24; i++) pacedOut(p, 0, SIZE, i, true);
	paceCredit(p, 40, 8);
	paceCredit(p, 200, 8);
	paceCredit(p, 360, 8);
	assert.deepEqual([isSlow(p, 361), isSlow(p, 859), isSlow(p, 860)], [true, true, false]);
	assert.deepEqual([0, 24, 25].map((waits) => tellsSlow(p, 361, waits)), [false, false, true]); // half of 50 ms
	p.holds = true; // now the sender itself lets less out, to see how long the way is
	assert.ok(!tellsSlow(p, 361, 1000));
	p.holds = false;
	for (let i = 0; i < 8; i++) pacedOut(p, 1000, SIZE, i, true);
	assert.deepEqual([isSlow(p, 1065), isSlow(p, 1066), isSlow(p, 9000)], [false, true, true]); // those do not arrive
});

/** The library confirms 8 items at a time, another one may confirm more with one CREDIT. */
test("one CREDIT for all items while the sender looks", () => {
	const p = newPace(50);
	let t = 0;
	const send = (): void => {
		while (p.sent.length < 64 && mayPace(p, t)) pacedOut(p, t, SIZE, 0, true);
	};
	for (let i = 0; i < 40; i++) {
		send();
		t += 10;
		paceCredit(p, t, 8);
	}
	while (!(p.look?.forced && p.look.before > 0 && p.sent.length >= p.look.before + 16)) {
		assert.ok(t < 30_000, "no look");
		send();
		t += 5;
		if (p.sent.length >= 8 && t - p.sent[7]!.at >= 300) paceCredit(p, t, 8);
	}
	paceCredit(p, t, p.sent.length);
	assert.equal(p.look.before, 0);
	assert.ok(mayPace(p, t));
	send();
	assert.ok(p.sent.length >= 8, `${p.sent.length} under way`); // the next CREDIT can come
});

/** Before it no CREDIT has come, so nothing can have waited. */
test("the first look sees a longer trip", () => {
	const p = newPace(50);
	for (const t of [0, 250]) for (let i = 0; i < 8; i++) pacedOut(p, t, SIZE, 0, false);
	paceCredit(p, 300, 8); // 300 ms
	paceCredit(p, 310, 8); // 60 ms
	assert.equal(p.longer, 300);
});

test("only what may still be the best is kept", () => {
	const p = newPace(50);
	for (let i = 0; i < 80_000; i++) {
		pacedOut(p, i / 10, SIZE, 0, false); // 10 a millisecond
		if (i % 8 === 7) paceCredit(p, i / 10 + 5 + (i % 3), 8);
	}
	assert.ok(p.trips.length < 5 && p.rates.length < 50 && p.lately.length < 400, `${p.trips.length}, ${p.rates.length}, ${p.lately.length}`);
});

test("which CREDITs only widen the window", () => {
	for (const [n, underWay, window, queue, only] of [
		[48, 10, 16, 64, true],
		[4, 10, 16, 24, true], // a queue of 24: two for 4
		[4, 10, 20, 24, true],
		[4, 10, 24, 24, false], // more than the queue
		[8, 10, 16, 24, false],
		[8, 7, 16, 24, true], // for more than are under way
		[8, 7, 16, 16, false],
		[0, 10, 16, 64, true],
		[48, 10, 16, undefined, true],
		[8, 10, 16, undefined, false],
		[16, 16, 16, 1, false],
	] as const) assert.equal(widens(n, underWay, window, queue), only, `${n} with ${underWay} under way of ${window}, queue ${queue}`);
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
	let goOn: () => void = () => {}, free = Promise.resolve(); // until then the handler takes nothing
	const flow = async (_c: unknown, input: AsyncIterable<Value>) => { for await (const v of input) { got.push(v); await free; } return null; };
	const svc = createService([
		{ name: "flow", id: 50, kind: KIND.input, describe, stream: flow },
		{ name: "newest", id: 52, kind: KIND.input, describe: { delivery: "fast" }, stream: flow },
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
	assert.ok(!l.slow);
	free = new Promise((r) => (goOn = r));
	for (let i = 300; i < 400; i++) await streamSend(up, i); // the last ones wait here, 64 at most
	await until("not slow", () => streamLine(up).slow);
	assert.ok(streamLine(up).waitsMs >= 25, "slow too early");
	goOn();
	await until("the last one did not come", () => got.at(-1) === 399);
	assert.ok(!streamLine(up).slow, "slow with nothing waiting");
	const down = await openStreamName(c, "film");
	for (let i = 0; i < 100; i++) assert.deepEqual(await streamRecv(down), { done: false, value: i });
	// Without `queue` an item that waits is dropped before it gets old.
	const newest = await openStreamName(c, "newest");
	streamPace(newest, 50);
	for (let i = 400; i < 500; i++) {
		await streamSend(newest, i);
		await sleep(1);
	}
	assert.ok(!streamLine(newest).slow);
	free = new Promise((r) => (goOn = r));
	// on a busy computer one item may wait long enough before the next one drops it (PLANUNG CI46)
	for (const end = Date.now() + 5000; !(streamLine(newest).slow && streamLine(newest).dropped > 0); await sleep(1)) {
		assert.ok(Date.now() < end, "not slow without `queue`");
		await streamSend(newest, 500);
	}
	assert.ok(newest.entry.pace!.droppedAt > 0);
	goOn();
	await until("slow for ever", () => !streamLine(newest).slow);
});

/** A receiver that gives credits without end and confirms late: the sender still keeps no more than a `queue` can have under way, and goes on with the next CREDIT (FQ33). */
test("credits without end", () => {
	const p = newPace(3_600_000);
	assert.equal(p.aheadMs, 60_000);
	let t = 0;
	const send = (): number => {
		for (let i = 0; i < 10_000 && mayPace(p, t); i++) pacedOut(p, t, SIZE, 0, true);
		return p.sent.length;
	};
	assert.equal(send(), 32, "at first");
	paceCredit(p, (t += 1000), 32);
	assert.equal(send(), MAX_FAST_QUEUE, "without a CREDIT");
	paceCredit(p, (t += 1000), 8);
	assert.equal(p.sent.length, MAX_FAST_QUEUE - 8);
	assert.equal(send(), MAX_FAST_QUEUE, "and again");
});

/** Any CREDITs at any time: nothing breaks, the sender keeps little, and it goes on as soon as all is confirmed (FQ33). */
test("random CREDITs", () => {
	let x = 1;
	const random = (n: number): number => { // the same numbers in all three languages
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		return (x >>> 0) % n;
	};
	let most = 0;
	for (let run = 0; run < 300; run++) {
		let t = 0;
		const p = newPace([0, 50, 1000, 100_000][random(4)]!);
		for (let step = 0; step < 500; step++) {
			t += [0, 1, 3, 10, 40, 400][random(6)]!;
			const offered = random(40), before = random(20);
			for (let i = 0; i < offered && mayPace(p, t); i++) pacedOut(p, t, 1 + random(1024), before, i + 1 < offered);
			tellsSlow(p, t, random(100));
			most = Math.max(most, p.sent.length);
			if (random(3) > 0) paceCredit(p, t, [0, 1, 7, 8, 9, 256, Number.MAX_SAFE_INTEGER][random(7)]!);
			const bytes = p.sent.reduce((sum, s) => sum + s.size, 0);
			assert.ok(bytes === p.bytes && p.sent.length <= MAX_FAST_QUEUE && p.trips.length <= 500 && p.rates.length <= 500, `run ${run}: ${p.bytes} of ${bytes} bytes, ${p.sent.length} items, ${p.trips.length} trips, ${p.rates.length} rates`);
		}
		paceCredit(p, t, Number.MAX_SAFE_INTEGER);
		for (let i = 0; i < 12; i++) { // so that the next CREDIT can come
			assert.ok(mayPace(p, t), `run ${run} stands still after ${i}`);
			pacedOut(p, t, SIZE, 0, true);
		}
	}
	assert.ok(most >= 100, `at most ${most} under way, that tests little`);
});

/** No items count as under way that are not there (FQ33). */
test("a huge CREDIT before $fast", () => {
	const e = { st: { out: Number.MAX_SAFE_INTEGER } } as CallEntry;
	for (let i = 0; i < 2; i++) onCredit({} as RpcConn, e, Number.MAX_SAFE_INTEGER);
	assert.deepEqual([e.wider, underWay(e)], [MAX_FAST_QUEUE, 0]);
});
