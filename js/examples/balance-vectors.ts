/**
 * Generates vectors/balance.json: the choice of a provider on the caller (SPEC 13.5, PLANUNG 65
 * step 4e.1). Go and Rust must leave out the same providers, rank the rest in the same order with
 * the same `f`, `d` and `cost`, draw the same with the given random numbers, pick the same by key,
 * reach the same pause states and the same retry answers. Values are JSON (maps as objects).
 *
 *   node examples/balance-vectors.ts ../spec/vectors/balance.json
 */
import { writeFileSync } from "node:fs";
import {
	byKey, createHealth, healthState, mayRetry, noteDuration, noteOutcome, parseHw, parseLoad, parseNeeds, parseRequirement, pickTwo, rank, roundRobin, startProbe,
	type Candidate, type Outcome,
} from "../src/balance.ts";
import { isAlligatorError } from "../src/errors.ts";
import type { Value } from "../src/cbor.ts";

const id = (n: number) => new Uint8Array(32).fill(n);
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** A provider in the vectors: `load` and `hw` as on the wire. */
type P = { id: number; rtt: number; own?: number; load?: Value; age?: number; hw?: Value; measured?: [number, number]; state?: Candidate["state"]; groups?: string[] };

const cand = (p: P): Candidate => {
	const c: Candidate = { id: id(p.id), rttMs: p.rtt, ownOpen: p.own ?? 0 };
	if (p.load !== undefined) {
		const r = parseLoad(p.load);
		c.load = r.load;
		if (r.hw) c.hw = r.hw;
	}
	if (p.age !== undefined) c.loadAgeMs = p.age;
	if (p.hw !== undefined) c.hw = parseHw(p.hw);
	if (p.measured) c.measured = { ms: p.measured[0], count: p.measured[1] };
	if (p.state) c.state = p.state;
	if (p.groups) c.groups = [...p.groups].sort();
	return c;
};
const wire = (p: P) => ({
	id: hex(id(p.id)), rttMs: p.rtt, ownOpen: p.own ?? 0,
	...(p.load !== undefined ? { load: p.load } : {}), ...(p.age !== undefined ? { loadAgeMs: p.age } : {}),
	...(p.hw !== undefined ? { hw: p.hw } : {}), ...(p.measured ? { measured: { ms: p.measured[0], count: p.measured[1] } } : {}),
	...(p.state ? { state: p.state } : {}), ...(p.groups ? { groups: [...p.groups].sort() } : {}),
});
const round = (x: number) => Math.round(x * 1e6) / 1e6;

const L = (cpu: number | undefined, ram: number, net: number, open: number, max: number, extra: Record<string, Value> = {}): Value => ({ ...(cpu === undefined ? {} : { cpu }), ram, net, open, max, ...extra });
const gpuHw = { cpu: { cores: 16, score: 200 }, ram: 65536, gpu: [{ vram: 12288, score: 400, api: ["cuda", "vulkan"] }], net: { up: 50000, down: 100000 } };
const smallHw = { cpu: { cores: 4, score: 50 }, ram: 8192, net: { up: 2000, down: 20000 } };

