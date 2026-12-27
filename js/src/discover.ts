/**
 * Finding and dialing the addresses of a peer for the connection manager (SPEC 2, 12.1,
 * PLANUNG VM3–VM5, VM15, VM22; step 4f.3).
 *
 * Sources start at once and do not wait for each other: hints of the application, the
 * address book, mDNS (only with `"mdns": {"ask": true}`, quiet for 10 min after a search
 * without answer), pkarr (relays in `pkarr`, 5 s), the Mainline DHT (15 s), `$lookup` at up to 3 connected peers
 * (relays first, then the oldest connections; 5 s). Each source is a function
 * `(peer, signal) → addresses`; what it returns joins the running race at once.
 *
 * The race ("race with supply"): addresses not yet started wait in classes, (0) hints of the
 * application in their order, (1) LAN (also loopback and local paths), (2) other direct
 * ones, (3) over a relay with an open connection to it, (4) over other relays. Within a class
 * IPv6 first, then IPv4 and IPv6 in turn (RFC 8305). Attempt i starts 250 ms after attempt
 * i−1, or at once when none is running; an attempt over a relay starts at the earliest 500 ms
 * after the first direct one. The first complete handshake wins.
 *
 * Same in Go (`discover.go`) and Rust (`discover.rs`).
 */
import { getAddressRecord, type AddressBook } from "./addrrecord.ts";
import { toHex } from "./bytes.ts";
import { alligatorError } from "./errors.ts";
import type { PeerId } from "./identity.ts";
import { addrScope, takeLookupResult } from "./lookup.ts";
import { findMdns } from "./mdns.ts";
import { dialFault, HAPPY_EYEBALLS_MS, multiaddrComponents, relayBase } from "./multiaddr.ts";
import { findPkarr } from "./pkarr-relay.ts";
import type { ProxySetting } from "./proxy.ts";
import { lookupPeer, type RpcConn } from "./rpc.ts";
import { close, tellingError, type SecureConn } from "./secure.ts";

/** A source of addresses (VM4). `more` passes some on at once, before the source is through. */
export type AddrSource = (peer: PeerId, signal: AbortSignal, more: (addrs: Uint8Array[]) => void) => Promise<Uint8Array[]>;

/** Classes of the race (VM5); a smaller one starts first. */
export const DIAL_CLASS = { hint: 0, lan: 1, direct: 2, openRelay: 3, relay: 4 } as const;
/** An attempt over a relay starts at the earliest this long after the first direct one (VM5). */
export const RELAY_AFTER_DIRECT_MS = 500;
/**
 * While the node asks by mDNS and has no direct address yet, the first attempt over a relay waits this
 * long: the answer from the LAN usually comes sooner (PLANUNG 4f.8, finding 11).
 */
export const RELAY_AFTER_MDNS_MS = 100;
/** Deadline of pkarr and `$lookup` per question (VM4). */
export const SOURCE_TIMEOUT_MS = 5_000;
/** Deadline of the search in the own DHT (DH15). */
export const DHT_SOURCE_TIMEOUT_MS = 10_000;
/** Deadline of the search in the Mainline DHT (DH24). */
export const MAINLINE_SOURCE_TIMEOUT_MS = 15_000;
/** After an mDNS search without answer, no further one for the same peer this long (VM22). */
export const MDNS_QUIET_MS = 10 * 60_000;
/** `$lookup` at most at this many connected peers (VM4). */
export const LOOKUP_PEERS = 3;

/** Class of an address (VM5); `openRelay` tells whether a connection to the relay is open. */
export function dialClass(a: Uint8Array, hint: boolean, openRelay: (relay: PeerId) => boolean): number {
	const r = relayBase(a);
	if (r) return openRelay(r.relay) ? DIAL_CLASS.openRelay : DIAL_CLASS.relay;
	if (hint) return DIAL_CLASS.hint;
	return addrScope(a) === "public" ? DIAL_CLASS.direct : DIAL_CLASS.lan;
}

