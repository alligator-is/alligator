/**
 * Distributed calls (SPEC 12.5, PLANUNG 65 step 4e.3): the caller names a method instead of a
 * peer, and a balancer picks one of the providers with the selection from balance.ts.
 *
 *   const b = createBalancer({ conns: () => myConns });
 *   const png = await balancedCall(b, "image.render", [scene], { needs: { important: ["gpu"] } });
 *   for await (const x of balancedSource(b, "search", [q])) …
 *
 * Direct calls stay the normal case (api.ts); distributing happens only through these
 * functions. Providers: the connected peers whose manifest has the method with the right
 * kind, plus a list of the application (dialed when needed); with `only` just that list
 * (PLANUNG L17). Per provider the balancer follows `node.load.watch` (if offered), measures
 * the round trip with one `$describe`, counts its own open calls and the duration until
 * `DONE`; pauses after failures and retries at another provider as 12.5 allows.
 *
 * Load values stay in memory only while they hold (30 s) and are never logged (13.2).
 * Same in Go (`distribute.go`) and Rust (`distribute.rs`).
 */
import {
	type Candidate,
	createHealth,
	type Health,
	healthState,
	type HealthState,
	type Hw,
	type Load,
	LOAD_STALE_MS,
	MAX_RETRIES,
	mayRetry,
	type Needs,
	noteDuration,
	noteOutcome,
	type Outcome,
	parseLoad,
	parseNeeds,
	pickTwo,
	rank,
	type Ranked,
	type Requirement,
	byKey,
	roundRobin,
	startProbe,
	endProbe,
	type Excluded,
} from "./balance.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { peerGroups } from "./authorizer.ts";
import { alligatorError } from "./errors.ts";
import type { PeerId } from "./identity.ts";
import { findMethod, KIND } from "./manifest.ts";
import { compareBytes } from "./pool.ts";
import {
	callError,
	CODE,
	closeRpc,
	describe,
	GOAWAY,
	goawayRpc,
	invoke,
	isCallError,
	notifyId,
	openStream,
	remoteManifest,
	type RpcConn,
	type Stream,
	streamCancel,
	streamCloseSend,
	streamEnded,
	streamRecv,
	streamResult,
	streamSend,
} from "./rpc.ts";
import type { DuplexCall, SourceCall } from "./api.ts";

/** How long the first call waits for the first report of a new provider (PLANUNG L18). */
export const FIRST_REPORT_WAIT_MS = 1000;

/**
 * Options of `createBalancer`: where the providers come from, the application's default
 * requirement and the roots trusted for groups.
 */
export type BalancerOptions = {
	/** The open connections to consider (e.g. those of the node or a pool). */
	conns?: () => RpcConn[];
	/** Providers configured by the application; dialed with `dial` when not connected. */
	providers?: PeerId[];
	dial?: (peer: PeerId) => Promise<RpcConn>;
	/** The connections from `dial` belong to somebody else, e.g. a running node: `closeBalancer` leaves them open. */
	shared?: boolean;
	/** Only the configured `providers`, no other connected peers (PLANUNG L17). */
	only?: boolean;
	/** Follow `node.load.watch` of the providers; default on. */
	watch?: boolean;
	/**
	 * Default of the application (PLANUNG GZ10), e.g. `{ groups: [["zone:ch", "zone:eu"]] }`:
	 * holds in addition to `must` of each call and cannot be replaced by `needs`.
	 */
	must?: Requirement;
	/**
	 * Roots whose tokens may confirm groups of providers (PLANUNG GZ6); can only narrow down
	 * `trustGroupsFrom` of the node (intersection). Missing = all roots the node allows; empty
	 * list = no root confirms groups.
	 */
	trustGroupsFrom?: Uint8Array[];
	/** For tests: clock in ms and random numbers in [0, 1). */
	now?: () => number;
	random?: () => number;
};

/**
 * How a provider is chosen: `cost` (two weighted draws, the default), `roundRobin` over the
 * best tier, or `key` (always the same provider for the same key, rendezvous).
 */