const choice: Array<{ name: string; needs?: Value; baseline?: Value; providers: P[]; random?: [number, number][]; keys?: string[]; turns?: number }> = [
	{
		name: "without needs: free CPU and RTT decide",
		providers: [{ id: 1, rtt: 10, load: L(80, 4096, 5000, 0, 64) }, { id: 2, rtt: 2, load: L(20, 4096, 5000, 0, 64) }, { id: 3, rtt: 30, load: L(100, 4096, 5000, 3, 64) }],
		random: [[0, 0], [0.5, 0.5], [0.99, 0.2]], keys: ["kunde-7", "kunde-8", ""], turns: 4,
	},
	{
		name: "unknown and stale reports count as 50 %",
		providers: [{ id: 4, rtt: 5 }, { id: 5, rtt: 5, load: L(90, 4096, 5000, 0, 64), age: 30001 }, { id: 6, rtt: 5, load: L(90, 4096, 5000, 0, 64), age: 30000 }],
		random: [[0.1, 0.9]],
	},
	{
		name: "own open calls count when larger than the report",
		providers: [{ id: 1, rtt: 1, own: 5, load: L(50, 4096, 5000, 2, 64) }, { id: 2, rtt: 1, own: 0, load: L(50, 4096, 5000, 4, 64) }],
	},
	{
		name: "measured duration replaces the estimate from 5 calls on",
		providers: [{ id: 1, rtt: 1, load: L(100, 4096, 5000, 0, 64), measured: [400, 5] }, { id: 2, rtt: 1, load: L(10, 4096, 5000, 0, 64), measured: [400, 4] }],
	},
	{
		name: "GPU required: must filters, important gpu ranks",
		needs: { must: { gpu: { vram: 8192, api: ["cuda", "vulkan"] } }, important: ["gpu"] },
		providers: [
			{ id: 1, rtt: 3, load: L(90, 30000, 9000, 0, 64, { gpu: 60, vram: 8000, hw: gpuHw }) },
			{ id: 2, rtt: 3, load: L(90, 30000, 9000, 0, 64, { hw: smallHw }) },
			{ id: 3, rtt: 3, load: L(90, 30000, 9000, 0, 64, { gpu: 90 }) },
			{ id: 4, rtt: 3, hw: { gpu: [{ vram: 16384, score: 200, api: ["metal"] }] } },
		],
		random: [[0.3, 0.3]],
	},
	{
		name: "should: providers that miss it come only after the others",
		needs: { should: { cpu: { cores: 8 } }, important: ["cpu"] },
		providers: [{ id: 1, rtt: 1, load: L(100, 4096, 5000, 0, 64, { hw: smallHw }) }, { id: 2, rtt: 40, load: L(30, 4096, 5000, 0, 64, { hw: gpuHw }) }],
		random: [[0.7, 0.1]],
	},
	{
		name: "RAM: free value unknown counts as met, equipment unknown as not met",
		needs: { must: { ram: 16384, cpu: { cores: 4 } }, important: ["ram", "cpu"] },
		providers: [
			{ id: 1, rtt: 2, load: L(60, 32768, 5000, 0, 64, { hw: smallHw }) },
			{ id: 2, rtt: 2, load: L(60, 8000, 5000, 0, 64, { hw: gpuHw }) },
			{ id: 3, rtt: 2, hw: gpuHw },
			{ id: 4, rtt: 2, load: L(60, 32768, 5000, 0, 64) },
		],
	},
	{
		name: "net: up against free bandwidth, down against the connection",
		needs: { should: { net: { up: 10000, down: 50000 } }, important: ["net"] },
		providers: [{ id: 1, rtt: 2, load: L(60, 4096, 20000, 0, 64, { hw: gpuHw }) }, { id: 2, rtt: 2, load: L(60, 4096, 5000, 0, 64, { hw: gpuHw }) }, { id: 3, rtt: 2, load: L(60, 4096, 20000, 0, 64, { hw: smallHw }) }],
	},
	{
		name: "at the limit max: after all others",
		providers: [{ id: 1, rtt: 1, load: L(100, 4096, 5000, 64, 64) }, { id: 2, rtt: 80, load: L(10, 4096, 5000, 10, 64) }],
		random: [[0, 0.5]],
	},
	{
		name: "paused and avoided are left out, a probe stays",
		providers: [{ id: 1, rtt: 1, state: "paused" }, { id: 2, rtt: 1, state: "avoid" }, { id: 3, rtt: 9, state: "probe" }],
		random: [[0.4, 0.4]], keys: ["x"], turns: 2,
	},
	{
		name: "form of 0.8 means should",
		needs: { cpu: 50, ram: 2048, net: 1000 },
		providers: [{ id: 1, rtt: 1, load: L(40, 4096, 5000, 0, 64) }, { id: 2, rtt: 5, load: L(60, 4096, 5000, 0, 64) }],
	},
	{
		name: "nobody left: 503 on the caller",
		needs: { must: { gpu: {} } },
		providers: [{ id: 1, rtt: 1, load: L(100, 4096, 5000, 0, 64) }],
		random: [[0.5, 0.5]], keys: ["a"], turns: 1,
	},
	{
		name: "key of a later version under must: nobody fits",
		needs: { must: { zone: ["ch"] } },
		providers: [{ id: 1, rtt: 1, load: L(100, 4096, 5000, 0, 64) }],
		random: [[0.5, 0.5]],
	},
	{
		name: "key of a later version under should is skipped",
		needs: { should: { zone: ["ch"], ram: 1024 }, important: ["zone", "ram"] },
		providers: [{ id: 1, rtt: 1, load: L(100, 4096, 5000, 0, 64) }, { id: 2, rtt: 1, load: L(100, 512, 5000, 0, 64) }],
		random: [[0.5, 0.5]],
	},
	{
		name: "load without ram and net: power 0.5, need for free values met (0.64)",
		needs: { should: { ram: 2048, net: { up: 1000 } }, important: ["ram", "net"] },
		providers: [{ id: 1, rtt: 1, load: { cpu: 50, open: 0, max: 64 } }, { id: 2, rtt: 1, load: L(50, 1024, 5000, 0, 64) }],
		random: [[0.5, 0.5]],
	},
	{
		name: "draw: weights by f, the smaller cost of the two wins",
		providers: [
			{ id: 1, rtt: 1, load: L(100, 4096, 5000, 0, 64, { hw: { cpu: { score: 400 } } }) },
			{ id: 2, rtt: 1, load: L(10, 4096, 5000, 0, 64) },
			{ id: 3, rtt: 1, load: L(0, 4096, 5000, 0, 64) },
			{ id: 4, rtt: 1, load: L(50, 4096, 5000, 1, 64) },
		],
		random: [[0, 0], [0.82, 0.1], [0.999, 0.999], [0.84, 0.0], [0.5, 0.97]], keys: ["a", "b", "c", "d"],
	},
	// groups and zones (4e.6, PLANUNG GZ7–GZ10)
	{
		name: "groups under must: one of the groups proven",
		needs: { must: { groups: ["zone:ch", "zone:eu"] } },
		providers: [
			{ id: 1, rtt: 1, load: L(50, 4096, 5000, 0, 64), groups: ["zone:ch"] },
			{ id: 2, rtt: 1, load: L(90, 4096, 5000, 0, 64), groups: ["zone:us"] },
			{ id: 3, rtt: 1, load: L(90, 4096, 5000, 0, 64) },
			{ id: 4, rtt: 1, load: L(90, 4096, 5000, 0, 64), groups: [] },
			{ id: 5, rtt: 3, load: L(70, 4096, 5000, 0, 64), groups: ["zone:eu", "org:x"] },
		],
		random: [[0.2, 0.7]], keys: ["kunde-1"], turns: 2,
	},
	{
		name: "AND form: organisation and country",
		needs: { must: { groups: [["org:klinik-nord", "org:klinik-sued"], ["zone:de"]] } },
		providers: [
			{ id: 1, rtt: 1, groups: ["org:klinik-nord", "zone:de"] },
			{ id: 2, rtt: 1, groups: ["org:klinik-nord"] },
			{ id: 3, rtt: 1, groups: ["zone:de"] },
			{ id: 4, rtt: 2, groups: ["org:klinik-sued", "zone:at", "zone:de"] },
		],
		random: [[0.6, 0.1]],
	},
	{
		name: "should groups: preferred zone first, the others only after it",
		needs: { must: { groups: ["zone:ch", "zone:eu"] }, should: { groups: ["zone:ch"] } },
		providers: [
			{ id: 1, rtt: 1, load: L(100, 4096, 5000, 0, 64), groups: ["zone:eu"] },
			{ id: 2, rtt: 50, load: L(20, 4096, 5000, 0, 64), groups: ["zone:ch"] },
			{ id: 3, rtt: 1, load: L(100, 4096, 5000, 0, 64), groups: ["zone:us"] },
		],
		random: [[0.9, 0.9]], turns: 1,
	},
	{
		name: "should groups without proof: tier 1, but chosen when alone",
		needs: { should: { groups: ["rechenfarm"] } },
		providers: [{ id: 1, rtt: 1, load: L(100, 4096, 5000, 0, 64) }],
		random: [[0.5, 0.5]],
	},
	{
		name: "default of the balancer holds in addition to must",
		baseline: { groups: ["zone:ch", "zone:eu"] },
		needs: { must: { groups: ["gpu-pool"] } },
		providers: [
			{ id: 1, rtt: 1, groups: ["gpu-pool", "zone:ch"] },
			{ id: 2, rtt: 1, groups: ["gpu-pool", "zone:us"] },
			{ id: 3, rtt: 1, groups: ["zone:ch"] },
		],
		random: [[0.5, 0.5]],
	},
	{
		name: "default with groups and RAM: groups before must",
		baseline: { groups: ["zone:ch"], ram: 16384 },
		providers: [
			{ id: 1, rtt: 1, load: L(50, 32768, 5000, 0, 64), groups: ["zone:ch"] },
			{ id: 2, rtt: 1, load: L(50, 8000, 5000, 0, 64), groups: ["zone:ch"] },
			{ id: 3, rtt: 1, load: L(50, 32768, 5000, 0, 64) },
		],
	},
	{
		name: "nobody proves the group: all left out, 503",
		needs: { must: { groups: ["zone:ch"] } },
		providers: [{ id: 1, rtt: 1, groups: ["zone:eu"] }, { id: 2, rtt: 1 }],
		random: [[0.5, 0.5]], keys: ["a"], turns: 1,
	},
	{
		name: "groups met, but a key of a later version under must",
		needs: { must: { groups: ["zone:ch"], region: "x" } },
		providers: [{ id: 1, rtt: 1, groups: ["zone:ch"] }, { id: 2, rtt: 1 }],
	},
];

