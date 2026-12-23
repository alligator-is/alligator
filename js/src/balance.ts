/**
 * Load balancing on the caller (SPEC 13.5, PLANUNG 65 step 4e.1): reading `load`, `hw` and
 * `needs`, filtering by `must`, tiers by `should` and by the limit `max`, the expected
 * waiting time `cost`, drawing two weighted by `f`, fixed by key (rendezvous), pauses after
 * failures and whether a call may be repeated. Only data and functions, no network; the same
 * in Go (balance.go) and Rust (balance.rs), checked with vectors/balance.json.
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { compareBytes } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";

/** A load report is stale after this long and counts as unknown (13.5). */
export const LOAD_STALE_MS = 30_000;
/** Failures in a row that pause a provider, and how long (13.5). */
export const FAILS_TO_PAUSE = 3;
/** How long a provider stays paused after `FAILS_TO_PAUSE` failures in a row (ms, 13.5). */
export const PAUSE_MS = 30_000;
/** How long a provider is avoided after `429`. */
export const AVOID_429_MS = 5_000;
/** Measured durations replace the estimate from this many calls on (13.5, PLANUNG L6). */
export const MEASURED_FROM = 5;
/** Weight of a new duration in the moving average (PLANUNG L6). */
export const EWMA_WEIGHT = 0.2;
/** Retries at another provider per call (13.5). */
export const MAX_RETRIES = 2;

/** A resource that can decide the choice (`important` in `needs`). */
export type Resource = "cpu" | "gpu" | "ram" | "net";
/** All resources this version knows; others in `important` are skipped. */
export const RESOURCES: readonly Resource[] = ["cpu", "gpu", "ram", "net"];

/**
 * A GPU in `hw`: VRAM in MB (rounded to 1024 MB), score (100 = reference) and the APIs it
 * supports (e.g. `cuda`, `vulkan`, `webgpu`).
 */
export type Gpu = { vram: number; score: number; api: string[] };
/**
 * Equipment of a provider (`hw` in `node.load.*`, SPEC 13.5): CPU cores and score per core
 * (100 = reference), total RAM in MB, GPUs and the connection's bandwidth `up`/`down` in KB/s.
 */
export type Hw = { cpu?: { cores?: number; score?: number }; ram?: number; gpu?: Gpu[]; net?: { up?: number; down?: number } };
/** Free resources of a provider (`node.load.get`, items of `node.load.watch`); `cpu` optional since 0.63 (PLANUNG L7). */
/** Free resources; what a node cannot measure it leaves out (`cpu`, `ram`, `net` optional since 0.63/0.64, PLANUNG L7, L11). */
export type Load = { cpu?: number; ram?: number; net?: number; open: number; max: number; gpu?: number; vram?: number };
/**
 * A requirement under `must` or `should` (13.5): CPU (cores, score, free %), free RAM in MB,
 * GPU (VRAM in MB, score, APIs, free %), bandwidth in KB/s (`up` free, `down` of the
 * connection) and groups.
 */
export type Requirement = {
	cpu?: { cores?: number; score?: number; free?: number };
	ram?: number;
	gpu?: { vram?: number; score?: number; api?: string[]; free?: number };
	net?: { up?: number; down?: number };
	/**
	 * Groups the provider must prove (4e.6, PLANUNG GZ7), always as the AND form: each inner list
	 * means "one of these", all inner lists must hold. The simple form `["a", "b"]` is `[["a", "b"]]`.
	 */
	groups?: string[][];
	/** Keys this version does not know (e.g. from a later version): under `must` never met, under `should` skipped (PLANUNG L8). */
	unknown?: string[];
};
/**
 * Needs of a method (`needs` in `$describe`, 13.5): `must` is a hard limit, `should` a soft
 * one, `important` names the resources that decide the choice (default `["cpu"]`).
 */
export type Needs = { must?: Requirement; should?: Requirement; important?: Resource[] };