export type BalanceMode = "cost" | "roundRobin" | "key";
/**
 * Options of one distributed call: cancellation, needs, mode, key, idempotence and a callback
 * for each chosen provider.
 */
export type BalanceOptions = {
	signal?: AbortSignal;
	/** Overrides the method's `needs` from `$describe` key by key (`must`, `should`, `important`). */
	needs?: Needs;
	/** Default `cost` (two weighted draws); `roundRobin`; `key` needs `key`. */
	mode?: BalanceMode;
	key?: string;
	/** Overrides `idempotent` from `$describe`: may a failed call run again elsewhere? */
	idempotent?: boolean;
	/** Called with each chosen provider before the attempt; on success the last one answered. */
	onChoose?: (peer: PeerId) => void;
};

/** What a connection tells about its provider: shared by all balancers (one watch per connection). */
type ProviderInfo = {
	load?: Load;
	loadAt?: number;
	hw?: Hw;
	rttMs?: number;
	description?: Value;
	/** The watch stream is open (it is one of the own open calls, not counted for the choice). */
	watching?: boolean;
	ready: Promise<void>;
};

/**
 * A balancer: distributes calls to a method over its providers and keeps per provider the
 * pauses after failures, the measured durations and the connections it dialed itself.
 */
export type Balancer = {
	conns: () => RpcConn[];
	providers: PeerId[];
	dial?: (peer: PeerId) => Promise<RpcConn>;
	shared: boolean;
	only: boolean;
	watch: boolean;
	must?: Requirement;
	trustGroupsFrom?: Uint8Array[];
	now: () => number;
	random: () => number;
	health: Health;
	/** Moving average of the duration per provider and method (key: peer hex + "/" + method). */
	measured: Map<string, { ms: number; count: number }>;
	/** Calls so far per method, for `roundRobin`. */
	turns: Map<string, number>;
	/** Connections the balancer dialed itself (closed with it, unless `shared`). */
	dialed: Map<string, RpcConn>;
	/** Those still being set up, and since when. */
	dialing: Map<string, { since: number; conn: Promise<RpcConn | undefined> }>;
	closed: boolean;
};

const infos = new WeakMap<RpcConn, ProviderInfo>();

/**
 * Creates a balancer. Defaults: no connections and no configured providers, `watch` on,
 * `only` off.
 */
export function createBalancer(opts: BalancerOptions = {}): Balancer {
	return {
		conns: opts.conns ?? (() => []),
		providers: opts.providers ?? [],
		dial: opts.dial,
		shared: opts.shared ?? false,
		only: opts.only ?? false,
		watch: opts.watch ?? true,
		...(opts.must ? { must: opts.must } : {}),
		...(opts.trustGroupsFrom ? { trustGroupsFrom: opts.trustGroupsFrom.map((r) => r.slice()) } : {}),
		now: opts.now ?? (() => performance.now()),
		random: opts.random ?? Math.random,
		health: createHealth(),
		measured: new Map(),
		turns: new Map(),
		dialed: new Map(),
		dialing: new Map(),
		closed: false,
	};
}

/** How long `closeBalancer` waits for open calls on its own connections (PLANUNG VM13). */
export const CLOSE_BALANCER_WAIT_MS = 2000;

/**
 * Closes the connections the balancer dialed itself, gently (PLANUNG VM13): `$goaway`, at
 * most 2 s for the open calls, then the graceful close (6.6). The others stay with the
 * application. Resolves when all are closed.
 */
export async function closeBalancer(b: Balancer): Promise<void> {
	b.closed = true;
	const own = b.shared ? [] : [...b.dialed.values()];
	b.dialed.clear();
	await Promise.all(own.map((c) => goawayRpc(c, GOAWAY.end, { maxWaitMs: CLOSE_BALANCER_WAIT_MS })));
}

