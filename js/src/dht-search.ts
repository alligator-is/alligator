/**
 * Order and end of a search in the DHT (SPEC 2.4, PLANUNG DH14, DH16) as functions without network,
 * clock and randomness: they keep the lists of the servers a search knows and say whom to ask
 * next. Sending and deadlines belong to the caller (`dht-lookup.ts`).
 *
 * - A search has 1 to 4 paths (`"paths"`). The start contacts go to them in turn, the nearest
 *   first. Each path knows only them and whom its own servers have named, and no server is asked
 *   by two paths: whoever leads one path astray does not reach the others.
 * - In play on a path are always the `DHT_SEARCH_WIDTH` nearest servers that have not failed and
 *   that no other path has asked. Those not asked yet are asked, nearest first, with at most
 *   `DHT_ALPHA` open requests per path.
 * - Of one public /24 (IPv4) or /48 (IPv6) only the `perSubnet` nearest are among them as long as there
 *   are servers from elsewhere, and whoever is from a subnet asked less often comes first. Otherwise
 *   attackers with many IDs near the target, but few networks, would take every place.
 * - A path ends when all servers in play have answered: nobody has named a nearer one. The search
 *   ends with its last path.
 * - A server that takes long gives its place to the next one; its answer still counts.
 * - A path asks each server at most once, under the address it heard first. The same server under
 *   another address counts as another one until it has answered: otherwise a path of attackers
 *   could take an honest server away from the others by naming a wrong address for it.
 *
 * Same in Go (`dht_search.go`) and Rust (`dht_search.rs`), checked with vectors/dht-search.json.
 */
import { equalBytes } from "./bytes.ts";
import { dhtCompareDistance, type DhtNode, dhtSpread, dhtSubnet } from "./dht-table.ts";

/** Open requests of one path (α). */
export const DHT_ALPHA = 3;
/** A path looks for this many nearest servers; so many store an entry too. */
export const DHT_SEARCH_WIDTH = 8;
/** Requests of one search at most, against servers that always name nearer ones; each path has the same share. */
export const DHT_SEARCH_REQUESTS = 100;

type State = "new" | "asked" | "slow" | "answered" | "failed";
type Known = { node: DhtNode; state: State };

/** One path of a search: the servers it knows, nearest first, and how many it has asked. */
export type DhtPath = { servers: Known[]; requests: number };

/** A search: its target, the own node ID, its paths, how many servers of one subnet come first (0: all) and how many requests it may cost (Mainline sets another number). */
export type DhtSearch = { target: Uint8Array; self: Uint8Array; perSubnet: number; maxRequests: number; paths: DhtPath[] };

/** Starts a search with contacts from the table on so many paths. */
export function createDhtSearch(target: Uint8Array, self: Uint8Array, start: DhtNode[], paths = 1, perSubnet = 0): DhtSearch {
	const s: DhtSearch = { target, self, perSubnet, maxRequests: DHT_SEARCH_REQUESTS, paths: Array.from({ length: paths }, () => ({ servers: [], requests: 0 })) };
	const all: DhtPath = { servers: [], requests: 0 };
	add(s, all, start);
	all.servers.forEach((x, i) => s.paths[i % paths]!.servers.push(x));
	return s;
}

const has = (p: DhtPath, id: Uint8Array) => p.servers.find((x) => equalBytes(x.node.id, id));
const same = (a: DhtNode, b: DhtNode) => equalBytes(a.id, b.id) && equalBytes(a.ip, b.ip) && a.port === b.port;

/** Has a path asked this server, at this address or with an answer at another? */
const taken = (s: DhtSearch, n: DhtNode) =>
	s.paths.some((p) => {
		const x = has(p, n.id);
		return x !== undefined && (x.state === "answered" || (x.state !== "new" && same(x.node, n)));
	});

/** Takes named servers into the list of a path, without the node itself, those it knows and those another path has asked. */
function add(s: DhtSearch, p: DhtPath, nodes: DhtNode[]): void {
	for (const node of nodes) {
		if (equalBytes(node.id, s.self) || has(p, node.id) || taken(s, node)) continue;
		const at = p.servers.findIndex((x) => dhtCompareDistance(s.target, node.id, x.node.id) < 0);
		p.servers.splice(at < 0 ? p.servers.length : at, 0, { node, state: "new" });
	}
}

/** The subnet whose servers are limited; undefined: this one counts for itself. */
const subnetOf = (s: DhtSearch, n: DhtNode) => (s.perSubnet > 0 ? dhtSubnet(n.ip) : undefined);

/** The first `DHT_SEARCH_WIDTH` of these servers (nearest first): those beyond `perSubnet` of a subnet come after all others. */
function best(s: DhtSearch, servers: Known[]): Known[] {
	const { first, rest } = dhtSpread(servers, (x) => x.node.ip, s.perSubnet);
	return [...first, ...rest].slice(0, DHT_SEARCH_WIDTH);
}