const choiceCases = choice.map((c) => {
	const needs = c.needs === undefined ? {} : parseNeeds(c.needs);
	const baseline = c.baseline === undefined ? undefined : parseRequirement(c.baseline, "baseline");
	const { ranked, excluded } = rank(c.providers.map(cand), needs, baseline);
	return {
		name: c.name,
		...(c.needs !== undefined ? { needs: c.needs } : {}),
		...(c.baseline !== undefined ? { baseline: c.baseline } : {}),
		providers: c.providers.map(wire),
		expect: {
			ranked: ranked.map((r) => ({ id: hex(r.candidate.id), tier: r.tier, f: round(r.f), d: round(r.d), cost: round(r.cost) })),
			excluded: excluded.map((e) => ({ id: hex(e.id), reason: e.reason })),
			picks: (c.random ?? []).map(([u1, u2]) => ({ u1, u2, id: pickTwo(ranked, u1, u2) ? hex(pickTwo(ranked, u1, u2)!.candidate.id) : null })),
			keys: (c.keys ?? []).map((key) => ({ key, id: byKey(ranked, key) ? hex(byKey(ranked, key)!.candidate.id) : null })),
			turns: Array.from({ length: c.turns ?? 0 }, (_, t) => (roundRobin(ranked, t) ? hex(roundRobin(ranked, t)!.candidate.id) : null)),
		},
	};
});