/** State of a provider in this balancer: `ok`, `paused`, `probe` or `avoid` (e.g. for tools). */
export function providerState(b: Balancer, peer: PeerId): HealthState {
	return healthState(b.health, peer, b.now());
}

/** How a failed call ended, as far as the choice is concerned (12.5). */
export function outcomeOf(e: unknown): Outcome {
	if (isCallError(e)) {
		switch (e.callCode) {
			case 421:
				return "421";
			case 429:
				return "429";
			case 404:
				return "404";
			case 500:
				return "500";
			case 502:
				return "conn";
			case 503:
				return "503";
			case 504:
				return "timeout";
			default:
				return "other";
		}
	}
	return "conn";
}

const usable = (c: RpcConn) => !c.closed && !c.draining && c.peer !== undefined;
const abortReason = (signal?: AbortSignal) => signal?.reason ?? alligatorError("aborted", "aborted");

/** Starts what the balancer learns once per connection: round trip, description, load reports. */
function info(b: Balancer, c: RpcConn, hasWatch: boolean): ProviderInfo {
	let i = infos.get(c);
	if (i) return i;
	const fresh: ProviderInfo = { ready: Promise.resolve() };
	const started = b.now();
	const described = describe(c).then(
		(d) => {
			fresh.rttMs = b.now() - started;
			fresh.description = d;
		},
		() => {},
	);
	let first: Promise<void> = Promise.resolve();
	if (b.watch && hasWatch) {
		first = new Promise((resolve) => {
			void follow(c, fresh, b.now, resolve);
		});
	}
	// The groups of the provider come from the tokens of its HELLO (PLANUNG GZ3): wait for them too.
	const tokens = (c.helloTokens ?? Promise.resolve()).catch(() => {});
	fresh.ready = Promise.all([described, first, tokens]).then(() => {});
	infos.set(c, fresh);
	return fresh;
}

/** Follows `node.load.watch` until the connection or the stream ends. */
async function follow(c: RpcConn, i: ProviderInfo, now: () => number, firstSeen: () => void): Promise<void> {
	try {
		const m = findMethod(await remoteManifest(c), "node.load.watch");
		if (!m || m.kind !== KIND.output) return;
		const s = await openStream(c, m.id, KIND.output, []);
		i.watching = true;
		for (;;) {
			const r = await streamRecv(s);
			if (r.done) break;
			try {
				const { load, hw } = parseLoad(r.value);
				i.load = load;
				i.loadAt = now();
				if (hw) i.hw = hw;
			} catch {
				// a malformed report counts as no report
			}
			firstSeen();
		}
	} catch {
		// no rights (403), a second watch (429) or the connection ended: no reports
	} finally {
		i.watching = false;
		i.load = undefined;
		i.loadAt = undefined;
		firstSeen();
	}
}

function waitFor(p: Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const t = setTimeout(done, ms);
		const onAbort = () => {
			clearTimeout(t);
			reject(abortReason(signal));
		};
		function done() {
			clearTimeout(t);
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
		void p.then(done);
	});
}

type Provider = { conn: RpcConn; id: number; info: ProviderInfo };

/** Sets up the connection to a configured provider, once for all calls that wait for it. */
function dialProvider(b: Balancer, peer: PeerId, k: string): { since: number; conn: Promise<RpcConn | undefined> } {
	const running = b.dialing.get(k);
	if (running) return running;
	const conn = b.dial!(peer).then(
		(c) => {
			b.dialing.delete(k);
			if (b.closed) {
				if (!b.shared) closeRpc(c);
				return undefined;
			}
			b.dialed.set(k, c);
			return c;
		},
		() => {
			b.dialing.delete(k);
			noteOutcome(b.health, peer, "conn", b.now());
			return undefined;
		},
	);
	const dialing = { since: performance.now(), conn };
	b.dialing.set(k, dialing);
	return dialing;
}

/**
 * The connections to consider: connected peers (unless `only`) and the configured list. It waits
 * until at least one is there; for the others at most `FIRST_REPORT_WAIT_MS` since they were dialed, so that an
 * instance that is down does not hold up the calls (PLANUNG SA5). They join as soon as they are there.
 */