/** Is the address an IPv6 one (`ip6` or `dns6` first)? */
export function addrIsIp6(a: Uint8Array): boolean {
	try {
		const n = multiaddrComponents(a)[0]?.name;
		return n === "ip6" || n === "dns6";
	} catch {
		return false;
	}
}

type QueueClass = { v6: Uint8Array[]; v4: Uint8Array[]; next6: boolean };

/** Addresses not yet started, by class (VM5). */
export type DialQueue = { classes: QueueClass[]; seen: Set<string>; openRelay: (relay: PeerId) => boolean };

/**
 * Creates an empty queue. `openRelay` tells whether a connection to a relay is already open
 * (its addresses then come before other relayed ones); by default none is.
 */
export function createDialQueue(openRelay: (relay: PeerId) => boolean = () => false): DialQueue {
	return { classes: Array.from({ length: 5 }, () => ({ v6: [], v4: [], next6: true })), seen: new Set(), openRelay };
}

/** Adds addresses (hints in their order); duplicates fall away. Returns how many were new. */
export function queueAdd(q: DialQueue, addrs: Uint8Array[], hint: boolean): number {
	let n = 0;
	for (const a of addrs) {
		const k = toHex(a);
		if (q.seen.has(k)) continue;
		q.seen.add(k);
		const cls = dialClass(a, hint, q.openRelay);
		const c = q.classes[cls]!;
		// hints keep their order: one list
		if (cls !== DIAL_CLASS.hint && addrIsIp6(a)) c.v6.push(a);
		else c.v4.push(a);
		n++;
	}
	return n;
}

function pick(q: DialQueue, take: boolean): Uint8Array | undefined {
	for (const c of q.classes) {
		if (c.v6.length === 0 && c.v4.length === 0) continue;
		const six = c.v6.length > 0 && (c.next6 || c.v4.length === 0);
		const list = six ? c.v6 : c.v4;
		if (!take) return list[0];
		c.next6 = !six;
		return list.shift();
	}
	return undefined;
}

/** The address that starts next, without taking it. */
export function queuePeek(q: DialQueue): Uint8Array | undefined {
	return pick(q, false);
}

/** Takes the address that starts next. */
export function queueTake(q: DialQueue): Uint8Array | undefined {
	return pick(q, true);
}

/** Hints of callers that join a running dial: `take` once its race runs, before that `queued`. */
export type DialJoin = { queued: Uint8Array[]; take?: (addrs: Uint8Array[]) => void };

/** Gives the hints of another caller to a dial that runs already. */
export function joinDial(j: DialJoin, hints: Uint8Array[]): void {
	if (j.take) j.take(hints);
	else j.queued.push(...hints);
}

/** Settings of `raceFound`. */
export type FindOptions = {
	/** Hints of the application, not filtered. */
	hints: Uint8Array[];
	/** Hints of callers that join while the race runs. */
	join?: DialJoin;
	/** Further sources, their addresses already filtered. */
	sources: AddrSource[];
	/** One attempt: dialing an address up to the complete handshake. */
	attempt: (addr: Uint8Array, signal: AbortSignal) => Promise<SecureConn>;
	openRelay?: (relay: PeerId) => boolean;
	delayMs?: number;
	relayDelayMs?: number;
	/** Without a direct attempt, one over a relay starts at the earliest this long after the race; default 0. */
	relayHoldMs?: number;
	signal?: AbortSignal;
	/** Reports each started address (tests). */
	onStart?: (addr: Uint8Array) => void;
	/**
	 * A direct attempt that succeeds after a relay path has won (PLANUNG VM6a). With it, the
	 * direct attempts already started run on up to their handshake deadline instead of being
	 * aborted; without it a late winner is closed (SPEC 2).
	 */
	late?: (sc: SecureConn) => void;
};

/**
 * Collects addresses from all sources and dials them in the race with supply (VM3–VM5).
 * Fails with `unreachable` when nothing was found, otherwise with the last error, once all
 * sources have answered and no attempt runs; `signal` aborts.
 */
