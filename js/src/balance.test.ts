import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	byKey, createHealth, healthState, mayRetry, noteDuration, noteOutcome, parseHw, parseLoad, parseNeeds, parseRequirement, pickTwo, rank, roundRobin, startProbe,
	type Candidate, type Outcome,
} from "./balance.ts";
import { isAlligatorError } from "./errors.ts";
import type { Value } from "./cbor.ts";

type Wire = { id: string; rttMs: number; ownOpen: number; load?: Value; loadAgeMs?: number; hw?: Value; measured?: { ms: number; count: number }; state?: Candidate["state"]; groups?: string[] };
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/balance.json", import.meta.url), "utf8")) as {
	choice: Array<{ name: string; needs?: Value; baseline?: Value; providers: Wire[]; expect: {
		ranked: Array<{ id: string; tier: number; f: number; d: number; cost: number }>; excluded: Array<{ id: string; reason: string }>;
		picks: Array<{ u1: number; u2: number; id: string | null }>; keys: Array<{ key: string; id: string | null }>; turns: Array<string | null>;
	} }>;
	parse: Array<{ name: string; what: "load" | "hw" | "needs"; value: Value; ok: boolean; result?: unknown }>;
	health: Array<{ name: string; events: Array<{ t: number; outcome?: Outcome; probe?: boolean; query?: string }> }>;
	retry: Array<{ outcome: Outcome; idempotent: boolean; itemSeen: boolean; retry: boolean }>;
	durations: Array<{ ms: number; mean: number; count: number }>;
};

const bytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} ≠ ${b}`);

function candidate(w: Wire): Candidate {
	const c: Candidate = { id: bytes(w.id), rttMs: w.rttMs, ownOpen: w.ownOpen };
	if (w.load !== undefined) {
		const r = parseLoad(w.load);
		c.load = r.load;
		if (r.hw) c.hw = r.hw;
	}
	if (w.loadAgeMs !== undefined) c.loadAgeMs = w.loadAgeMs;
	if (w.hw !== undefined) c.hw = parseHw(w.hw);
	if (w.measured) c.measured = w.measured;
	if (w.state) c.state = w.state;
	if (w.groups) c.groups = w.groups;
	return c;
}

test("balance vectors: choice", () => {
	assert.ok(v.choice.length >= 10);
	for (const c of v.choice) {
		const baseline = c.baseline === undefined ? undefined : parseRequirement(c.baseline, "baseline");
		const { ranked, excluded } = rank(c.providers.map(candidate), c.needs === undefined ? {} : parseNeeds(c.needs), baseline);
		assert.deepEqual(ranked.map((r) => hex(r.candidate.id)), c.expect.ranked.map((r) => r.id), c.name);
		ranked.forEach((r, i) => {
			const e = c.expect.ranked[i]!;
			assert.equal(r.tier, e.tier, c.name);
			near(r.f, e.f, `${c.name} f`);
			near(r.d, e.d, `${c.name} d`);
			near(r.cost, e.cost, `${c.name} cost`);
		});
		assert.deepEqual(excluded.map((e) => ({ id: hex(e.id), reason: e.reason })), c.expect.excluded, c.name);
		for (const p of c.expect.picks) {
			const got = pickTwo(ranked, p.u1, p.u2);
			assert.equal(got ? hex(got.candidate.id) : null, p.id, `${c.name} pick ${p.u1} ${p.u2}`);
		}
		for (const k of c.expect.keys) {
			const got = byKey(ranked, k.key);
			assert.equal(got ? hex(got.candidate.id) : null, k.id, `${c.name} key ${k.key}`);
		}
		c.expect.turns.forEach((id, t) => {
			const got = roundRobin(ranked, t);
			assert.equal(got ? hex(got.candidate.id) : null, id, `${c.name} turn ${t}`);
		});
	}
});

test("balance vectors: reading load, hw and needs", () => {
	for (const p of v.parse) {
		const read = () => (p.what === "load" ? parseLoad(p.value) : p.what === "hw" ? parseHw(p.value) : parseNeeds(p.value));
		if (p.ok) assert.deepEqual(JSON.parse(JSON.stringify(read())), p.result, p.name);
		else assert.throws(read, (e) => isAlligatorError(e, "balance-format"), p.name);
	}
});

test("balance vectors: failures, retries, durations", () => {
	for (const h of v.health) {
		const health = createHealth();
		const who = new Uint8Array(32).fill(9);
		for (const e of h.events) {
			if (e.outcome) noteOutcome(health, who, e.outcome, e.t);
			else if (e.probe) startProbe(health, who);
			else assert.equal(healthState(health, who, e.t), e.query, `${h.name} at ${e.t}`);
		}
	}
	for (const r of v.retry) assert.equal(mayRetry(r.outcome, r.idempotent, r.itemSeen), r.retry, JSON.stringify(r));
	let m: { ms: number; count: number } | undefined;
	for (const d of v.durations) {
		m = noteDuration(m, d.ms);
		near(m.ms, d.mean, "mean");
		assert.equal(m.count, d.count);
	}
});
