/**
 * Ticket (SPEC 2): `"alg1" ‖ base32(CBOR [peer-id, [* multiaddr], ? static-ek])` for sharing
 * via text, config or QR code. Same behaviour as go/ticket.go and rust/src/ticket.rs
 * (vectors/ticket.json).
 */
import { MAX_RECORD_ADDRS, MAX_RECORD_LEN, STATIC_EK_OVERHEAD } from "./addrrecord.ts";
import { base32Decode, base32Encode, equalBytes, lowerText, trimText } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { parsePeerId, verifyStaticKey, type PeerId } from "./identity.ts";
import { checkPeerAddr } from "./multiaddr.ts";

/** Precedes every ticket (case-insensitive when reading). */
export const TICKET_PREFIX = "alg1";

/**
 * Content of a ticket: peer ID, addresses (multiaddr bytes) and, in profile pq optionally,
 * the static ML-KEM key.
 */
export type Ticket = { peerId: PeerId; addrs: Uint8Array[]; staticEk?: Uint8Array };

const bad = () => alligatorError("ticket", "invalid ticket");

/** Text form of a ticket; the rules are the same as when reading. */
export function ticketText(t: Ticket): string {
	const v: Value[] = [t.peerId, t.addrs];
	if (t.staticEk) v.push(t.staticEk);
	const s = TICKET_PREFIX + base32Encode(encodeValue(v));
	parseTicket(s);
	return s;
}

/**
 * Reads a ticket strictly: prefix, base32 without padding and with zero fill bits,
 * deterministic CBOR, valid peer ID, at most 16 valid multiaddrs, static-ek only
 * in profile pq and matching the peer ID, at most 1024 bytes without static-ek.
 */
export function parseTicket(s: string): Ticket {
	const l = lowerText(trimText(s));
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
			checkPeerAddr(a);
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
