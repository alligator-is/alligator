/**
 * Searches of a node in the DHT (SPEC 2.4, PLANUNG DH7, DH15, DH16): asks one server after the
 * other for nearer ones, in the order of `dht-search.ts`, and opens the entry of a peer. Same
 * behaviour as go/dht_lookup.go and rust/src/dht_lookup.rs.
 */
import { dhtBlindKey, dhtTarget, openDhtEntry, type DhtEntry } from "./dht-entry.ts";
import { dhtSearchDays } from "./dht-schedule.ts";
import { createDhtSearch, dhtSearchAnswered, dhtSearchDone, dhtSearchFailed, dhtSearchFound, dhtSearchNext, dhtSearchSlow } from "./dht-search.ts";
import { dhtAsk, dhtKept, dhtNodeAt, dhtReach, type DhtService } from "./dht-service.ts";
import { DHT_BUCKET_SIZE, dhtCommonBits, dhtNearest, dhtUsable, type DhtNode } from "./dht-table.ts";
import { dhtPrune, dhtVerified } from "./dht-verify.ts";
import type { PeerId } from "./identity.ts";

/** Own searches at the same time; more wait. */
export const DHT_SEARCHES = 8;
/** Deadline of one search, without the time it waited. */
export const DHT_SEARCH_MS = 10_000;
/** A server that has not answered after this long gives its place in the search to the next one. */
export const DHT_SLOW_MS = 500;

/** Running searches, and who waits for a place. */
export type SearchPlaces = { running: number; waiting: (() => void)[] };

/** Waits for one of `max` places; the result gives it back. Undefined: `signal` came first. */
export async function takeSearchPlace(q: SearchPlaces, max: number, signal?: AbortSignal): Promise<(() => void) | undefined> {
	while (q.running >= max) {
		await new Promise<void>((resolve) => {
			const go = () => {
				signal?.removeEventListener("abort", go);
				q.waiting = q.waiting.filter((x) => x !== go);
				resolve();
			};
			q.waiting.push(go);
			signal?.addEventListener("abort", go, { once: true });
		});
		if (signal?.aborted) {
			if (q.running < max) q.waiting[0]?.(); // the place was perhaps meant for this one
			return undefined;
		}
	}
	q.running++;
	return () => {
		q.running--;
		q.waiting[0]?.();
	};
}

/**
 * One search: the nearest servers to `target` that have answered, up to 8 per path, nearest first. With
 * `take` it asks for the entry of the target and gets every one found. Whether it can be opened is
 * not the server's affair, which sees only the signature. The search goes on to its end, because a
 * nearer server may have a later entry; `signal` ends it early.
 */
export async function dhtFind(s: DhtService, target: Uint8Array, o: { take?: (e: DhtEntry) => void; signal?: AbortSignal } = {}): Promise<DhtNode[]> {
	const free = await takeSearchPlace(s.searches, DHT_SEARCHES, o.signal);
	if (!free) return [];
	dhtPrune(s);
	const bucket = dhtCommonBits(s.table.self, target);
	s.searches.buckets.set(bucket, s.clock());
	const q = createDhtSearch(target, s.table.self, dhtNearest(s.table, target, DHT_BUCKET_SIZE), s.options.paths, s.options.perSubnet);
	const query = { kind: o.take ? ("find_value" as const) : ("find_node" as const), target };
	// with `verify` only the answers of verified servers count
	const ask = async (n: DhtNode) => {
		if (!dhtVerified(s, n.peerId) && !(await dhtReach(s, n))) throw new Error("not verified");
		const a = await dhtAsk(s, n, query, () => dhtVerified(s, n.peerId));
		if ("entry" in a.reply) o.take!(a.reply.entry);
		return a;
	};
	const over = AbortSignal.any([AbortSignal.timeout(DHT_SEARCH_MS), ...(o.signal ? [o.signal] : [])]);
	try {
		return await new Promise<DhtNode[]>((resolve) => {
			let ended = false; // an answer after the end asks nobody any more
			const end = () => {
				ended = true;
				over.removeEventListener("abort", end);
				resolve(dhtSearchFound(q));
			};
			const step = () => {
				if (ended) return;
				if (over.aborted || s.closed || dhtSearchDone(q)) return end();
				for (const n of dhtSearchNext(q)) {
					const slow = setTimeout(() => {
						dhtSearchSlow(q, n);
						step();
					}, DHT_SLOW_MS);
					void ask(n)
						.finally(() => clearTimeout(slow))
						.then(
							(a) => dhtSearchAnswered(q, n, "contacts" in a.reply ? a.reply.contacts.flatMap((c) => dhtUsable(s.table, dhtNodeAt(s, c.peerId, c.ip, c.port, null)) ?? []) : []),
							() => dhtSearchFailed(q, n),
						)
						.then(step);
				}
			};
			over.addEventListener("abort", end);
			step();
		});
	} finally {
		free();
	}
}

/**
 * Looks for the address record of a peer in the DHT, only with its peer ID: under the key of
 * today, in the first hour of a day (UTC) at the same time under that of yesterday. Returns the
 * checked record with the highest `seq`, or null. `found` gets each record at once that is later
 * than those before; whoever needs just one ends the search with `signal`. The caller filters the
 * addresses like foreign ones (SPEC 2).
 */
export async function dhtLookup(s: DhtService, peer: PeerId, o: { found?: (record: Uint8Array) => void; signal?: AbortSignal } = {}): Promise<Uint8Array | null> {
	let best: { record: Uint8Array; seq: number } | undefined;
	let over = false; // an answer that comes after the end changes nothing
	const search = async (day: number) => {
		const target = dhtTarget(dhtBlindKey(s.options.kNet, peer, day));
		const take = (e: DhtEntry): void => {
			const r = openDhtEntry(e, s.options.kNet, peer, day, s.now());
			if ("error" in r) return;
			if (!over && (!best || e.seq > best.seq)) {
				best = { record: r.record, seq: e.seq };
				if (!o.signal?.aborted) o.found?.(r.record);
			}
		};
		const own = dhtKept(s, target); // a server does not ask itself
		if (own) take(own);
		await dhtFind(s, target, { take, ...(o.signal ? { signal: o.signal } : {}) });
	};
	await Promise.all(dhtSearchDays(s.now()).map(search));
	over = true;
	return best?.record ?? null;
}