/** What the caller knows about a provider. `load` with its age; `hw` holds while the connection does (PLANUNG L1). */
export type Candidate = {
	id: Uint8Array;
	rttMs: number;
	/** Own open calls at this provider (counted by the caller). */
	ownOpen: number;
	load?: Load;
	loadAgeMs?: number;
	hw?: Hw;
	/** Moving average of the duration until `DONE` and the number of measurements (per provider and method). */
	measured?: { ms: number; count: number };
	/** From {@link health}: paused and avoided providers are left out; `probe` takes a single test call. */
	state?: HealthState;
	/**
	 * Groups the provider proves with tokens of a root the caller trusts (4e.6, PLANUNG GZ3–GZ6),
	 * sorted; missing = cannot be checked (connection without `access`). Never what it claims itself.
	 */
	groups?: string[];
};
/** Why a provider is left out; `groups` before `must` (PLANUNG GZ9). */
export type Excluded = { id: Uint8Array; reason: "groups" | "must" | "paused" | "avoid" };
/** A candidate with its tier (0 fits, 1 misses `should`, 2 at its limit `max`), `f`, `d` and `cost`. */
export type Ranked = { candidate: Candidate; tier: number; f: number; d: number; cost: number };

// ---------- reading ----------

type Obj = Record<string, Value>;

function field(v: Value, k: string): Value | undefined {
	if (v instanceof Map) return v.get(k);
	if (v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)) return (v as Obj)[k];
	return undefined;
}

function isObj(v: Value | undefined): boolean {
	return v instanceof Map || (v !== null && v !== undefined && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array));
}

function keys(v: Value): string[] {
	return v instanceof Map ? [...v.keys()].map(String) : Object.keys(v as Obj);
}

function bad(what: string): never {
	throw alligatorError("balance-format", what);
}

/** Checks for a map; keys not in `allowed` are left to the caller (later versions may add some, PLANUNG L8). */
function obj(v: Value | undefined, what: string): Value {
	if (!isObj(v)) bad(`${what}: map expected`);
	return v as Value;
}

function unknownKeys(v: Value, allowed: string[], prefix = ""): string[] {
	return keys(v).filter((k) => !allowed.includes(k)).map((k) => prefix + k);
}

function uint(v: Value | undefined, what: string, max = Number.MAX_SAFE_INTEGER): number {
	const n = typeof v === "bigint" ? Number(v) : v;
	if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > max) bad(`${what}: whole number 0–${max} expected`);
	return n as number;
}

function optUint(v: Value, k: string, what: string, max?: number): number | undefined {
	const x = field(v, k);
	return x === undefined ? undefined : uint(x, `${what}.${k}`, max);
}

function strings(v: Value | undefined, what: string): string[] {
	if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) bad(`${what}: list of text expected`);
	return v as string[];
}

/** Group names as in tokens (SPEC 8.3, PLANUNG GZ1): ASCII letters, digits and `_ . : / -`, 1–128 bytes. */
export const GROUP_NAME = /^[A-Za-z0-9_.:\/-]{1,128}$/;
/** Limits of `groups` in a requirement (PLANUNG GZ7). */
export const MAX_GROUPS = 16;
/** At most this many inner lists in `groups` (the AND form). */
export const MAX_GROUP_LISTS = 8;

function groupList(v: Value, what: string): string[] {
	if (!Array.isArray(v) || v.length === 0 || v.length > MAX_GROUPS) bad(`${what}: 1–${MAX_GROUPS} group names expected`);
	const out: string[] = [];
	for (const x of v as Value[]) {
		if (typeof x !== "string" || !GROUP_NAME.test(x)) bad(`${what}: group name expected (ASCII letters, digits, _ . : / -, 1–128 bytes)`);
		if (!out.includes(x)) out.push(x);
	}
	return out;
}

/**
 * Reads `groups` of a requirement (PLANUNG GZ7): a list of names ("one of") or a list of such
 * lists (each "one of", all must hold); returned always as the list of lists.
 */
