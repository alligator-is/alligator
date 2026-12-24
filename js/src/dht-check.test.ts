// Whom to check next against the independent model (vectors/dht-check.json, SPEC 2.3).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createDhtChecks, DHT_CHECK_MEMORY, dhtCheckDone, dhtCheckForget, dhtCheckNext, dhtCheckPaused, dhtCheckSweep, dhtCheckWant, dhtRenewDue } from "./dht-check.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/dht-check.json", import.meta.url), "utf8"));

/** `sweep`: before each step the sources that count no more are forgotten; the answers stay the same. */
function replay(sweep: boolean): void {
	assert.ok(v.cases.length > 0);
	for (const c of v.cases) {
		const s = createDhtChecks();
		c.steps.forEach((st: any, i: number) => {
			const at = `${c.name}, step ${i}, sweep ${sweep}`;
			if (sweep) dhtCheckSweep(s, st.clock ?? 0);
			if (st.event === "want") assert.deepEqual(dhtCheckWant(s, st.key, st.source, st.urgent, st.clock), { wanted: st.wanted, ...(st.dropped ? { dropped: st.dropped } : {}) }, at);
			if (st.event === "next") assert.deepEqual(dhtCheckNext(s, st.clock), st.start, at);
			if (st.event === "done") dhtCheckDone(s, st.key, st.ok, st.clock);
			if (st.event === "forget") dhtCheckForget(s, st.key);
			if (st.event === "paused") assert.equal(dhtCheckPaused(s, st.key, st.clock), st.paused, at);
		});
	}
}

test("whom to check next (vectors)", () => replay(false));
test("forgetting old sources changes no answer (vectors)", () => replay(true));

test("when to check a verified contact again (vectors)", () => {
	assert.ok(v.renewals.length > 0);
	for (const [from, until, now, due] of v.renewals) assert.equal(dhtRenewDue(from, until, now), due, `${from} to ${until} at ${now}`);
});

test("the memory of failed checks is bounded", () => {
	const s = createDhtChecks();
	for (let i = 0; i <= DHT_CHECK_MEMORY; i++) {
		dhtCheckWant(s, `k${i}`, `s${i}`, false, 0);
		dhtCheckNext(s, 0);
		dhtCheckDone(s, `k${i}`, false, 0);
	}
	assert.deepEqual([s.failed.size, s.sources.size], [1, 1]);
});
