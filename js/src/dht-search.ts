/**
 * Order and end of a search in the DHT (SPEC 2.4, PLANUNG DH16) as functions without network,
 * clock and randomness: they keep the list of the servers a search knows and say whom to ask
 * next. Sending and deadlines belong to the caller (`dht-lookup.ts`).
 *
 * - In play are always the `DHT_SEARCH_WIDTH` nearest servers that have not failed. Those not
 *   asked yet are asked, nearest first, with at most `DHT_ALPHA` open requests.
 * - The search ends when all servers in play have answered: nobody has named a nearer one.
 * - Each server is asked at most once, under the address the search heard first.
 *
 * Same in Go (`dht_search.go`) and Rust (`dht_search.rs`), checked with vectors/dht-search.json.
 */
import { equalBytes } from "./bytes.ts";
import { dhtCompareDistance, type DhtNode } from "./dht-table.ts";

/** Open requests of one search (α). */
export const DHT_ALPHA = 3;
/** A search looks for this many nearest servers; so many store an entry too. */
export const DHT_SEARCH_WIDTH = 8;
/** Requests of one search at most, against servers that always name nearer ones. */
export const DHT_SEARCH_REQUESTS = 100;

type State = "new" | "asked" | "answered" | "failed";

/** A search: its target, the own node ID, and the known servers, nearest first. */
export type DhtSearch = { target: Uint8Array; self: Uint8Array; servers: { node: DhtNode; state: State }[]; requests: number };

/** Starts a search with contacts from the table. */
export function createDhtSearch(target: Uint8Array, self: Uint8Array, start: DhtNode[]): DhtSearch {
	const s: DhtSearch = { target, self, servers: [], requests: 0 };
	add(s, start);
	return s;
}

/** Takes named servers into the list, without the node itself and those already known. */
function add(s: DhtSearch, nodes: DhtNode[]): void {
	for (const node of nodes) {
		if (equalBytes(node.id, s.self) || s.servers.some((x) => equalBytes(x.node.id, node.id))) continue;
		const at = s.servers.findIndex((x) => dhtCompareDistance(s.target, node.id, x.node.id) < 0);
		s.servers.splice(at < 0 ? s.servers.length : at, 0, { node, state: "new" });
	}
}

const inPlay = (s: DhtSearch) => s.servers.filter((x) => x.state !== "failed").slice(0, DHT_SEARCH_WIDTH);
const openRequests = (s: DhtSearch) => s.servers.filter((x) => x.state === "asked").length;

/** Whom to ask now; they count as asked from here on. */
export function dhtSearchNext(s: DhtSearch): DhtNode[] {
	const free = Math.min(DHT_ALPHA - openRequests(s), DHT_SEARCH_REQUESTS - s.requests);
	const next = inPlay(s)
		.filter((x) => x.state === "new")
		.slice(0, Math.max(free, 0));
	for (const x of next) x.state = "asked";
	s.requests += next.length;
	return next.map((x) => x.node);
}

/** A server that was asked has answered and named others. */
export function dhtSearchAnswered(s: DhtSearch, id: Uint8Array, named: DhtNode[]): void {
	const x = s.servers.find((y) => equalBytes(y.node.id, id));
	if (x?.state !== "asked") return;
	x.state = "answered";
	add(s, named);
}

/** A server that was asked has not answered, or not validly. */
export function dhtSearchFailed(s: DhtSearch, id: Uint8Array): void {
	const x = s.servers.find((y) => equalBytes(y.node.id, id));
	if (x?.state === "asked") x.state = "failed";
}

/** Is the search over? An open request to a server that is no longer in play does not count. */
export function dhtSearchDone(s: DhtSearch): boolean {
	if (inPlay(s).every((x) => x.state === "answered")) return true;
	return s.requests >= DHT_SEARCH_REQUESTS && openRequests(s) === 0;
}

/** The nearest servers that have answered, nearest first. */
export function dhtSearchFound(s: DhtSearch): DhtNode[] {
	return s.servers
		.filter((x) => x.state === "answered")
		.slice(0, DHT_SEARCH_WIDTH)
		.map((x) => x.node);
}

/** A target in the range of a bucket: `bucket` bits like the own ID, the next one different, the rest from `random`. */
export function dhtBucketTarget(self: Uint8Array, bucket: number, random: Uint8Array): Uint8Array {
	return self.map((own, i) => {
		const same = Math.min(Math.max(bucket - i * 8, 0), 8); // leading bits of this byte that stay
		if (same === 8) return own;
		const mask = 0xff >> same;
		const mixed = (own & ~mask & 0xff) | (random[i]! & mask);
		if (bucket < i * 8) return mixed;
		const bit = 0x80 >> same;
		return (mixed & ~bit & 0xff) | (~own & bit);
	});
}