export function parseGroups(v: Value, what: string): string[][] {
	if (!Array.isArray(v) || v.length === 0) bad(`${what}: list of group names or of lists expected`);
	const list = v as Value[];
	if (list.every((x) => typeof x === "string")) return [groupList(list, what)];
	if (!list.every((x) => Array.isArray(x))) bad(`${what}: names and lists mixed`);
	if (list.length > MAX_GROUP_LISTS) bad(`${what}: at most ${MAX_GROUP_LISTS} lists`);
	const out = list.map((x) => groupList(x, what));
	if (out.reduce((n, l) => n + (l as string[]).length, 0) > MAX_GROUPS) bad(`${what}: at most ${MAX_GROUPS} group names in all`);
	return out;
}

/** Reads `hw` (13.5); scores must be powers of two times 25. */
export function parseHw(v: Value): Hw {
	obj(v, "hw");
	const out: Hw = {};
	const cpu = field(v, "cpu");
	if (cpu !== undefined) {
		obj(cpu, "hw.cpu");
		out.cpu = {};
		const cores = optUint(cpu, "cores", "hw.cpu");
		const score = optUint(cpu, "score", "hw.cpu");
		if (cores !== undefined) out.cpu.cores = cores;
		if (score !== undefined) out.cpu.score = checkScore(score, "hw.cpu.score");
	}
	const ram = field(v, "ram");
	if (ram !== undefined) out.ram = uint(ram, "hw.ram");
	const gpu = field(v, "gpu");
	if (gpu !== undefined) {
		if (!Array.isArray(gpu)) bad("hw.gpu: list expected");
		out.gpu = gpu.map((g, i) => {
			obj(g, `hw.gpu[${i}]`);
			return { vram: uint(field(g, "vram"), `hw.gpu[${i}].vram`), score: checkScore(uint(field(g, "score"), `hw.gpu[${i}].score`), `hw.gpu[${i}].score`), api: strings(field(g, "api"), `hw.gpu[${i}].api`) };
		});
	}
	const net = field(v, "net");
	if (net !== undefined) {
		obj(net, "hw.net");
		out.net = { up: uint(field(net, "up"), "hw.net.up"), down: uint(field(net, "down"), "hw.net.down") };
	}
	return out;
}

function checkScore(n: number, what: string): number {
	let x = n / 25;
	if (!Number.isInteger(x) || x < 1) bad(`${what}: power of two times 25 expected`);
	while (x % 2 === 0) x /= 2;
	if (x !== 1) bad(`${what}: power of two times 25 expected`);
	return n;
}

/** `hw` as a value for `node.load.*` and `admin.config.get` (only the fields that are given). */
export function hwValue(h: Hw): Value {
	const m: { [k: string]: Value } = {};
	if (h.cpu) {
		const c: { [k: string]: Value } = {};
		if (h.cpu.cores !== undefined) c.cores = h.cpu.cores;
		if (h.cpu.score !== undefined) c.score = h.cpu.score;
		m.cpu = c;
	}
	if (h.ram !== undefined) m.ram = h.ram;
	if (h.gpu) m.gpu = h.gpu.map((g) => ({ vram: g.vram, score: g.score, api: [...g.api] }));
	if (h.net) m.net = { up: h.net.up ?? 0, down: h.net.down ?? 0 };
	return m;
}

/** `load` as a value, with `hw` if given (13.5). */
export function loadValue(l: Load, hw?: Hw): Value {
	const m: { [k: string]: Value } = {};
	for (const k of ["cpu", "ram", "net", "open", "max", "gpu", "vram"] as const) if (l[k] !== undefined) m[k] = l[k]!;
	if (hw) m.hw = hwValue(hw);
	return m;
}

/** Reads `load` with an optional `hw` (13.5); returns both. */
export function parseLoad(v: Value): { load: Load; hw?: Hw } {
	obj(v, "load");
	const load: Load = { open: uint(field(v, "open"), "load.open"), max: uint(field(v, "max"), "load.max") };
	const ram = optUint(v, "ram", "load");
	const net = optUint(v, "net", "load");
	if (ram !== undefined) load.ram = ram;
	if (net !== undefined) load.net = net;
	const cpu = optUint(v, "cpu", "load", 100);
	const gpu = optUint(v, "gpu", "load", 100);
	const vram = optUint(v, "vram", "load");
	if (cpu !== undefined) load.cpu = cpu;
	if (gpu !== undefined) load.gpu = gpu;
	if (vram !== undefined) load.vram = vram;
	const hw = field(v, "hw");
	return hw === undefined ? { load } : { load, hw: parseHw(hw) };
}