export function raceFound(peer: PeerId, o: FindOptions): Promise<SecureConn> {
	const delay = o.delayMs ?? HAPPY_EYEBALLS_MS;
	const relayDelay = o.relayDelayMs ?? RELAY_AFTER_DIRECT_MS;
	const ac = new AbortController();
	const onAbort = () => ac.abort();
	if (o.signal?.aborted) ac.abort();
	o.signal?.addEventListener("abort", onAbort, { once: true });
	const q = createDialQueue(o.openRelay);
	// direct attempts may outlive a relay winner (VM6a); the caller's signal still ends them
	const direct = new AbortController();
	let keepDirect = false;
	ac.signal.addEventListener("abort", () => !keepDirect && direct.abort(), { once: true });
	o.signal?.addEventListener("abort", () => direct.abort(), { once: true });
	return new Promise<SecureConn>((resolve, reject) => {
		const held = Date.now() + (o.relayHoldMs ?? 0);
		let running = 0;
		let runningDirect = 0;
		let pending = o.sources.length;
		let lastStart = 0;
		let lastDirect = 0;
		let firstDirect: number | undefined;
		let found = false;
		let done = false;
		let lastErr: unknown;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (relayWon = false) => {
			done = true;
			clearTimeout(timer);
			keepDirect = relayWon && o.late !== undefined;
			ac.abort(); // aborts sources and running attempts (direct ones not after a relay winner)
		};
		const add = (addrs: Uint8Array[], hint: boolean) => {
			// what cannot be dialed is skipped (SPEC 2): it is no attempt and holds up no relay
			const fit = addrs.filter((a) => {
				const fault = dialFault(a);
				if (!fault) return true;
				found = true;
				lastErr ??= fault;
				return false;
			});
			if (queueAdd(q, fit, hint) > 0) found = true;
		};
		const pump = (): void => {
			if (done) return;
			clearTimeout(timer);
			timer = undefined;
			const a = queuePeek(q);
			if (!a) {
				if (running === 0 && pending === 0) {
					finish();
					reject(found ? lastErr : alligatorError("unreachable", "no address known for the peer"));
				}
				return;
			}
			const now = Date.now();
			const relay = relayBase(a) !== undefined;
			// a direct one never waits for one over a relay
			let at = relay ? (running > 0 ? lastStart + delay : now) : runningDirect > 0 ? lastDirect + delay : now;
			if (relay) at = Math.max(at, firstDirect === undefined ? held : firstDirect + relayDelay);
			if (at > now) {
				timer = setTimeout(pump, at - now);
				return;
			}
			queueTake(q);
			running++;
			lastStart = now;
			if (!relay) {
				runningDirect++;
				lastDirect = now;
				firstDirect ??= now;
			}
			o.onStart?.(a);
			o.attempt(a, relay ? ac.signal : direct.signal).then(
				(sc) => {
					running--;
					if (!relay) runningDirect--;
					// a direct one after a relay winner is preferred (VM6a); other late ones close (SPEC 2)
					if (done) return keepDirect && !relay ? o.late!(sc) : close(sc);
					finish(relay);
					resolve(sc);
				},
				(e: unknown) => {
					running--;
					if (!relay) runningDirect--;
					lastErr = tellingError(lastErr, e);
					pump();
				},
			);
			pump(); // schedules the next one
		};
		ac.signal.addEventListener("abort", () => {
			if (done) return;
			finish();
			reject(alligatorError("handshake", "connection setup aborted"));
		});
		add(o.hints, true);
		const more = (addrs: Uint8Array[], hint = false) => {
			if (done) return;
			add(addrs, hint);
			pump();
		};
		if (o.join) {
			add(o.join.queued, true);
			o.join.take = (addrs) => more(addrs, true);
		}
		for (const s of o.sources)
			s(peer, ac.signal, more)
				.then((addrs) => !done && add(addrs, false))
				.catch(() => {})
				.finally(() => {
					pending--;
					pump();
				});
		pump();
	}).finally(() => o.signal?.removeEventListener("abort", onAbort));
}

