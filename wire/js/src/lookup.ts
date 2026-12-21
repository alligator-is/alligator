/**
 * Adressen finden (SPEC 2, 7.1, PLANUNG 4.5): der eigene Adress-Record, `$lookup` aus dem
 * Record-Speicher und das Filtern von Adressen beim Veröffentlichen und beim Wählen.
 *
 * - Eigener Record: Adressen aus `announce`, sonst die öffentlichen aus `listen`;
 *   `seq = max(jetzt, letzte + 1)`; neu nach ¾ der `ttl` und wenn sich Adressen ändern.
 * - `$lookup([peer-id])`: den eigenen Record bekommt jeder zugelassene Peer; fremde nur
 *   mit Recht `$lookup`. Ohne gespeicherten Record fragt der Knoten einen direkt
 *   verbundenen Peer nach dessen eigenem Record (ein Hop, nicht weiter).
 * - Gleich wie go/lookup.go und rust/src/lookup.rs, geprüft mit vectors/lookup.json.
 */
import { createAddressRecord, getAddressRecord, putAddressRecord, type AddressBook, type AddressRecord } from "./addrrecord.ts";
import { equalBytes, toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { parsePeerId, type Identity, type PeerId } from "./identity.ts";
import { multiaddrComponents } from "./multiaddr.ts";

/** Standard-ttl des eigenen Records in Sekunden. */
export const OWN_RECORD_TTL_S = 3600;
/** Höchstens so viele Records in einer Antwort von `$lookup` (SPEC 7.1: `[* address-record]`). */
export const MAX_LOOKUP_RECORDS = 16;

/** Art einer Adresse (SPEC 2): wer sie veröffentlichen und wer sie wählen darf. */
export type AddrScope = "public" | "lan" | "loopback" | "unspecified" | "multicast" | "local";

function ip4Scope(a: Uint8Array): AddrScope {
	const [x, y] = [a[0]!, a[1]!];
	if (x === 0) return "unspecified";
	if (x === 127) return "loopback";
	if (x >= 224) return "multicast"; // 224/4 Multicast, 240/4 reserviert, Broadcast
	if (x === 10 || (x === 172 && (y & 0xf0) === 16) || (x === 192 && y === 168) || (x === 169 && y === 254)) return "lan";
	return "public";
}

function ip6Scope(a: Uint8Array): AddrScope {
	const mapped = a.subarray(0, 10).every((b) => b === 0) && a[10] === 0xff && a[11] === 0xff;
	if (mapped) return ip4Scope(a.subarray(12));
	if (a.every((b) => b === 0)) return "unspecified";
	if (a.subarray(0, 15).every((b) => b === 0) && a[15] === 1) return "loopback";
	if (a[0] === 0xff) return "multicast";
	if ((a[0]! & 0xfe) === 0xfc || (a[0] === 0xfe && (a[1]! & 0xc0) === 0x80)) return "lan"; // ULA, Link-local
	return "public";
}

function dnsScope(name: string): AddrScope {
	const n = name.toLowerCase();
	if (n === "localhost" || n.endsWith(".localhost")) return "loopback"; // RFC 6761
	if (n === "local" || n.endsWith(".local")) return "lan"; // mDNS
	return "public";
}

/** Art einer Multiaddr nach ihrem ersten Teil; `unix` ist `local`. */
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

/** Adressen für einen Record über `$lookup` oder pkarr: nur öffentliche (LAN nur über mDNS). */
export const publishableAddrs = (addrs: Uint8Array[]) => addrs.filter((a) => addrScope(a) === "public");

/**
 * Adressen aus fremden Records, die ein Knoten wählen darf: ohne Loopback, unspezifizierte
 * Adressen, Multicast und lokale Pfade (sonst lenkt ein Angreifer ihn auf eigene Dienste).
 */
export const dialableForeignAddrs = (addrs: Uint8Array[]) => addrs.filter((a) => !["loopback", "unspecified", "multicast", "local"].includes(addrScope(a)));

/** Zustand für `$lookup` eines Knotens; geteilt von allen Verbindungen. */
export type Lookup = {
	identity: Identity;
	book: AddressBook;
	/** Adressen des eigenen Records (schon gefiltert bzw. aus `announce`) */
	announce: Uint8Array[];
	ttlS: number;
	/** Mit static-ek im Profil pq (SPEC 2, KANN) */
	withStaticEk: boolean;
	own?: { rec: Uint8Array; seq: number; addrs: Uint8Array[] };
	/** Offene Verbindungen nach Peer-ID (hex), für den einen Hop */
	conns: Map<string, Set<LookupConn>>;
};

/**
 * Was `$lookup` von einer Verbindung braucht: Peer-ID, eine Abfrage beim Peer und ob der
 * Knoten dort schon senden darf (als Responder erst nach der ersten Nachricht, SPEC 4).
 */
export type LookupConn = { peer: PeerId; ask: (peer: PeerId) => Promise<Value>; ready: () => boolean };

export function createLookup(identity: Identity, book: AddressBook, announce: Uint8Array[], opts: { ttlS?: number; withStaticEk?: boolean } = {}): Lookup {
	return { identity, book, announce: [...announce], ttlS: opts.ttlS ?? OWN_RECORD_TTL_S, withStaticEk: opts.withStaticEk ?? false, conns: new Map() };
}

/** Setzt die Adressen des eigenen Records (z. B. nach einer Adressänderung); neu beim nächsten Abruf. */
export function setAnnounce(l: Lookup, addrs: Uint8Array[]): void {
	l.announce = [...addrs];
}

const sameAddrs = (a: Uint8Array[], b: Uint8Array[]) => a.length === b.length && a.every((x, i) => equalBytes(x, b[i]!));

/**
 * Der eigene Record: neu, wenn keiner da ist, sich die Adressen geändert haben oder ¾ der
 * ttl vorbei sind. `seq = max(jetzt, letzte seq + 1)` (SPEC 2), so altert er auch bei
 * zurückgestellter Uhr nicht. Er steht auch im Record-Speicher.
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

/** Prüft die Argumente von `$lookup`: genau eine gültige Peer-ID. */
export function lookupArgs(args: Value[]): PeerId | undefined {
	const p = args[0];
	if (args.length !== 1 || !(p instanceof Uint8Array)) return undefined;
	try {
		return parsePeerId(p);
	} catch {
		return undefined;
	}
}

/** Übernimmt Records aus einer Antwort; liefert den gültigen Record von `peer`, falls dabei. */
export function takeLookupResult(book: AddressBook, peer: PeerId, result: Value, nowMs: number): AddressRecord | undefined {
	if (!Array.isArray(result) || result.length > MAX_LOOKUP_RECORDS) return undefined;
	let found: AddressRecord | undefined;
	for (const r of result) {
		if (!(r instanceof Uint8Array)) continue;
		const { result: res, record } = putAddressRecord(book, r, nowMs);
		if ((res === "ok" || res === "known" || res === "old") && record && equalBytes(record.peerId, peer)) found = getAddressRecord(book, peer, nowMs)?.record;
	}
	return found;
}

/**
 * Antwort auf `$lookup(peer)`: der eigene Record; sonst (nur wenn `mayOthers`) der
 * gespeicherte, und ohne einen solchen der eigene Record eines direkt verbundenen Peers.
 */
export async function lookupAnswer(l: Lookup, peer: PeerId, mayOthers: boolean, nowMs = Date.now()): Promise<Uint8Array[]> {
	if (equalBytes(peer, l.identity.peerId)) return [ownRecord(l, nowMs)];
	if (!mayOthers) return [];
	const known = getAddressRecord(l.book, peer, nowMs);
	if (known) return [known.rec];
	for (const c of l.conns.get(toHex(peer)) ?? []) {
		if (!c.ready()) continue; // Sendesperre des Responders: nicht warten
		try {
			takeLookupResult(l.book, peer, await c.ask(peer), Date.now());
		} catch {
			continue; // nächste Verbindung
		}
		const r = getAddressRecord(l.book, peer, Date.now());
		if (r) return [r.rec];
	}
	return [];
}