/** Reads a requirement (`must` or `should` of `needs`, or the default of a balancer, GZ10). */
export function parseRequirement(v: Value, what: string): Requirement {
	obj(v, what);
	const out: Requirement = {};
	const unknown = unknownKeys(v, ["cpu", "ram", "gpu", "net", "groups"]);
	const cpu = field(v, "cpu");
	if (cpu !== undefined) {
		obj(cpu, `${what}.cpu`);
		unknown.push(...unknownKeys(cpu, ["cores", "score", "free"], "cpu."));
		out.cpu = {};
		for (const k of ["cores", "score", "free"] as const) {
			const n = optUint(cpu, k, `${what}.cpu`, k === "free" ? 100 : undefined);
			if (n !== undefined) out.cpu[k] = n;
		}
	}
	const ram = field(v, "ram");
	if (ram !== undefined) out.ram = uint(ram, `${what}.ram`);
	const gpu = field(v, "gpu");
	if (gpu !== undefined) {
		obj(gpu, `${what}.gpu`);
		unknown.push(...unknownKeys(gpu, ["vram", "score", "api", "free"], "gpu."));
		out.gpu = {};
		for (const k of ["vram", "score", "free"] as const) {
			const n = optUint(gpu, k, `${what}.gpu`, k === "free" ? 100 : undefined);
			if (n !== undefined) out.gpu[k] = n;
		}
		const api = field(gpu, "api");
		if (api !== undefined) out.gpu.api = strings(api, `${what}.gpu.api`);
	}
	const net = field(v, "net");
	if (net !== undefined) {
		obj(net, `${what}.net`);
		unknown.push(...unknownKeys(net, ["up", "down"], "net."));
		out.net = {};
		for (const k of ["up", "down"] as const) {
			const n = optUint(net, k, `${what}.net`);
			if (n !== undefined) out.net[k] = n;
		}
	}
	const groups = field(v, "groups");
	if (groups !== undefined) out.groups = parseGroups(groups, `${what}.groups`);
	if (unknown.length) out.unknown = unknown.sort();
	return out;
}

/**
 * Reads `needs` from `$describe` (13.5). The form of 0.8, `{cpu, ram, net}` with numbers,
 * means `{"should": {"cpu": {"free": …}, "ram": …, "net": {"up": …}}}`.
 */
export function parseNeeds(v: Value): Needs {
	if (!isObj(v)) bad("needs: map expected");
	const ks = keys(v);
	if (ks.length > 0 && ks.every((k) => k === "cpu" || k === "ram" || k === "net") && ks.every((k) => typeof field(v, k) === "number" || typeof field(v, k) === "bigint")) {
		const should: Requirement = {};
		const cpu = optUint(v, "cpu", "needs", 100);
		const ram = optUint(v, "ram", "needs");
		const net = optUint(v, "net", "needs");
		if (cpu !== undefined) should.cpu = { free: cpu };
		if (ram !== undefined) should.ram = ram;
		if (net !== undefined) should.net = { up: net };
		return { should };
	}
	obj(v, "needs");
	const out: Needs = {};
	const must = field(v, "must");
	const should = field(v, "should");
	const important = field(v, "important");
	if (must !== undefined) out.must = parseRequirement(must, "needs.must");
	if (should !== undefined) out.should = parseRequirement(should, "needs.should");
	if (important !== undefined) {
		const list = strings(important, "needs.important");
		// resources of later versions are skipped (PLANUNG L8)
		const known = list.filter((r) => RESOURCES.includes(r as Resource)) as Resource[];
		if (known.length) out.important = known;
	}
	return out;
}

// ---------- choosing ----------

/** The load report if it is fresh (younger than 30 s), else undefined. */
function fresh(c: Candidate): Load | undefined {
	return c.load && (c.loadAgeMs ?? 0) <= LOAD_STALE_MS ? c.load : undefined;
}

function hasGpu(c: Candidate): boolean {
	return (c.hw?.gpu?.length ?? 0) > 0 || fresh(c)?.gpu !== undefined;
}