// reading: valid and invalid values
const parse: Array<[string, "load" | "hw" | "needs", Value]> = [
	["load full", "load", L(70, 1024, 300, 2, 64, { gpu: 40, vram: 4096, hw: gpuHw })],
	["load without cpu (0.63)", "load", L(undefined, 1024, 300, 2, 64)],
	["load with only open and max (0.64)", "load", { open: 0, max: 64 }],
	["load cpu over 100", "load", L(101, 1024, 300, 2, 64)],
	["load ram missing", "load", { cpu: 50, net: 1, open: 0, max: 1 }],
	["load negative open", "load", L(50, 1024, 300, -1, 64)],
	["load open as float -0.0", "load", L(50, 1024, 300, -0, 64)],
	["load key of a later version is read over", "load", L(50, 1024, 300, 0, 64, { temp: 60 })],
	["hw key of a later version is read over", "hw", { cpu: { cores: 2, score: 100, smt: true }, disk: 512 }],
	["load fraction", "load", L(50.5, 1024, 300, 0, 64)],
	["hw score not power of two times 25", "hw", { cpu: { cores: 8, score: 150 } }],
	["hw score 25", "hw", { cpu: { cores: 1, score: 25 } }],
	["hw gpu without api", "hw", { gpu: [{ vram: 1024, score: 100 }] }],
	["hw ram as float -0.0", "hw", { ram: -0 }],
	["hw net needs both", "hw", { net: { up: 10 } }],
	["needs full", "needs", { must: { cpu: { cores: 2, score: 100, free: 10 }, ram: 512, gpu: { vram: 1, score: 50, api: ["webgpu"], free: 5 }, net: { up: 1, down: 2 } }, should: { ram: 1024 }, important: ["gpu", "ram"] }],
	["needs empty", "needs", {}],
	["needs resource of a later version is skipped", "needs", { important: ["disk", "gpu"] }],
	["needs key of a later version is noted", "needs", { must: { zone: ["ch", "eu"], cpu: { cores: 2, avx: true } }, should: { disk: 5 }, later: 1 }],
	["needs known key with wrong type", "needs", { must: { ram: "viel" } }],
	["needs form of 0.8", "needs", { cpu: 30, net: 500 }],
	["needs free over 100", "needs", { must: { cpu: { free: 101 } } }],
	["needs groups, duplicates dropped", "needs", { must: { groups: ["zone:ch", "zone:eu", "zone:ch"] } }],
	["needs groups AND form and should", "needs", { must: { groups: [["org:klinik-nord", "org:klinik-sued"], ["zone:de"]] }, should: { groups: ["zone:ch"] } }],
	["needs groups name of 128 bytes", "needs", { must: { groups: ["g".repeat(128)] } }],
	["needs groups not a list", "needs", { must: { groups: "zone:ch" } }],
	["needs groups empty", "needs", { must: { groups: [] } }],
	["needs groups empty inner list", "needs", { must: { groups: [["zone:ch"], []] } }],
	["needs groups names and lists mixed", "needs", { must: { groups: ["zone:ch", ["zone:eu"]] } }],
	["needs groups nested three deep", "needs", { must: { groups: [[["zone:ch"]]] } }],
	["needs groups 9 inner lists", "needs", { must: { groups: Array.from({ length: 9 }, (_, i) => [`g${i}`]) } }],
	["needs groups 17 names", "needs", { must: { groups: Array.from({ length: 17 }, (_, i) => `g${i}`) } }],
	["needs groups 17 names in all", "needs", { must: { groups: [Array.from({ length: 8 }, (_, i) => `a${i}`), Array.from({ length: 9 }, (_, i) => `b${i}`)] } }],
	["needs groups not text", "needs", { should: { groups: [1] } }],
	["needs groups name with space", "needs", { must: { groups: ["zone ch"] } }],
	["needs groups name of 129 bytes", "needs", { must: { groups: ["g".repeat(129)] } }],
	["needs groups name not ASCII", "needs", { must: { groups: ["org:klinik-süd"] } }],
];
const parseCases = parse.map(([name, what, value]) => {
	try {
		const out = what === "load" ? parseLoad(value) : what === "hw" ? parseHw(value) : parseNeeds(value);
		return { name, what, value, ok: true, result: out };
	} catch (e) {
		if (!isAlligatorError(e, "balance-format")) throw e;
		return { name, what, value, ok: false };
	}
});

