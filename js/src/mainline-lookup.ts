/**
 * Searches in the Mainline DHT (SPEC 2.5, PLANUNG DH22–DH24): the order is that of the own DHT
 * (`dht-search.ts`) with one path, other limits and IDs of 20 bytes. Same behaviour as
 * go/mainline_lookup.go and rust/src/mainline_lookup.rs.
 */
import { toHex } from "./bytes.ts";
import { DHT_SLOW_MS, takeSearchPlace } from "./dht-lookup.ts";
import { dhtSearchDays } from "./dht-schedule.ts";
import { createDhtSearch, dhtSearchAnswered, dhtSearchDone, dhtSearchFailed, dhtSearchFound, dhtSearchNext, dhtSearchSlow } from "./dht-search.ts";
import { DHT_BUCKET_SIZE, DHT_PER_SUBNET, dhtNearest, type DhtNode, dhtUsable } from "./dht-table.ts";
import type { PeerId } from "./identity.ts";
import { mainlineKey, mainlineTarget, openMainlineEntry } from "./mainline-entry.ts";
import type { MainlineEntry } from "./mainline-message.ts";
import { mainlineAsk, mainlineNode, mainlineRandomId, type MainlineService } from "./mainline-service.ts";

/** Own searches at the same time; more wait. */
export const MAINLINE_SEARCHES = 4;
/** Deadline of one search, without the time it waited. */
export const MAINLINE_SEARCH_MS = 15_000;
/** Requests of one search at most. */
export const MAINLINE_SEARCH_REQUESTS = 200;

/** What a search has found: the nearest nodes that answered, each with its token for `put`, and the ID they have seen. */
export type MainlineFound = { nodes: { node: DhtNode; token?: Uint8Array }[]; id: Uint8Array };

/**
 * One search for the up to 8 nearest nodes to `target`, nearest first. With `take` it asks for the
 * entry of the target: it gets every one found and says whether it is valid; an invalid one counts
 * as no answer. The search goes on to its end, because another node may have a later entry;
 * `signal` ends it early.
 */
export async function mainlineFind(s: MainlineService, target: Uint8Array, o: { take?: (e: MainlineEntry) => boolean; signal?: AbortSignal } = {}): Promise<MainlineFound> {
	const id = mainlineRandomId();
	const free = await takeSearchPlace(s.searches, MAINLINE_SEARCHES, o.signal);
	if (!free) return { nodes: [], id };
	s.searched = s.clock();
	const q = createDhtSearch(target, s.table.self, dhtNearest(s.table, target, DHT_BUCKET_SIZE), 1, DHT_PER_SUBNET);
	q.maxRequests = MAINLINE_SEARCH_REQUESTS;
	const query = { kind: o.take ? ("get" as const) : ("find_node" as const), target };
	const tokens = new Map<string, Uint8Array>();
	const heard = { answers: 0, failures: 0 };
	const over = AbortSignal.any([AbortSignal.timeout(MAINLINE_SEARCH_MS), ...(o.signal ? [o.signal] : [])]);
	const ask = async (n: DhtNode) => {
		const a = await mainlineAsk(s, n, id, query, over);
		if (a) heard.answers++;
		else heard.failures++;
		if (!a || over.aborted || (a.entry && o.take && !o.take(a.entry))) return dhtSearchFailed(q, n);
		if (a.token) tokens.set(toHex(n.id), a.token);
		dhtSearchAnswered(q, n, a.nodes.flatMap((c) => dhtUsable(s.table, mainlineNode(c.id, c.ip, c.port)) ?? []));
	};
	try {
		await new Promise<void>((resolve) => {
			let ended = false; // an answer after the end asks nobody any more
			const end = () => {
				ended = true;
				over.removeEventListener("abort", end);
				resolve();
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
						.then(step);
				}
			};
			over.addEventListener("abort", end);
			step();
		});
	} finally {
		free();
	}
	// whoever ended the search early has not waited for the answers
	if (heard.answers > 0) s.silent = false;
	else if (heard.failures > 0 && !o.signal?.aborted) s.silent = true;
	return {
		id,
		nodes: dhtSearchFound(q).map((node) => {
			const token = tokens.get(toHex(node.id));
			return { node, ...(token ? { token } : {}) };
		}),
	};
}

/**
 * Looks for the addresses of a peer in the Mainline DHT, only with its peer ID: under the key of
 * today, in the first hour of a day (UTC) at the same time under that of yesterday. Returns those of
 * the entry with the highest `seq`, or null. `found` gets them at once from each entry that is later
 * than those before. The caller filters them like foreign ones (SPEC 2).
 */
export async function mainlineLookup(s: MainlineService, kNet: Uint8Array, peer: PeerId, o: { found?: (addrs: Uint8Array[]) => void; signal?: AbortSignal } = {}): Promise<Uint8Array[] | null> {
	let best: { addrs: Uint8Array[]; seq: number } | undefined;
	let over = false; // an answer that comes after the end changes nothing
	const search = async (day: number) => {
		const mKey = mainlineKey(kNet, peer, day);
		const take = (e: MainlineEntry): boolean => {
			const r = openMainlineEntry(e, mKey, peer, kNet, s.now());
			if ("error" in r) return false;
			if (!over && (!best || e.seq > best.seq)) {
				best = { addrs: r.addrs, seq: e.seq };
				if (!o.signal?.aborted) o.found?.(r.addrs);
			}
			return true;
		};
		await mainlineFind(s, mainlineTarget(mKey), { take, ...(o.signal ? { signal: o.signal } : {}) });
	};
	await Promise.all(dhtSearchDays(s.now()).map(search));
	over = true;
	return best?.addrs ?? null;
}