/** GPUs that meet the equipment part of a requirement; without `hw.gpu` but with `load.gpu` one GPU of 100 points. */
function fittingGpus(c: Candidate, req: Requirement["gpu"]): Gpu[] {
	const list = c.hw?.gpu?.length ? c.hw.gpu : fresh(c)?.gpu !== undefined ? [{ vram: 0, score: 100, api: [] }] : [];
	const known = (c.hw?.gpu?.length ?? 0) > 0;
	return list.filter((g) =>
		(req?.vram === undefined || (known && g.vram >= req.vram))
		&& (req?.score === undefined || (known && g.score >= req.score))
		&& (req?.api === undefined || (known && req.api.some((a) => g.api.includes(a)))));
}

/**
 * Does the provider meet a requirement? Unknown equipment (`cores`, `score`, `vram`, `api`,
 * `net.down`, PLANUNG L3) counts as not met, unknown free values as met (13.5). Keys of a later
 * version count as not met when `strict` (under `must`), else they are skipped (`should`, L8).
 */
export function meets(c: Candidate, req: Requirement | undefined, strict = true): boolean {
	if (!req) return true;
	if (strict && req.unknown?.length) return false;
	if (!hasGroups(c, req)) return false;
	const load = fresh(c);
	if (req.cpu) {
		if (req.cpu.cores !== undefined && !(c.hw?.cpu?.cores !== undefined && c.hw.cpu.cores >= req.cpu.cores)) return false;
		if (req.cpu.score !== undefined && !(c.hw?.cpu?.score !== undefined && c.hw.cpu.score >= req.cpu.score)) return false;
		if (req.cpu.free !== undefined && load?.cpu !== undefined && load.cpu < req.cpu.free) return false;
	}
	if (req.ram !== undefined && load?.ram !== undefined && load.ram < req.ram) return false;
	if (req.gpu) {
		if (!hasGpu(c) || fittingGpus(c, req.gpu).length === 0) return false;
		if (req.gpu.free !== undefined && load?.gpu !== undefined && load.gpu < req.gpu.free) return false;
	}
	if (req.net) {
		if (req.net.up !== undefined && load?.net !== undefined && load.net < req.net.up) return false;
		if (req.net.down !== undefined && !(c.hw?.net?.down !== undefined && c.hw.net.down >= req.net.down)) return false;
	}
	return true;
}

/**
 * Does the provider prove the groups of a requirement (PLANUNG GZ7)? Each inner list needs one
 * group; without proof (`groups` missing) never, unlike free values.
 */
export function hasGroups(c: Candidate, req: Requirement | undefined): boolean {
	if (!req?.groups) return true;
	const have = c.groups ?? [];
	return req.groups.every((one) => one.some((g) => have.includes(g)));
}

/** The larger of the amounts asked for in `must` and `should`. */
function asked(needs: Needs, pick: (r: Requirement) => number | undefined): number | undefined {
	const xs = [needs.must, needs.should].map((r) => (r ? pick(r) : undefined)).filter((x): x is number => x !== undefined && x > 0);
	return xs.length ? Math.max(...xs) : undefined;
}

/** `power(r)` of 13.5; unknown values count as 50 % (CPU, GPU) or 0.5 (RAM, net; PLANUNG L2). */
export function power(r: Resource, c: Candidate, needs: Needs): number {
	const load = fresh(c);
	switch (r) {
		case "cpu":
			return ((load?.cpu ?? 50) / 100) * ((c.hw?.cpu?.score ?? 100) / 100);
		case "gpu": {
			if (!hasGpu(c)) return 0;
			const gpus = fittingGpus(c, needs.must?.gpu);
			if (gpus.length === 0) return 0;
			const score = Math.max(...gpus.map((g) => g.score));
			return ((load?.gpu ?? 50) / 100) * (score / 100);
		}
		case "ram": {
			if (load?.ram === undefined) return 0.5;
			const want = asked(needs, (q) => q.ram);
			return want === undefined ? load.ram / 8192 : Math.min(1, load.ram / want);
		}
		case "net": {
			if (load?.net === undefined) return 0.5;
			const want = asked(needs, (q) => q.net?.up);
			return want === undefined ? load.net / 10240 : Math.min(1, load.net / want);
		}
	}
}

