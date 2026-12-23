// Waiting times when the clock goes back (PLANUNG CI13): a kept peer is dialed again, a kept
// peer's hole punching is tried again, and the manager's own clock is monotonic.
import assert from "node:assert/strict";
import { test } from "node:test";
import { monotonicNow } from "./clock.ts";
import { createManager, managerClose, managerKeep } from "./connmgr.ts";
import { alligatorError } from "./errors.ts";
import { createIdentity } from "./identity.ts";
import { punchFailed, punchRetryIn, type PunchWait } from "./punch-wait.ts";

const peerOf = (s: number) => createIdentity(new Uint8Array(32).fill(s), "classic").peerId;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Dials of a kept peer that can never be reached, within `ms`. */
async function dialsWithin(ms: number, now?: () => number): Promise<number> {
	const dials: number[] = [];
	const m = createManager(
		peerOf(1),
		async () => {
			dials.push(Date.now());
			throw alligatorError("unreachable", "not there");
		},
		{ random: () => 0.5, ...(now ? { now } : {}) },
	);
	managerKeep(m, peerOf(2));
	await sleep(ms);
	await managerClose(m);
	return dials.length;
}

test("a kept peer is dialed again when the clock goes back during the waiting time (CI13)", async () => {
	// steady: 0, 1 and 3 s
	assert.equal(await dialsWithin(3600), 3);
	// 300 ms back after 200 ms: the timer of the first waiting time comes early by the clock
	const t0 = Date.now();
	const back = () => Date.now() - (Date.now() - t0 > 200 ? 300 : 0);
	assert.ok((await dialsWithin(3900, back)) >= 3, "dialed again after the rest of the waiting time");
});

test("the manager's own clock is monotonic: setting the system clock back 1 h stretches nothing (CI13)", async () => {
	assert.ok(Math.abs(monotonicNow() - Date.now()) < 60_000, "close to Date.now at the start");
	const real = Date.now;
	const t0 = real();
	Date.now = () => real() - (real() - t0 > 200 ? 3_600_000 : 0);
	try {
		assert.equal(await dialsWithin(3600), 3);
	} finally {
		Date.now = real;
	}
});

test("a kept peer's hole punching waits only for the rest when its timer comes early by the clock (CI13)", () => {
	const waits = new Map<string, PunchWait>();
	const t = 1_000_000;
	const delay = punchFailed(waits, "b", t);
	assert.equal(punchRetryIn(waits, "b", t), delay);
	// the timer fires after `delay`, but the clock went back 1 s meanwhile: 1 s more, not 30 min
	assert.equal(punchRetryIn(waits, "b", t + delay - 1000), 1000);
	assert.equal(punchRetryIn(waits, "b", t + delay), 0);
});