/** The nearest 8 that count at the moment: a slow server has given its place to the next one. */
const inPlay = (s: DhtSearch, p: DhtPath) => best(s, p.servers.filter((x) => x.state !== "failed" && x.state !== "slow"));
/** The nearest 8 with the slow ones: the search does not end before one of these has answered or failed. */
const awaited = (s: DhtSearch, p: DhtPath) => best(s, p.servers.filter((x) => x.state !== "failed"));

/** The server a path asks next: from the subnet it has asked least often, then the nearest. */
function choose(s: DhtSearch, p: DhtPath): Known | undefined {
	const asked = new Map<string | undefined, number>();
	for (const x of p.servers) if (x.state !== "new") asked.set(subnetOf(s, x.node), (asked.get(subnetOf(s, x.node)) ?? 0) + 1);
	const times = (x: Known) => (subnetOf(s, x.node) === undefined ? 0 : (asked.get(subnetOf(s, x.node)) ?? 0));
	let next: Known | undefined;
	for (const x of inPlay(s, p)) {
		if (x.state !== "new") continue;
		const order = next ? times(x) - times(next) || dhtCompareDistance(s.target, x.node.id, next.node.id) : -1;
		if (order < 0) next = x;
	}
	return next;
}

const openRequests = (p: DhtPath) => p.servers.filter((x) => x.state === "asked").length;
const spent = (s: DhtSearch, p: DhtPath) => p.requests >= Math.floor(s.maxRequests / s.paths.length);

/** Whom to ask now, one per path in turn; they count as asked from here on. */
export function dhtSearchNext(s: DhtSearch): DhtNode[] {
	const out: DhtNode[] = [];
	for (let before = -1; before < out.length; ) {
		before = out.length;
		for (const p of s.paths) {
			if (openRequests(p) >= DHT_ALPHA || spent(s, p)) continue;
			const x = choose(s, p);
			if (!x) continue;
			x.state = "asked";
			p.requests++;
			// from now on it belongs to this path alone
			for (const q of s.paths) if (q !== p) q.servers = q.servers.filter((y) => !same(y.node, x.node));
			out.push(x.node);
		}
	}
	return out;
}

/** The path that waits for the answer of this server, with its place in the list. */
function waiting(s: DhtSearch, node: DhtNode): { p: DhtPath; x: Known } | undefined {
	for (const p of s.paths) {
		const x = p.servers.find((y) => (y.state === "asked" || y.state === "slow") && same(y.node, node));
		if (x) return { p, x };
	}
	return undefined;
}

/**
 * A server that was asked has answered and named others: they are news only for its path. If it
 * has answered another path before, from another address, it counts as failed here.
 */
export function dhtSearchAnswered(s: DhtSearch, node: DhtNode, named: DhtNode[]): void {
	const w = waiting(s, node);
	if (!w) return;
	const others = s.paths.filter((q) => q !== w.p);
	if (others.some((q) => has(q, node.id)?.state === "answered")) {
		w.x.state = "failed";
		return;
	}
	w.x.state = "answered";
	for (const q of others) q.servers = q.servers.filter((y) => y.state !== "new" || !equalBytes(y.node.id, node.id));
	add(s, w.p, named);
}

/**
 * A server has not answered for `DHT_SLOW_MS`: its answer still counts, but the search asks others
 * meanwhile. Otherwise a few invented servers near the target would use up its whole time.
 */
export function dhtSearchSlow(s: DhtSearch, node: DhtNode): void {
	const w = waiting(s, node);
	if (w) w.x.state = "slow";
}

/** A server that was asked has not answered, or not validly. */
export function dhtSearchFailed(s: DhtSearch, node: DhtNode): void {
	const w = waiting(s, node);
	if (w) w.x.state = "failed";
}

/** Is the search over? An open request to a server that is no longer in play does not count. */
export function dhtSearchDone(s: DhtSearch): boolean {
	return s.paths.every((p) => {
		const slow = (x: Known) => x.state === "slow";
		if (spent(s, p) && openRequests(p) === 0 && !p.servers.some(slow)) return true;
		return inPlay(s, p).every((x) => x.state === "answered") && !awaited(s, p).some(slow);
	});
}

/**
 * The servers that have answered, of each path the 8 nearest (with the same rule for subnets);
 * nearest first. All of them store an entry: with the 8 nearest over all paths, a path of attackers
 * could take every place.
 */
export function dhtSearchFound(s: DhtSearch): DhtNode[] {
	return s.paths
		.flatMap((p) => best(s, p.servers.filter((x) => x.state === "answered")))
		.map((x) => x.node)
		.sort((a, b) => dhtCompareDistance(s.target, a.id, b.id));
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