async function connections(b: Balancer, signal?: AbortSignal): Promise<RpcConn[]> {
	const byPeer = new Map<string, RpcConn>();
	const wanted = new Set(b.providers.map(toHex));
	for (const c of b.conns()) {
		if (!usable(c)) continue;
		const k = toHex(c.peer!);
		if (b.only && !wanted.has(k)) continue;
		if (!byPeer.has(k)) byPeer.set(k, c);
	}
	const now = b.now();
	const open = new Set<Promise<void>>();
	let since = Infinity;
	for (const peer of b.providers) {
		const k = toHex(peer);
		if (byPeer.has(k)) continue;
		const own = b.dialed.get(k);
		if (own && usable(own)) {
			byPeer.set(k, own);
			continue;
		}
		const st = healthState(b.health, peer, now);
		if (!b.dial || st === "paused" || st === "avoid") continue;
		const d = dialProvider(b, peer, k);
		since = Math.min(since, d.since);
		const done: Promise<void> = d.conn.then((c) => {
			open.delete(done);
			if (c && usable(c)) byPeer.set(k, c);
		});
		open.add(done);
	}
	while (open.size > 0) {
		// without any connection it waits for the first, however long that takes
		const left = byPeer.size > 0 ? since + FIRST_REPORT_WAIT_MS - performance.now() : 2 ** 31 - 1;
		if (left <= 0) break;
		await waitFor(Promise.race(open), left, signal);
	}
	return [...byPeer.values()];
}

/** Providers of `name` with the kind `kind`, prepared (first report waited for at most 1 s). */
async function providersOf(b: Balancer, name: string, kind: number, signal?: AbortSignal): Promise<Provider[]> {
	if (b.closed) throw alligatorError("closed", "balancer closed");
	const found = await Promise.all(
		(await connections(b, signal)).map(async (conn): Promise<Provider | undefined> => {
			try {
				const ms = await remoteManifest(conn, signal);
				const m = findMethod(ms, name);
				if (!m || m.kind !== kind) return undefined;
				const w = findMethod(ms, "node.load.watch");
				const i = info(b, conn, w !== undefined && w.kind === KIND.output);
				await waitFor(i.ready, FIRST_REPORT_WAIT_MS, signal);
				return { conn, id: m.id, info: i };
			} catch (e) {
				if (signal?.aborted) throw e;
				return undefined;
			}
		}),
	);
	return found.filter((p): p is Provider => p !== undefined).sort((x, y) => compareBytes(x.conn.peer!, y.conn.peer!));
}

const descOf = (p: Provider, name: string): { [k: string]: Value } | undefined => {
	const d = p.info.description;
	if (d === null || typeof d !== "object" || Array.isArray(d) || d instanceof Uint8Array || d instanceof Map) return undefined;
	const m = (d as { [k: string]: Value })[name];
	if (m === null || typeof m !== "object" || Array.isArray(m) || m instanceof Uint8Array || m instanceof Map) return undefined;
	return m as { [k: string]: Value };
};

/** `needs` from `$describe` (the first provider in peer-ID order that gives one), overridden key by key. */
export function needsFor(described: Value | undefined, override?: Needs): Needs {
	let base: Needs = {};
	if (described !== undefined) {
		try {
			base = parseNeeds(described);
		} catch {
			base = {};
		}
	}
	return { ...base, ...(override ?? {}) };
}