/** The bottleneck `f` over the resources that decide (default `["cpu"]`). */
export function bottleneck(c: Candidate, needs: Needs): number {
	const important = needs.important?.length ? needs.important : (["cpu"] as Resource[]);
	return Math.min(...important.map((r) => power(r, c, needs)));
}

/**
 * Ranks the providers: left out by pause or `429`, by groups and by `must`; the rest by tier,
 * `cost` and peer ID. `baseline` is the default of the balancer (PLANUNG GZ10): it holds in
 * addition to `needs.must` and no `needs` can replace it.
 */
export function rank(candidates: Candidate[], needs: Needs = {}, baseline?: Requirement): { ranked: Ranked[]; excluded: Excluded[] } {
	const ranked: Ranked[] = [];
	const excluded: Excluded[] = [];
	for (const c of candidates) {
		if (c.state === "paused" || c.state === "avoid") {
			excluded.push({ id: c.id, reason: c.state });
			continue;
		}
		if (!hasGroups(c, needs.must) || !hasGroups(c, baseline)) {
			excluded.push({ id: c.id, reason: "groups" });
			continue;
		}
		if (!meets(c, needs.must) || !meets(c, baseline)) {
			excluded.push({ id: c.id, reason: "must" });
			continue;
		}
		const load = fresh(c);
		const full = load !== undefined && load.open >= load.max;
		const tier = full ? 2 : meets(c, needs.should, false) ? 0 : 1;
		const f = bottleneck(c, needs);
		const d = c.measured && c.measured.count >= MEASURED_FROM ? c.measured.ms : 50 / Math.min(8, Math.max(0.05, f));
		const open = Math.max(c.ownOpen, load?.open ?? 0);
		ranked.push({ candidate: c, tier, f, d, cost: c.rttMs + d * (open + 1) });
	}
	ranked.sort((a, b) => a.tier - b.tier || a.cost - b.cost || compareBytes(a.candidate.id, b.candidate.id));
	excluded.sort((a, b) => compareBytes(a.id, b.id));
	return { ranked, excluded };
}

/**
 * The default choice of 13.5: among the best tier draw two, weighted by `max(0.05, f)`, with the
 * random numbers `u1` and `u2` in [0, 1), and take the one with the smaller `cost` (PLANUNG L5).
 */
export function pickTwo(ranked: Ranked[], u1: number, u2: number): Ranked | undefined {
	if (ranked.length === 0) return undefined;
	const best = ranked.filter((r) => r.tier === ranked[0]!.tier).sort((a, b) => compareBytes(a.candidate.id, b.candidate.id));
	if (best.length === 1) return best[0];
	const draw = (list: Ranked[], u: number): number => {
		const weights = list.map((r) => Math.max(0.05, r.f));
		let at = u * weights.reduce((a, b) => a + b, 0);
		for (let i = 0; i < list.length; i++) {
			at -= weights[i]!;
			if (at < 0) return i;
		}
		return list.length - 1;
	};
	const i = draw(best, u1);
	const first = best[i]!;
	const rest = best.filter((_, k) => k !== i);
	const second = rest[draw(rest, u2)]!;
	return second.cost < first.cost ? second : first;
}

/** Fixed by key (rendezvous hashing): the provider with the largest BLAKE2s-256(key ‖ peer ID). */
export function byKey(ranked: Ranked[], key: string): Ranked | undefined {
	const k = new TextEncoder().encode(key);
	let best: Ranked | undefined;
	let bestScore: Uint8Array | undefined;
	for (const r of ranked) {
		const buf = new Uint8Array(k.length + r.candidate.id.length);
		buf.set(k);
		buf.set(r.candidate.id, k.length);
		const score = blake2s(buf);
		if (!bestScore || compareBytes(score, bestScore) > 0) {
			best = r;
			bestScore = score;
		}
	}
	return best;
}

