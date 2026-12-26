/**
 * Entries that a server of the DHT keeps for others (SPEC 2.2, PLANUNG DH9, DH16): per target
 * the one with the highest `seq`. No network, no clock, no cryptography: the caller passes
 * the time and a function that checks the signature.
 *
 * Same in Go (`dht_store.go`) and Rust (`dht_store.rs`), checked with vectors/dht-table.json.
 */
import { equalBytes, toHex } from "./bytes.ts";
import { dhtCanonicalIp } from "./dht-table.ts";

/** Entries in total. */
export const DHT_MAX_STORED = 10_000;
/** Entries per source: IPv4 address or IPv6 /64. */
export const DHT_MAX_STORED_PER_IP = 256;
/** A server keeps an entry only if at most this many of its contacts are closer to the target. */
export const DHT_MAX_CLOSER = 7;
/** `seq` may be this far ahead of the clock. */
export const DHT_MAX_SEQ_AHEAD_MS = 5 * 60_000;
/** `exp` may be this far ahead of the clock. */
export const DHT_MAX_EXP_AHEAD_MS = 26 * 3_600_000;

/**
 * Result of `dhtStorePut`: `ok` stored, `known` exactly this entry is there already, `old`
 * `seq` not greater than the stored one's, `expired`, `future` `seq` or `exp` too far ahead,
 * `invalid` wrong signature, `far` too many contacts are closer to the target, `full` a
 * limit is reached.
 */
export type DhtStoreResult = "ok" | "known" | "old" | "expired" | "future" | "invalid" | "far" | "full";

/** What a `store` brings: the entry, its fields, where it came from and how near the node is. */
export type DhtPut = {
	target: Uint8Array;
	/** Unix time in ms */
	seq: number;
	/** Unix time in ms, the last moment at which the entry is valid */
	exp: number;
	/** the whole `dht-entry` as bytes */
	entry: Uint8Array;
	/** source IP, 4 or 16 bytes */
	ip: Uint8Array;
	/** contacts closer to the target than the node (`dhtCloserCount`) */
	closer: number;
};

/** A stored entry; `source` is the key of the IP that stored it first. */
export type DhtStored = { seq: number; exp: number; entry: Uint8Array; source: string };

/** Entries per target (hex) and their number per source. */
export type DhtStore = { max: number; perIp: number; entries: Map<string, DhtStored>; sources: Map<string, number> };

/** Creates an empty store. */
export function createDhtStore(max = DHT_MAX_STORED, perIp = DHT_MAX_STORED_PER_IP): DhtStore {
	return { max, perIp, entries: new Map(), sources: new Map() };
}

/** Key for the limit per source: the IPv4 address or the /64 of an IPv6 address, as hex. */
function sourceKey(ip: Uint8Array): string {
	const c = dhtCanonicalIp(ip);
	return toHex(c.length === 16 ? c.subarray(0, 8) : c);
}

/** Key of the network of an IP, for limits that a whole IPv6 prefix shares: the IPv4 address or the /48, as hex. */
export function dhtNet(ip: Uint8Array): string {
	const c = dhtCanonicalIp(ip);
	return toHex(c.length === 16 ? c.subarray(0, 6) : c);
}

/** The network of a source key: the first 6 bytes of a /64. */
const netOf = (source: string) => source.slice(0, 12);

/**
 * Whose entry gives way to a new one from `source` when the store is full: the network with the most
 * entries, if it has at least two more than that of `source`, and of these the one that ends first.
 * So nobody can keep the others out by filling the store. With equal numbers the smaller key counts.
 */
function givesWay(s: DhtStore, source: string): string | undefined {
	const nets = new Map<string, number>();
	for (const [k, n] of s.sources) nets.set(netOf(k), (nets.get(netOf(k)) ?? 0) + n);
	let most: [string, number] = ["", (nets.get(netOf(source)) ?? 0) + 1];
	for (const [k, n] of nets) if (n > most[1] || (n === most[1] && most[0] !== "" && k < most[0])) most = [k, n];
	if (most[0] === "") return undefined;
	let first: [string, number] | undefined;
	for (const [k, e] of s.entries) {
		if (netOf(e.source) !== most[0]) continue;
		if (!first || e.exp < first[1] || (e.exp === first[1] && k < first[0])) first = [k, e.exp];
	}
	return first![0];
}

/** Still valid? An `exp` too far ahead means that the clock has jumped back since. */
const alive = (e: DhtStored, nowMs: number) => nowMs <= e.exp && e.exp <= nowMs + DHT_MAX_EXP_AHEAD_MS;

function drop(s: DhtStore, key: string, e: DhtStored): void {
	s.entries.delete(key);
	const n = (s.sources.get(e.source) ?? 0) - 1;
	if (n > 0) s.sources.set(e.source, n);
	else s.sources.delete(e.source);
}

/** The stored entry; one that is no longer valid drops out here. */
function lookUp(s: DhtStore, key: string, nowMs: number): DhtStored | undefined {
	const e = s.entries.get(key);
	if (!e || alive(e, nowMs)) return e;
	drop(s, key, e);
	return undefined;
}

/**
 * Stores an entry if every rule allows it. `valid` checks signature and form; it is called
 * last and at most once, so that everything cheap is refused before. A higher `seq`
 * replaces the entry also when the store is full; it still counts for its first source. A new one
 * takes the place of another when the store is full (`givesWay`).
 */
export function dhtStorePut(s: DhtStore, p: DhtPut, valid: () => boolean, nowMs: number): DhtStoreResult {
	if (nowMs > p.exp) return "expired";
	if (p.seq > nowMs + DHT_MAX_SEQ_AHEAD_MS || p.exp > nowMs + DHT_MAX_EXP_AHEAD_MS) return "future";
	if (p.closer > DHT_MAX_CLOSER) return "far";
	const key = toHex(p.target);
	const old = lookUp(s, key, nowMs);
	const source = old?.source ?? sourceKey(p.ip);
	if (old) {
		if (equalBytes(old.entry, p.entry)) return "known";
		if (p.seq <= old.seq) return "old";
	} else if ((s.sources.get(source) ?? 0) >= s.perIp) return "full";
	const loser = !old && s.entries.size >= s.max ? givesWay(s, source) : undefined;
	if (!old && s.entries.size >= s.max && loser === undefined) return "full";
	if (!valid()) return "invalid";
	if (loser !== undefined) drop(s, loser, s.entries.get(loser)!);
	if (!old) s.sources.set(source, (s.sources.get(source) ?? 0) + 1);
	s.entries.set(key, { seq: p.seq, exp: p.exp, entry: p.entry.slice(), source });
	return "ok";
}

/** The entry for a target as long as it is valid. */
export function dhtStoreGet(s: DhtStore, target: Uint8Array, nowMs: number): Uint8Array | undefined {
	return lookUp(s, toHex(target), nowMs)?.entry;
}

/** Drops everything that is no longer valid (once a minute); returns how many entries that were. */
export function dhtStoreSweep(s: DhtStore, nowMs: number): number {
	const before = s.entries.size;
	for (const [key, e] of s.entries) if (!alive(e, nowMs)) drop(s, key, e);
	return before - s.entries.size;
}