function candidateOf(b: Balancer, p: Provider, name: string, now: number): Candidate {
	const i = p.info;
	const peer = p.conn.peer!;
	const c: Candidate = { id: peer, rttMs: i.rttMs ?? 0, ownOpen: Math.max(0, p.conn.out.size - (i.watching ? 1 : 0)), state: healthState(b.health, peer, now) };
	if (i.load && i.loadAt !== undefined) {
		const age = now - i.loadAt;
		if (age <= LOAD_STALE_MS) {
			c.load = i.load;
			c.loadAgeMs = age;
		} else {
			i.load = undefined; // older than 30 s: not kept (13.2)
			i.loadAt = undefined;
		}
	}
	if (i.hw) c.hw = i.hw;
	const m = b.measured.get(`${toHex(peer)}/${name}`);
	if (m) c.measured = m;
	// Groups only from tokens of trusted roots (PLANUNG GZ3, GZ6); without access unknown (GZ12).
	const access = p.conn.access;
	if (access) c.groups = peerGroups(access.authorizer, peer, new Date(), groupRoots(access.trustGroupsFrom, b.trustGroupsFrom)).groups;
	return c;
}

/** Roots that confirm groups: those of the node, narrowed by the balancer (PLANUNG GZ6). */
export function groupRoots(node: Uint8Array[] | null | undefined, balancer: Uint8Array[] | undefined): Uint8Array[] | undefined {
	if (!node) return balancer;
	if (!balancer) return node;
	const allowed = new Set(balancer.map(toHex));
	return node.filter((r) => allowed.has(toHex(r)));
}

/** The groups as text for a message: inner lists with "or", between them "and". */
function groupsText(groups: string[][]): string {
	return groups.map((one) => one.join(" or ")).join(" and ");
}

/** Ranked providers of a method, e.g. for a tool that shows the candidates (4e.4, 4e.5). */
export async function balancerCandidates(
	b: Balancer,
	name: string,
	kind: number = KIND.call,
	opts: { needs?: Needs; signal?: AbortSignal } = {},
): Promise<{ ranked: Ranked[]; excluded: Excluded[]; needs: Needs }> {
	const ps = await providersOf(b, name, kind, opts.signal);
	const now = b.now();
	const described = ps.map((p) => descOf(p, name)?.needs).find((n) => n !== undefined);
	const needs = needsFor(described, opts.needs);
	return { ...rank(ps.map((p) => candidateOf(b, p, name, now)), needs, b.must), needs };
}

type Choice = { p: Provider; idempotent: boolean };

/** Picks a provider for one attempt; `tried` are left out (retry elsewhere). */
async function choose(b: Balancer, name: string, kind: number, opts: BalanceOptions, tried: Set<string>): Promise<Choice> {
	const ps = (await providersOf(b, name, kind, opts.signal)).filter((p) => !tried.has(toHex(p.conn.peer!)));
	if (ps.length === 0) throw callError(CODE.unreachable, `no provider for ${name}`);
	const now = b.now();
	const descs = ps.map((p) => descOf(p, name));
	const needs = needsFor(descs.map((d) => d?.needs).find((n) => n !== undefined), opts.needs);
	const { ranked, excluded } = rank(ps.map((p) => candidateOf(b, p, name, now)), needs, b.must);
	let r: Ranked | undefined;
	if (opts.mode === "key") {
		if (opts.key === undefined) throw alligatorError("invalid", "mode key needs a key");
		r = byKey(ranked, opts.key);
	} else if (opts.mode === "roundRobin") {
		const turn = b.turns.get(name) ?? 0;
		b.turns.set(name, turn + 1);
		r = roundRobin(ranked, turn);
	} else {
		r = pickTwo(ranked, b.random(), b.random());
	}
	if (!r) {
		// 503 names the groups when they left the providers out (PLANUNG GZ9).
		const groups = [...(needs.must?.groups ?? []), ...(b.must?.groups ?? [])];
		if (ranked.length === 0 && groups.length && excluded.some((x) => x.reason === "groups")) throw callError(CODE.unreachable, `no provider for ${name} proves the groups ${groupsText(groups)}`);
		throw callError(CODE.unreachable, `no provider for ${name} fits`);
	}
	const p = ps.find((x) => compareBytes(x.conn.peer!, r!.candidate.id) === 0)!;
	if (r.candidate.state === "probe") startProbe(b.health, p.conn.peer!);
	opts.onChoose?.(p.conn.peer!);
	const described = descs.map((d) => d?.idempotent).find((v) => typeof v === "boolean");
	return { p, idempotent: opts.idempotent ?? described === true };
}