// failures over time
const steps: Array<{ name: string; events: Array<[number, Outcome | "probe" | "?"]> }> = [
	{ name: "three failures pause for 30 s, then one test call", events: [[0, "conn"], [10, "500"], [20, "?"], [30, "timeout"], [40, "?"], [30029, "?"], [30030, "?"], [30030, "probe"], [30031, "?"], [30500, "ok"], [30501, "?"]] },
	{ name: "a failed test call pauses again", events: [[0, "502"], [1, "503"], [2, "conn"], [30002, "?"], [30002, "probe"], [30100, "conn"], [30101, "?"], [60100, "?"]] },
	{ name: "success in between resets the count", events: [[0, "conn"], [1, "conn"], [2, "ok"], [3, "conn"], [4, "?"], [5, "conn"], [6, "?"]] },
	{ name: "429 avoids for 5 s and does not count", events: [[0, "429"], [1, "?"], [4999, "?"], [5000, "?"], [5001, "429"], [5002, "conn"], [5003, "conn"], [5004, "?"]] },
	{ name: "other answers (403, 400) are no failure", events: [[0, "conn"], [1, "conn"], [2, "other"], [3, "conn"], [4, "?"], [5, "404"], [6, "?"]] },
	{ name: "421 says nothing: no failure, no success", events: [[0, "conn"], [1, "conn"], [2, "421"], [3, "?"], [4, "conn"], [5, "?"]] },
	{ name: "a test call that ends with 421 leaves the next call to be the test call", events: [[0, "conn"], [1, "conn"], [2, "conn"], [30002, "?"], [30002, "probe"], [30003, "?"], [30010, "421"], [30011, "?"], [30011, "probe"], [30020, "ok"], [30021, "?"]] },
];
const healthCases = steps.map((s) => {
	const h = createHealth();
	const who = id(9);
	return {
		name: s.name,
		events: s.events.map(([t, e]) => {
			if (e === "?") return { t, query: healthState(h, who, t) };
			if (e === "probe") {
				startProbe(h, who);
				return { t, probe: true };
			}
			noteOutcome(h, who, e, t);
			return { t, outcome: e };
		}),
	};
});

