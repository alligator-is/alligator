/**
 * `dht.cache` in the node folder (SPEC 2.4, 11.4, PLANUNG DH17): the contacts of the DHT that
 * answered last, so that a node finds the network again after a restart. Same in Go
 * (`dht_cache.go`) and Rust (`dht_cache.rs`), the form checked with vectors/dht-search.json.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { toHex } from "./bytes.ts";
import { decodeValue, encodeValue, isUint } from "./cbor.ts";
import { parsePeerId, type PeerId } from "./identity.ts";

/** Contacts in the file at most. */
export const DHT_CACHE_MAX = 64;
/** Contacts from the table have answered within this time. */
export const DHT_CACHE_FRESH_MS = 86_400_000;
/** A contact stays in the file at most this long after its last answer. */
export const DHT_CACHE_KEEP_MS = 7 * 86_400_000;

/** A contact with the time of its last answer (Unix time in ms). */
export type DhtCached = { peerId: PeerId; ip: Uint8Array; port: number; seen: number };

/**
 * What the file holds next: the contacts of the table that answered in the last 24 h, then those
 * it had before, each peer once, none older than 7 days, the latest first.
 */
export function dhtCacheMerge(table: DhtCached[], before: DhtCached[], nowMs: number): DhtCached[] {
	const out = new Map<string, DhtCached>();
	const take = (list: DhtCached[], keepMs: number) => {
		for (const c of list) {
			const key = toHex(c.peerId);
			// a time ahead of the clock counts as now, so that nothing stays longer
			const seen = Math.min(c.seen, nowMs);
			if (nowMs - seen <= keepMs && !(seen <= (out.get(key)?.seen ?? -1))) out.set(key, { ...c, seen });
		}
	};
	take(table, DHT_CACHE_FRESH_MS);
	take(before, DHT_CACHE_KEEP_MS);
	return [...out]
		.sort(([a, x], [b, y]) => y.seen - x.seen || (a < b ? -1 : 1))
		.slice(0, DHT_CACHE_MAX)
		.map(([, c]) => c);
}

/** `[* [peer-id, ip, port, seen]]` as CBOR. */
export const encodeDhtCache = (list: DhtCached[]): Uint8Array => encodeValue(list.map((c) => [c.peerId, c.ip, c.port, c.seen]));

/** Reads the form of `encodeDhtCache`; throws for anything else. */
export function decodeDhtCache(b: Uint8Array): DhtCached[] {
	const bad = () => new Error("invalid dht.cache");
	const v = decodeValue(b);
	if (!Array.isArray(v)) throw bad();
	return v.map((x) => {
		if (!Array.isArray(x) || x.length !== 4) throw bad();
		const [peer, ip, port, seen] = x;
		if (!(peer instanceof Uint8Array) || !(ip instanceof Uint8Array) || (ip.length !== 4 && ip.length !== 16)) throw bad();
		if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535 || !isUint(seen)) throw bad();
		return { peerId: parsePeerId(peer), ip, port, seen };
	});
}

/** Reads the file; missing or broken = no contacts. */
export function loadDhtCache(file: string, nowMs: number): DhtCached[] {
	try {
		return dhtCacheMerge([], decodeDhtCache(new Uint8Array(readFileSync(file))), nowMs);
	} catch {
		return [];
	}
}

/** Writes the file atomically; without contacts there is none. */
export function saveDhtCache(file: string, list: DhtCached[]): void {
	if (list.length === 0) return rmSync(file, { force: true });
	writeFileSync(file + ".tmp", encodeDhtCache(list), { mode: 0o600 });
	renameSync(file + ".tmp", file);
}
