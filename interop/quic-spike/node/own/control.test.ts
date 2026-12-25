/** BBR and CUBIC on a line in memory, after the cases in appendix A of the draft for BBR. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { startBbr } from "./bbr.ts";
import { startCubic } from "./cubic.ts";
import { simulate, type Flow, type Line } from "./simulation.ts";

const mbit = (n: number) => (n * 1e6) / 8 / 1000;
const line = (more: Partial<Line> = {}): Line => ({ rate: () => mbit(50), buffer: mbit(50) * 40, rtt: 20, ...more });
const share = (f: Flow, ms: number, rate = 50) => (f.delivered / ms / mbit(rate));
const seen = (f: Flow) => f.states.map(([, s]) => s);
/** The same losses in every run. */
const chance = (percent: number) => {
	let x = 12345;
	return () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 100 < percent;
};

test("BBR fills a line, leaves the startup and the queue stays short", () => {
	const [f] = simulate(line(), [startBbr], 20_000);
	assert.ok(share(f, 20_000) > 0.93, `${share(f, 20_000)}`);
	assert.deepEqual(seen(f).slice(0, 2), ["startup", "drain"]);
	assert.ok(f.states[1][0] < 400, `startup until ${f.states[1][0]} ms`);
	for (const s of ["down", "cruise", "refill", "up"]) assert.ok(seen(f).includes(s), s);
	assert.ok(f.queueSum / f.samples < mbit(50) * 15, `queue ${f.queueSum / f.samples / mbit(50)} ms`);
	assert.ok(f.dropped / f.sent < 0.02, `${f.dropped} of ${f.sent} lost`);
});

test("BBR leaves the startup on losses when the buffer is small", () => {
	const [f] = simulate(line({ buffer: mbit(50) * 4 }), [startBbr], 10_000);
	assert.ok(share(f, 10_000) > 0.85, `${share(f, 10_000)}`);
	assert.ok(f.dropped / f.sent < 0.03, `${f.dropped} of ${f.sent} lost`);
});

// at more than 2 % the draft lowers its estimate in every round until it probes again: far from full
test("BBR keeps most of its rate at 1 % random loss, and more than CUBIC at 5 %", () => {
	for (const [percent, atLeast] of [[1, 0.7], [5, 0.2]]) {
		const [b] = simulate(line({ loses: chance(percent) }), [startBbr], 10_000);
		const [c] = simulate(line({ loses: chance(percent) }), [startCubic], 10_000);
		assert.ok(share(b, 10_000) > atLeast, `${percent} %: ${share(b, 10_000)}`);
		assert.ok(share(c, 10_000) < share(b, 10_000) / 2, `${percent} %: ${share(c, 10_000)}`);
	}
});

test("BBR follows a line that becomes ten times faster and ten times slower", () => {
	const change = (before: number, after: number) => simulate(line({ rate: (now) => mbit(now < 5000 ? before : after), buffer: mbit(Math.max(before, after)) * 20 }), [startBbr], 15_000)[0];
	const faster = change(10, 100);
	assert.ok(faster.delivered > 0.6 * mbit(100) * 10_000, `${faster.delivered / mbit(100) / 10_000}`);
	const slower = change(100, 10);
	assert.ok(slower.delivered > 0.85 * (mbit(100) * 5000 + mbit(10) * 10_000));
});

test("BBR looks for the shortest round trip after 10 s without a shorter one, and not when it was idle", () => {
	const [busy] = simulate(line(), [startBbr], 28_000);
	const at = busy.states.filter(([, s]) => s === "rtt").map(([t]) => t);
	assert.ok(at.length >= 1 && at[0] > 9_900 && at[0] < 25_000, `${at}`);
	const after = busy.states.filter(([t]) => t > at[0])[0];
	assert.ok(after[0] - at[0] < 300, `${after[0] - at[0]} ms`);
	const [idle] = simulate(line(), [startBbr], 25_000, mbit(0.5));
	assert.ok(!seen(idle).includes("rtt"), `${seen(idle)}`);
});

test("BBR stays in the startup while the program gives too little", () => {
	const [f] = simulate(line(), [startBbr], 5000, mbit(5));
	assert.deepEqual(seen(f), ["startup"]);
	assert.ok(f.delivered > 0.98 * mbit(5) * 5000);
	assert.equal(f.dropped, 0);
});

test("two BBR share a line, and one leaves something for CUBIC", () => {
	const [a, b] = simulate(line(), [startBbr, startBbr], 30_000);
	assert.ok(share(a, 30_000) > 0.3 && share(b, 30_000) > 0.3, `${share(a, 30_000)} ${share(b, 30_000)}`);
	const [c, d] = simulate(line(), [startBbr, startCubic], 30_000);
	assert.ok(share(c, 30_000) > 0.15 && share(d, 30_000) > 0.15, `BBR ${share(c, 30_000)} CUBIC ${share(d, 30_000)}`);
});

test("packets that overtake each other are not taken for losses for long", () => {
	const every = (n: number) => (n % 10 === 0 ? 5 : 0);
	for (const start of [startBbr, startCubic]) {
		const [f] = simulate(line({ late: (_, n) => every(n) }), [start], 10_000);
		assert.ok(share(f, 10_000) > 0.8, `${share(f, 10_000)}`);
		assert.ok(f.r.counts.late > 0 && f.r.counts.lost - f.r.counts.late <= f.dropped + 20, `${JSON.stringify(f.r.counts)} ${f.dropped}`);
	}
});

test("CUBIC fills a line and its buffer", () => {
	const [f] = simulate(line(), [startCubic], 20_000);
	assert.ok(share(f, 20_000) > 0.9, `${share(f, 20_000)}`);
	assert.ok(f.dropped > 0);
});