const outcomes: Outcome[] = ["ok", "conn", "timeout", "421", "429", "404", "500", "502", "503", "other"];
const retry = outcomes.flatMap((o) => [false, true].flatMap((idem) => [false, true].map((item) => ({ outcome: o, idempotent: idem, itemSeen: item, retry: mayRetry(o, idem, item) }))));

let m: { ms: number; count: number } | undefined;
const durations = [100, 200, 50, 400, 100, 100].map((ms) => {
	m = noteDuration(m, ms);
	return { ms, mean: round(m.ms), count: m.count };
});

// JSON.stringify writes -0 as 0, but here it must stay a float (SPEC 5.4)
const negZero = (_: string, x: unknown) => (Object.is(x, -0) ? "<-0.0>" : x);
const json = JSON.stringify({
	about: "SPEC 13.5, PLANUNG 65 (L1–L7) and step 4e.6 (GZ7–GZ10): choice of a provider on the caller. Peer IDs as hex; groups of a provider are the proven ones, sorted; baseline is the default of the balancer; f, d and cost rounded to 6 places (compare with tolerance 1e-6).",
	constants: { loadStaleMs: 30000, failsToPause: 3, pauseMs: 30000, avoid429Ms: 5000, measuredFrom: 5, ewmaWeight: 0.2, maxRetries: 2 },
	choice: choiceCases, parse: parseCases, health: healthCases, retry, durations,
}, negZero, "\t").replaceAll('"<-0.0>"', "-0.0");
writeFileSync(process.argv[2] ?? "../spec/vectors/balance.json", json + "\n");
console.log(`balance: ${choiceCases.length} choices, ${parseCases.length} readings, ${healthCases.length} failure runs, ${retry.length} retry answers`);