/** Notes how an attempt ended; a cancellation by the caller's own signal counts for nobody. */
function note(b: Balancer, p: Provider, name: string, started: number | undefined, error: unknown, signal?: AbortSignal): Outcome | undefined {
	if (signal?.aborted) {
		endProbe(b.health, p.conn.peer!);
		return undefined;
	}
	const outcome: Outcome = error === undefined ? "ok" : outcomeOf(error);
	noteOutcome(b.health, p.conn.peer!, outcome, b.now());
	if (outcome === "ok" && started !== undefined) {
		const k = `${toHex(p.conn.peer!)}/${name}`;
		b.measured.set(k, noteDuration(b.measured.get(k), b.now() - started));
	}
	return outcome;
}

/**
 * Runs `attempt` at a chosen provider and retries elsewhere as 12.5 allows: at most twice,
 * only before the first item flowed (`flowed` tells). The duration is measured only for
 * kind 0 (PLANUNG L18).
 */
async function withRetries<T>(
	b: Balancer,
	name: string,
	kind: number,
	opts: BalanceOptions,
	attempt: (p: Provider, flowed: () => void) => Promise<T>,
): Promise<T> {
	const measure = kind === KIND.call;
	const tried = new Set<string>();
	for (let round = 0; ; round++) {
		const { p, idempotent } = await choose(b, name, kind, opts, tried);
		tried.add(toHex(p.conn.peer!));
		const started = b.now();
		let itemSeen = false;
		try {
			const v = await attempt(p, () => {
				itemSeen = true;
			});
			note(b, p, name, measure ? started : undefined, undefined, opts.signal);
			return v;
		} catch (e) {
			const outcome = note(b, p, name, started, e, opts.signal);
			if (outcome === undefined || round >= MAX_RETRIES || !mayRetry(outcome, idempotent, itemSeen)) throw e;
		}
	}
}

/** Simple call (kind 0) at a chosen provider. */
export function balancedCall(b: Balancer, name: string, args: Value[] = [], opts: BalanceOptions = {}): Promise<Value> {
	return withRetries(b, name, KIND.call, opts, (p) => invoke(p.conn, p.id, args, opts.signal));
}

/** NOTIFY (kind 4) to a chosen provider; there is no answer, so nothing is retried (12.5). */
export async function balancedNotify(b: Balancer, name: string, args: Value[] = [], opts: BalanceOptions = {}): Promise<void> {
	const { p } = await choose(b, name, KIND.notify, opts, new Set());
	try {
		await notifyId(p.conn, p.id, args, opts.signal);
		endProbe(b.health, p.conn.peer!); // sent, but without an answer nothing is known
	} catch (e) {
		note(b, p, name, undefined, e, opts.signal);
		throw e;
	}
}

/**
 * Call with input (kind 1) at a chosen provider. Retried elsewhere only while no item has
 * been sent; the first item is held back until then.
 */
export async function balancedSink(
	b: Balancer,
	name: string,
	args: Value[],
	input: Iterable<Value> | AsyncIterable<Value>,
	opts: BalanceOptions = {},
): Promise<Value> {
	const it = Symbol.asyncIterator in input ? (input as AsyncIterable<Value>)[Symbol.asyncIterator]() : (input as Iterable<Value>)[Symbol.iterator]();
	let first: IteratorResult<Value> | undefined;
	return withRetries(b, name, KIND.input, opts, async (p, flowed) => {
		const s = await openStream(p.conn, p.id, KIND.input, args, opts.signal);
		try {
			first ??= await it.next();
			let r = first;
			while (!r.done) {
				if (streamEnded(s)) break;
				await streamSend(s, r.value, opts.signal);
				flowed();
				r = await it.next();
			}
		} catch (e) {
			if (!streamEnded(s)) streamCancel(s);
			throw e;
		}
		if (!streamEnded(s)) streamCloseSend(s);
		return streamResult(s, opts.signal);
	});
}