/** What the sources of a node need (VM4). */
export type SourceDeps = {
	book: AddressBook;
	now: () => number;
	/** Filter for addresses from foreign records (SPEC 2). */
	foreign: (addrs: Uint8Array[]) => Uint8Array[];
	/** mDNS questions, only with `ask` (VM22); `quiet`: peer (hex) → no question until. */
	mdns?: { kNet: () => Uint8Array; quiet: Map<string, number>; to?: { host: string; port: number }; timeoutMs?: number };
	/** pkarr relays with the network keys to look under, in their order; only with `connect.pkarr` and relays in `pkarr`. */
	pkarr?: { relays: string[]; kNets: () => Uint8Array[]; proxy?: ProxySetting };
	/** Search in the Mainline DHT, only with `connect.pkarr` and `"mainline"` on (DH24); `found` gets the addresses of each better entry at once. */
	mainline?: (peer: PeerId, o: { found: (addrs: Uint8Array[]) => void; signal: AbortSignal }) => Promise<unknown>;
	/** Connections for `$lookup`, in their order (relays, then the oldest); only with `connect.lookup`. */
	lookup?: RpcConn[];
	/** Search in the own DHT, only with `"dht"` on (PLANUNG DH15); `found` gets each better record at once. */
	dht?: (peer: PeerId, o: { found: (record: Uint8Array) => void; signal: AbortSignal }) => Promise<unknown>;
};

/** Does a question by mDNS for `peer` go out now? Not for a while after one without answer (VM22). */
export function mdnsAsks(quiet: Map<string, number>, peer: PeerId, now: number): boolean {
	return now >= (quiet.get(toHex(peer)) ?? 0);
}

const within = (signal: AbortSignal, ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);

/** The sources after the hints (VM4): address book, mDNS, pkarr per relay, Mainline DHT, `$lookup` per peer, own DHT. */
export function addrSources(d: SourceDeps): AddrSource[] {
	const sources: AddrSource[] = [async (peer) => d.foreign(getAddressRecord(d.book, peer, d.now())?.record.addrs ?? [])];
	const m = d.mdns;
	if (m)
		sources.push(async (peer, signal, found) => {
			const k = toHex(peer);
			if (!mdnsAsks(m.quiet, peer, d.now())) return []; // asked without answer not long ago
			const r = await findMdns({ kNet: m.kNet(), peer, now: d.now, signal, found, ...(m.to ? { to: m.to } : {}), ...(m.timeoutMs ? { timeoutMs: m.timeoutMs } : {}) });
			if (r.length > 0) m.quiet.delete(k);
			else if (!signal.aborted) m.quiet.set(k, d.now() + MDNS_QUIET_MS);
			return []; // `found` has them already
		});
	for (const relay of d.pkarr?.relays ?? []) {
		const kNets = d.pkarr!.kNets;
		sources.push(async (peer, signal) => d.foreign(await findPkarr(relay, peer, kNets(), d.now(), within(signal, SOURCE_TIMEOUT_MS), d.pkarr!.proxy)));
	}
	const mainline = d.mainline;
	if (mainline)
		sources.push(async (peer, signal, more) => {
			await mainline(peer, { found: (addrs) => more(d.foreign(addrs)), signal: within(signal, MAINLINE_SOURCE_TIMEOUT_MS) });
			return [];
		});
	for (const c of (d.lookup ?? []).slice(0, LOOKUP_PEERS))
		sources.push(async (peer, signal) => {
			const recs = await lookupPeer(c, peer, within(signal, SOURCE_TIMEOUT_MS));
			const r = takeLookupResult(d.book, peer, recs, d.now()); // also into the address book
			return r ? d.foreign(r.addrs) : [];
		});
	const dht = d.dht;
	if (dht)
		sources.push(async (peer, signal, more) => {
			// each better record joins the race: a server may still have the one before the peer moved (PLANUNG KU10)
			const found = (record: Uint8Array) => {
				const r = takeLookupResult(d.book, peer, [record], d.now()); // also into the address book
				if (r) more(d.foreign(r.addrs));
			};
			await dht(peer, { found, signal: within(signal, DHT_SOURCE_TIMEOUT_MS) });
			return [];
		});
	return sources;
}