/** Round robin over the best tier, sorted by peer ID; `turn` counts the calls so far. */
export function roundRobin(ranked: Ranked[], turn: number): Ranked | undefined {
	if (ranked.length === 0) return undefined;
	const best = ranked.filter((r) => r.tier === ranked[0]!.tier).sort((a, b) => compareBytes(a.candidate.id, b.candidate.id));
	return best[turn % best.length];
}

// ---------- failures ----------

/** How a call at a provider ended, as far as the choice is concerned. */
export type Outcome = "ok" | "conn" | "timeout" | "421" | "429" | "404" | "500" | "502" | "503" | "other";
/**
 * State of a provider: `ok`, `paused` after failures, `probe` (a single test call after the
 * pause) or `avoid` after `429`.
 */
export type HealthState = "ok" | "paused" | "probe" | "avoid";
type HealthEntry = { fails: number; pausedUntil?: number; probing?: boolean; avoidUntil?: number };
/** Outcomes of the calls per provider (key: ID in hex), for the pauses after failures. */
export type Health = Map<string, HealthEntry>;

const COUNTS_AS_FAILURE: ReadonlySet<Outcome> = new Set(["conn", "timeout", "500", "502", "503"]);
const hex = (id: Uint8Array) => Array.from(id, (b) => b.toString(16).padStart(2, "0")).join("");

/** Creates an empty record of outcomes. */
export function createHealth(): Health {
	return new Map();
}

/** Notes the end of a call: 3 failures in a row pause for 30 s, a failed test call again; `429` avoids for 5 s. */
export function noteOutcome(h: Health, id: Uint8Array, outcome: Outcome, nowMs: number): void {
	if (outcome === "421") return endProbe(h, id); // not executed, the connection closes: says nothing about the provider ($goaway, PLANUNG VM11)
	const e = h.get(hex(id)) ?? { fails: 0 };
	if (outcome === "429") {
		e.avoidUntil = nowMs + AVOID_429_MS;
	} else if (COUNTS_AS_FAILURE.has(outcome)) {
		e.fails++;
		if (e.probing || e.fails >= FAILS_TO_PAUSE) e.pausedUntil = nowMs + PAUSE_MS;
	} else {
		e.fails = 0;
		e.pausedUntil = undefined;
	}
	e.probing = false;
	h.set(hex(id), e);
}

/** The state of a provider now; `probe` once the pause is over (a single test call). */
export function healthState(h: Health, id: Uint8Array, nowMs: number): HealthState {
	const e = h.get(hex(id));
	if (!e) return "ok";
	if (e.pausedUntil !== undefined) {
		if (nowMs < e.pausedUntil || e.probing) return "paused";
		return "probe";
	}
	if (e.avoidUntil !== undefined && nowMs < e.avoidUntil) return "avoid";
	return "ok";
}

/** Marks that the test call of a provider is on its way (others wait for its outcome). */
export function startProbe(h: Health, id: Uint8Array): void {
	const e = h.get(hex(id));
	if (e) e.probing = true;
}

/**
 * The test call ended without telling anything about the provider (`421`, canceled, or a
 * NOTIFY, which has no answer): the next call is the test call. Without a running one nothing
 * changes.
 */
export function endProbe(h: Health, id: Uint8Array): void {
	const e = h.get(hex(id));
	if (e) e.probing = false;
}

/**
 * May a call that ended like this be repeated at another provider (13.5)? Surely not executed
 * (no connection, `421`, `429`, `404`): yes; otherwise only when idempotent. Streams only before the first `ITEM`.
 */
export function mayRetry(outcome: Outcome, idempotent: boolean, itemSeen = false): boolean {
	if (outcome === "ok" || itemSeen) return false;
	if (outcome === "conn" || outcome === "421" || outcome === "429" || outcome === "404") return true;
	return idempotent;
}

/** Moving average of the durations (weight 0.2 for the new value, PLANUNG L6). */
export function noteDuration(m: { ms: number; count: number } | undefined, ms: number): { ms: number; count: number } {
	return m ? { ms: m.ms + EWMA_WEIGHT * (ms - m.ms), count: m.count + 1 } : { ms, count: 1 };
}