/** Opens an output stream and waits for its first item or its end (so that a refusal can be retried). */
type Opened = { s: Stream; first?: { done: false; value: Value } | { done: true }; end: (e: unknown) => void };

/**
 * Opens a stream at a chosen provider. With `waitFirst` it waits for the first item or the
 * end, so that a refusal (`429`, `404`, …) right away can still be retried elsewhere.
 */
async function openAt(b: Balancer, name: string, kind: number, args: Value[], opts: BalanceOptions, signal: AbortSignal, waitFirst: boolean): Promise<Opened> {
	let end: (e: unknown) => void = () => {};
	const res = await withRetries(b, name, kind, { ...opts, signal }, async (p) => {
		const s = await openStream(p.conn, p.id, kind, args, signal);
		let first: Opened["first"];
		if (waitFirst) {
			first = await streamRecv(s, signal);
			if (first.done) await streamResult(s, signal); // an ERROR right away throws here
		}
		end = (e: unknown) => void note(b, p, name, undefined, e, signal);
		return { s, first };
	});
	return { ...res, end };
}

/** `.result` of a stream; an error after the start still counts for the provider. */
function resultOf(opened: Promise<Opened>, signal: AbortSignal): Promise<Value> {
	opened.catch(() => {});
	const result = opened.then(async ({ s, end }) => {
		try {
			return await streamResult(s, signal);
		} catch (e) {
			end(e);
			throw e;
		}
	});
	result.catch(() => {});
	return result;
}

function sourceFrom(opened: Promise<Opened>, ac: AbortController, signal: AbortSignal): SourceCall {
	const result = resultOf(opened, signal);
	let used = false;
	return {
		result,
		cancel() {
			ac.abort(alligatorError("aborted", "aborted"));
			opened.then(({ s }) => streamCancel(s), () => {});
		},
		[Symbol.asyncIterator]() {
			if (used) throw alligatorError("invalid", "items can only be read once");
			used = true;
			return (async function* () {
				const { s, first } = await opened;
				if (!first || first.done) return;
				yield first.value;
				for (;;) {
					const r = await streamRecv(s, signal);
					if (r.done) return;
					yield r.value;
				}
			})();
		},
	};
}

/**
 * Call with output (kind 2) at a chosen provider. The stream stays with it (12.5); it is
 * retried elsewhere only if it ends with an error before the first item.
 */
export function balancedSource(b: Balancer, name: string, args: Value[] = [], opts: BalanceOptions = {}): SourceCall {
	const ac = new AbortController();
	const signal = opts.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
	return sourceFrom(openAt(b, name, KIND.output, args, opts, signal, true), ac, signal);
}

/**
 * Call in both directions (kind 3) at a chosen provider. Retried elsewhere only if opening
 * fails (PLANUNG L18); after that the stream stays with the provider.
 */
export function balancedDuplex(b: Balancer, name: string, args: Value[] = [], opts: BalanceOptions = {}): DuplexCall {
	const ac = new AbortController();
	const signal = opts.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
	const opened = openAt(b, name, KIND.duplex, args, opts, signal, false);
	const result = resultOf(opened, signal);
	let used = false;
	return {
		result,
		cancel() {
			ac.abort(alligatorError("aborted", "aborted"));
			opened.then(({ s }) => streamCancel(s), () => {});
		},
		async send(value) {
			await streamSend((await opened).s, value, signal);
		},
		async close() {
			const { s } = await opened;
			if (!streamEnded(s)) streamCloseSend(s);
		},
		[Symbol.asyncIterator]() {
			if (used) throw alligatorError("invalid", "items can only be read once");
			used = true;
			return (async function* () {
				const { s } = await opened;
				for (;;) {
					const r = await streamRecv(s, signal);
					if (r.done) return;
					yield r.value;
				}
			})();
		},
	};
}
