/**
 * Ticket (SPEC 2): `"alg1" ‖ base32(CBOR [peer-id, [* multiaddr], ? static-ek])` zum Teilen
 * über Text, Config oder QR-Code. Gleiches Verhalten wie go/ticket.go und rust/src/ticket.rs
 * (vectors/ticket.json).
 */
import { MAX_RECORD_ADDRS, MAX_RECORD_LEN, STATIC_EK_OVERHEAD } from "./addrrecord.ts";
import { base32Decode, base32Encode, equalBytes } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { wireError } from "./errors.ts";
import { parsePeerId, verifyStaticKey, type PeerId } from "./identity.ts";
import { multiaddrComponents } from "./multiaddr.ts";

/** Steht vor jedem Ticket (beim Lesen Groß- und Kleinschreibung egal). */
export const TICKET_PREFIX = "alg1";

export type Ticket = { peerId: PeerId; addrs: Uint8Array[]; staticEk?: Uint8Array };

const bad = () => wireError("ticket", "Ticket ungültig");

/** Textform eines Tickets; die Regeln sind dieselben wie beim Lesen. */
export function ticketText(t: Ticket): string {
	const v: Value[] = [t.peerId, t.addrs];
	if (t.staticEk) v.push(t.staticEk);
	const s = TICKET_PREFIX + base32Encode(encodeValue(v));
	parseTicket(s);
	return s;
}

/**
 * Liest ein Ticket streng: Präfix, base32 ohne Padding und mit Füllbits null,
 * deterministisches CBOR, gültige Peer-ID, höchstens 16 gültige Multiaddrs, static-ek nur
 * im Profil pq und passend zur Peer-ID, ohne static-ek höchstens 1024 Byte.
 */
export function parseTicket(s: string): Ticket {
	const l = s.trim().toLowerCase();
	const raw = l.startsWith(TICKET_PREFIX) ? base32Decode(l.slice(TICKET_PREFIX.length)) : undefined;
	if (!raw || raw.length === 0) throw bad();
	let v: Value;
	try {
		v = decodeValue(raw);
	} catch {
		throw bad();
	}
	if (!Array.isArray(v) || (v.length !== 2 && v.length !== 3) || !equalBytes(encodeValue(v), raw)) throw bad();
	const [pid, list, ek] = v;
	if (!(pid instanceof Uint8Array) || !Array.isArray(list) || list.length > MAX_RECORD_ADDRS) throw bad();
	let peerId: PeerId;
	try {
		peerId = parsePeerId(pid);
	} catch {
		throw bad();
	}
	const addrs: Uint8Array[] = [];
	for (const a of list) {
		if (!(a instanceof Uint8Array)) throw bad();
		try {
			multiaddrComponents(a);
		} catch {
			throw bad();
		}
		addrs.push(a);
	}
	const t: Ticket = { peerId, addrs };
	let size = raw.length;
	if (v.length === 3) {
		if (!(ek instanceof Uint8Array)) throw bad();
		try {
			verifyStaticKey(peerId, ek);
		} catch {
			throw bad();
		}
		t.staticEk = ek;
		size -= STATIC_EK_OVERHEAD;
	}
	if (size > MAX_RECORD_LEN) throw bad();
	return t;
}
