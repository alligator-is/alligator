/**
 * What a node of the DHT accepts from the network (SPEC 2.3, PLANUNG DH5, DH16), as functions
 * without network and clock: the time window of requests, the memory of nonces against
 * repetition, and the limits per IP and for own `ping`.
 *
 * Same in Go (`dht_guard.go`) and Rust (`dht_guard.rs`), checked with vectors/dht-guard.json.
 */

/** The time `t` of a request may differ from the own clock by this many seconds. */
export const DHT_TIME_WINDOW_S = 60;
/** At most this many nonces are remembered; beyond, new requests are dropped. */
export const DHT_MAX_NONCES = 100_000;
/** Once half of the nonces are taken, a network (IPv4 address or IPv6 /48) keeps at most this many. */
export const DHT_NONCES_PER_NET = 100;
/** Requests per IP (IPv6 /64) and second. */
export const DHT_REQUESTS_PER_IP = 50;
/** `store` per IP (IPv6 /64) and minute. */
export const DHT_STORES_PER_IP = 30;
/** Own `ping` to candidates and contacts per second, for the whole node. */
export const DHT_PINGS_PER_S = 20;

/** Counts per key in a fixed window, one for all keys. */
type Window = { start: number; counts: Map<string, number> };

/** Limits of `createDhtGuard`; missing ones have their default. */
export type DhtGuardLimits = { requestsPerIp: number; storesPerIp: number; nonces: number; noncesPerNet: number; pings: number };

/** What has come in lately, for `dhtAdmit`, `dhtAdmitStore` and `dhtAdmitPing`. */
export type DhtGuard = DhtGuardLimits & {
	/** Nonces by the time `t` of their request, each with the network it came from: a repeated packet has the same `t`. */
	seen: Map<number, Map<string, string>>;
	/** Number of nonces in `seen`. */
	remembered: number;
	/** The same per network of the source. */
	nets: Map<string, number>;
	/** Second of the last cleaning of `seen`. */
	cleaned: number;
	requests: Window;
	stores: Window;
	pinged: Window;
};

/** Creates the empty memory of a node. */
export function createDhtGuard(limits: Partial<DhtGuardLimits> = {}): DhtGuard {
	const empty = (): Window => ({ start: 0, counts: new Map() });
	return {
		requestsPerIp: DHT_REQUESTS_PER_IP,
		storesPerIp: DHT_STORES_PER_IP,
		nonces: DHT_MAX_NONCES,
		noncesPerNet: DHT_NONCES_PER_NET,
		pings: DHT_PINGS_PER_S,
		...limits,
		seen: new Map(),
		remembered: 0,
		nets: new Map(),
		cleaned: 0,
		requests: empty(),
		stores: empty(),
		pinged: empty(),
	};
}

/** Windows of the requests and `store` per IP. */
const REQUESTS_MS = 1000;
const STORES_MS = 60_000;

const over = (w: Window, lengthMs: number, clockMs: number) => clockMs - w.start >= lengthMs;

/** Counts `key` in the window; false when it had its `max` already. */
function take(w: Window, key: string, max: number, lengthMs: number, clockMs: number): boolean {
	if (over(w, lengthMs, clockMs)) {
		w.start = clockMs;
		w.counts.clear();
	}
	const n = w.counts.get(key) ?? 0;
	if (n >= max) return false;
	w.counts.set(key, n + 1);
	return true;
}

/**
 * Removes the counters per IP that limit nothing any more, because their window is over (13.3).
 * Whoever is limited now stays limited.
 */
export function dhtGuardSweep(g: DhtGuard, clockMs: number): void {
	if (over(g.requests, REQUESTS_MS, clockMs)) g.requests.counts.clear();
	if (over(g.stores, STORES_MS, clockMs)) g.stores.counts.clear();
}

/** Nonces of requests that are outside the window by now cannot come back. */
function clean(g: DhtGuard, nowS: number): void {
	if (nowS === g.cleaned) return;
	g.cleaned = nowS;
	for (const [t, nonces] of g.seen) {
		if (t >= nowS - DHT_TIME_WINDOW_S) continue;
		g.remembered -= nonces.size;
		for (const net of nonces.values()) {
			const n = g.nets.get(net)! - 1;
			if (n > 0) g.nets.set(net, n);
			else g.nets.delete(net);
		}
		g.seen.delete(t);
	}
}

/**
 * Why a request is dropped: `time` outside the window, `replay` this packet was here before,
 * `rate` too many from this IP, `full` no room for its nonce. `ok`: answer it.
 */
export type DhtVerdict = "ok" | "time" | "replay" | "rate" | "full";

/**
 * Decides on a request that has been decrypted and read, before anything expensive. `ip`: key
 * of the source (IPv4 address or IPv6 /64), `net`: that of its network (`dhtNet`), `nonce`: that of
 * its packet as text, `t`: its time. `nowS` is the Unix time, `clockMs` a clock that is never set
 * back. Only an accepted request takes room for its nonce. The second half of the room is for
 * networks that ask little: so a few that ask much do not silence the server for everybody.
 */
export function dhtAdmit(g: DhtGuard, ip: string, net: string, nonce: string, t: number, nowS: number, clockMs: number): DhtVerdict {
	if (Math.abs(nowS - t) > DHT_TIME_WINDOW_S) return "time";
	clean(g, nowS);
	let nonces = g.seen.get(t);
	if (nonces?.has(nonce)) return "replay";
	if (!take(g.requests, ip, g.requestsPerIp, REQUESTS_MS, clockMs)) return "rate";
	const mine = g.nets.get(net) ?? 0;
	if (g.remembered >= g.nonces || (g.remembered * 2 >= g.nonces && mine >= g.noncesPerNet)) return "full";
	if (!nonces) g.seen.set(t, (nonces = new Map()));
	nonces.set(nonce, net);
	g.nets.set(net, mine + 1);
	g.remembered++;
	return "ok";
}

/** May this IP store one more entry in this minute? Otherwise the answer is `full`. */
export const dhtAdmitStore = (g: DhtGuard, ip: string, clockMs: number): boolean => take(g.stores, ip, g.storesPerIp, STORES_MS, clockMs);

/** May the node send one more `ping` in this second? */
export const dhtAdmitPing = (g: DhtGuard, clockMs: number): boolean => take(g.pinged, "", g.pings, 1000, clockMs);
