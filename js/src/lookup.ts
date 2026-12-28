/**
 * Finding addresses (SPEC 2, 7.1, PLANUNG 4.5): the own address record, `$lookup` from the
 * record store and filtering of addresses when publishing and when dialing.
 *
 * - Own record: addresses from `announce`, otherwise the public ones from `listen`;
 *   `seq = max(now, last + 1)`; renewed after ¾ of the `ttl` and when addresses change.
 * - `$lookup([peer-id])`: every admitted peer gets the own record; foreign ones only
 *   with the right `$lookup`. For these, even with a stored record, the node asks a directly
 *   connected peer for that peer's own record (one hop, no further).
 * - Same as go/lookup.go and rust/src/lookup.rs, checked with vectors/lookup.json.
 */
import { createAddressRecord, getAddressRecord, putAddressRecord, type AddressBook, type AddressRecord } from "./addrrecord.ts";
import { equalBytes, toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { parsePeerId, type Identity, type PeerId } from "./identity.ts";
import { multiaddrComponents } from "./multiaddr.ts";
import { installRpcParts } from "./rpc.ts";

/** Default ttl of the own record in seconds. */
export const OWN_RECORD_TTL_S = 3600;
/** So long the record of a connected peer counts after it was asked for it (PLANUNG CI33). */
export const LOOKUP_FRESH_MS = 1000;
/** So long `$lookup` waits for a connected peer whose record is already stored. */
export const LOOKUP_ASK_MS = 2000;
/** At most this many records in a response of `$lookup` (SPEC 7.1: `[* address-record]`). */
export const MAX_LOOKUP_RECORDS = 16;

/** Kind of an address (SPEC 2): who may publish it and who may dial it. */
export type AddrScope = "public" | "lan" | "loopback" | "unspecified" | "multicast" | "local";

function ip4Scope(a: Uint8Array): AddrScope {
	const [x, y] = [a[0]!, a[1]!];
	if (x === 0) return "unspecified";
	if (x === 127) return "loopback";
	if (x >= 224) return "multicast"; // 224/4 multicast, 240/4 reserved, broadcast
	if (x === 10 || (x === 172 && (y & 0xf0) === 16) || (x === 192 && y === 168) || (x === 169 && y === 254)) return "lan";
	return "public";
}

function ip6Scope(a: Uint8Array): AddrScope {
	const mapped = a.subarray(0, 10).every((b) => b === 0) && a[10] === 0xff && a[11] === 0xff;
	if (mapped) return ip4Scope(a.subarray(12));
	if (a.every((b) => b === 0)) return "unspecified";
	if (a.subarray(0, 15).every((b) => b === 0) && a[15] === 1) return "loopback";
	if (a[0] === 0xff) return "multicast";
	if ((a[0]! & 0xfe) === 0xfc || (a[0] === 0xfe && (a[1]! & 0xc0) === 0x80)) return "lan"; // ULA, link-local
	return "public";
}

function dnsScope(name: string): AddrScope {
	const n = name.toLowerCase();
	if (n === "localhost" || n.endsWith(".localhost")) return "loopback"; // RFC 6761
	if (n === "local" || n.endsWith(".local")) return "lan"; // mDNS
	return "public";
}

/** Kind of an IP address given as 4 or 16 bytes. */
export function ipScope(ip: Uint8Array): AddrScope {
	return ip.length === 4 ? ip4Scope(ip) : ip6Scope(ip);
}

/** Kind of a multiaddr by its first component; `unix` is `local`. */
export function addrScope(ma: Uint8Array): AddrScope {
	const [h] = multiaddrComponents(ma);
	switch (h?.name) {
		case "ip4":
			return ip4Scope(h.value);
		case "ip6":
			return ip6Scope(h.value);
		case "dns":
		case "dns4":
		case "dns6":
			return dnsScope(new TextDecoder().decode(h.value));
		case "unix":
			return "local";
		default:
			return "public"; // alg-relay
	}
}

/** Addresses for a record via `$lookup` or pkarr: public ones only (LAN only via mDNS). */
export const publishableAddrs = (addrs: Uint8Array[]) => addrs.filter((a) => addrScope(a) === "public");

/**
 * Addresses from foreign records that a node may dial: without loopback, unspecified
 * addresses, multicast and local paths (otherwise an attacker steers it to its own services).
 */
export const dialableForeignAddrs = (addrs: Uint8Array[]) => addrs.filter((a) => !["loopback", "unspecified", "multicast", "local"].includes(addrScope(a)));

/** State for `$lookup` of a node; shared by all connections. */
export type Lookup = {
	identity: Identity;
	book: AddressBook;
	/** Addresses of the own record (already filtered or from `announce`) */
	announce: Uint8Array[];
	ttlS: number;
	/** With static-ek in profile pq (SPEC 2, MAY) */
	withStaticEk: boolean;
	own?: { rec: Uint8Array; seq: number; addrs: Uint8Array[] };
	/** Open connections by peer ID (hex), for the one hop */
	conns: Map<string, Set<LookupConn>>;
};

/**
 * What `$lookup` needs from a connection: peer ID, a query to the peer and whether the
 * node may already send there (as responder only after the first message, SPEC 4).
 */
export type LookupConn = {
	peer: PeerId;
	ask: (peer: PeerId, signal?: AbortSignal) => Promise<Value>;
	ready: () => boolean;
	/** When the last question over it ended (ms). */
	asked?: number;
};

export function createLookup(identity: Identity, book: AddressBook, announce: Uint8Array[], opts: { ttlS?: number; withStaticEk?: boolean } = {}): Lookup {
	return { identity, book, announce: [...announce], ttlS: opts.ttlS ?? OWN_RECORD_TTL_S, withStaticEk: opts.withStaticEk ?? false, conns: new Map() };
}

/** Sets the addresses of the own record (e.g. after an address change); renewed on the next fetch. */
export function setAnnounce(l: Lookup, addrs: Uint8Array[]): void {
	l.announce = [...addrs];
}

const sameAddrs = (a: Uint8Array[], b: Uint8Array[]) => a.length === b.length && a.every((x, i) => equalBytes(x, b[i]!));

/**
 * The own record: renewed if there is none, the addresses have changed or ¾ of the
 * ttl have passed. `seq = max(now, last seq + 1)` (SPEC 2), so it does not age even when
 * the clock is set back. It is also in the record store.
 */
export function ownRecord(l: Lookup, nowMs: number): Uint8Array {
	const o = l.own;
	if (o && sameAddrs(o.addrs, l.announce) && nowMs < o.seq + (l.ttlS * 1000 * 3) / 4) return o.rec;
	const seq = Math.max(nowMs, (o?.seq ?? 0) + 1);
	const rec = createAddressRecord(l.identity, l.announce, l.ttlS, seq, l.withStaticEk);
	l.own = { rec, seq, addrs: [...l.announce] };
	putAddressRecord(l.book, rec, Math.max(nowMs, seq));
	return rec;
}

/**
 * A new own record at once, with a higher `seq` than the last one, also when the addresses are
 * the same (network change, PLANUNG VM14).
 */
export function renewOwnRecord(l: Lookup, nowMs: number): Uint8Array {
	const seq = Math.max(nowMs, (l.own?.seq ?? 0) + 1);
	const rec = createAddressRecord(l.identity, l.announce, l.ttlS, seq, l.withStaticEk);
	l.own = { rec, seq, addrs: [...l.announce] };
	putAddressRecord(l.book, rec, Math.max(nowMs, seq));
	return rec;
}

export function lookupConnOpened(l: Lookup, c: LookupConn): void {
	const k = toHex(c.peer);
	let s = l.conns.get(k);
	if (!s) l.conns.set(k, (s = new Set()));
	s.add(c);
}

export function lookupConnClosed(l: Lookup, c: LookupConn): void {
	const k = toHex(c.peer);
	const s = l.conns.get(k);
	s?.delete(c);
	if (s?.size === 0) l.conns.delete(k);
}

/** Checks the arguments of `$lookup`: exactly one valid peer ID. */
export function lookupArgs(args: Value[]): PeerId | undefined {
	const p = args[0];
	if (args.length !== 1 || !(p instanceof Uint8Array)) return undefined;
	try {
		return parsePeerId(p);
	} catch {
		return undefined;
	}
}

/**
 * Takes the record of `peer` from a response, if it is there and valid. Others in it do not get into the
 * address book: nobody has asked for them, and they could push out all honest ones.
 */
export function takeLookupResult(book: AddressBook, peer: PeerId, result: Value, nowMs: number): AddressRecord | undefined {
	if (!Array.isArray(result) || result.length > MAX_LOOKUP_RECORDS) return undefined;
	let found: AddressRecord | undefined;
	for (const r of result) {
		if (!(r instanceof Uint8Array)) continue;
		const { result: res, record } = putAddressRecord(book, r, nowMs, peer);
		if ((res === "ok" || res === "known" || res === "old") && record) found = getAddressRecord(book, peer, nowMs)?.record;
	}
	return found;
}

/**
 * Answer to `$lookup(peer)`: the own record; otherwise (only if `mayOthers`) that of a directly
 * connected peer, asked anew at most once a second, because its addresses change (e.g. once it has
 * a reservation at this relay); without a connection or an answer the stored one.
 */
export async function lookupAnswer(l: Lookup, peer: PeerId, mayOthers: boolean, nowMs = Date.now()): Promise<Uint8Array[]> {
	if (equalBytes(peer, l.identity.peerId)) return [ownRecord(l, nowMs)];
	if (!mayOthers) return [];
	const known = getAddressRecord(l.book, peer, nowMs);
	// send lock of the responder: do not wait
	const conns = [...(l.conns.get(toHex(peer)) ?? [])].filter((c) => c.ready());
	if (known && conns.every((c) => Math.abs(nowMs - (c.asked ?? 0)) < LOOKUP_FRESH_MS)) return [known.rec];
	const late = known && AbortSignal.timeout(LOOKUP_ASK_MS);
	for (const c of conns) {
		let found: AddressRecord | undefined;
		try {
			found = takeLookupResult(l.book, peer, await c.ask(peer, late), Date.now());
		} catch {
			// next connection
		}
		c.asked = Date.now();
		if (found || late?.aborted) break;
	}
	const r = getAddressRecord(l.book, peer, Date.now());
	return r ? [r.rec] : [];
}

// the call layer answers `$lookup` only through here (WS21)
installRpcParts({ lookup: { lookupAnswer, lookupArgs, lookupConnClosed, lookupConnOpened } });
