/**
 * The packet of pkarr (SPEC 2, PLANUNG 4.7), without a library: a node puts its ticket encrypted into
 * a DNS packet. Signed under a key of the day it is an entry (`mainline-entry.ts`), which goes to the
 * own relays (`pkarr-relay.ts`) and, with `"mainline"`, into the Mainline DHT.
 *
 * - Packet: TXT `_alligator.<z32>` with `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, ticket))`,
 *   `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)`; the ticket without `static-ek`.
 * - Signed like BEP44: `3:seqi<µs>e1:v<length>:<packet>`.
 * - Same as go/pkarr.go and rust/src/pkarr.rs, checked with vectors/pkarr.json.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { base32Decode, base32Encode, concatBytes, equalBytes } from "./bytes.ts";
import type { PeerId } from "./identity.ts";
import { DNS_TYPE, decodeDns, encodeDns, sameName } from "./mdns.ts";
import { parseTicket, TICKET_PREFIX, ticketText, type Ticket } from "./ticket.ts";

/** TTL of the TXT entry in seconds. */
export const PKARR_TTL = 3600;
/** Republish after ¾ of the TTL (45 min), as with the own record. */
export const PKARR_REPUBLISH_MS = (PKARR_TTL * 1000 * 3) / 4;
/** Largest DNS packet (pkarr: under 1000 bytes; relays accept up to 1072 bytes of payload). */
export const PKARR_MAX_PACKET = 1000;
/** A packet whose timestamp lies more than 5 min in the future is not valid (as with the record, SPEC 2). */
export const PKARR_MAX_FUTURE_US = 300_000_000;

const Z32 = "ybndrfg8ejkmcpqxot1uwisza345h769";
const enc = new TextEncoder();

/** z-base32 (Zimmermann), like pkarr: 32 bytes → 52 characters. */
export function z32Encode(b: Uint8Array): string {
	let out = "";
	let bits = 0;
	let value = 0;
	for (const x of b) {
		value = ((value << 8) | x) & 0xffff;
		bits += 8;
		while (bits >= 5) {
			out += Z32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += Z32[(value << (5 - bits)) & 31];
	return out;
}

/** Reads a key from z-base32: exactly 52 characters → 32 bytes; `undefined` on foreign characters or fill bits ≠ 0. */
export function z32Decode(s: string): Uint8Array | undefined {
	if (s.length !== 52) return undefined;
	const out: number[] = [];
	let bits = 0;
	let value = 0;
	for (const c of s) {
		const i = Z32.indexOf(c);
		if (i < 0) return undefined;
		value = ((value << 5) | i) & 0xffff;
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 255);
			bits -= 8;
		}
	}
	if (bits >= 5 || (value & ((1 << bits) - 1)) !== 0) return undefined;
	return Uint8Array.from(out);
}

/** `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)`. */
export const pkarrKey = (kNet: Uint8Array, peer: PeerId) => blake2s(concatBytes(enc.encode("pkarr"), peer), { key: kNet });

/** BEP44: `3:seqi<seq>e1:v<length>:<packet>`. */
export const pkarrSignable = (timestampUs: number, packet: Uint8Array) => concatBytes(enc.encode(`3:seqi${timestampUs}e1:v${packet.length}:`), packet);

/** TXT data: strings of at most 255 bytes. */
function txtData(s: string): Uint8Array {
	const b = enc.encode(s);
	const parts: Uint8Array[] = [];
	for (let i = 0; i < b.length; i += 255) {
		const chunk = b.subarray(i, i + 255);
		parts.push(Uint8Array.of(chunk.length), chunk);
	}
	return concatBytes(...parts);
}

/**
 * The DNS packet with the ticket from peer ID and `addrs` in a TXT record `_alligator.<name>`;
 * `name` is the z-base32 of the key that signs the packet.
 */
export function pkarrPacket(name: string, peer: PeerId, kNet: Uint8Array, addrs: Uint8Array[], nonce: Uint8Array): Uint8Array {
	if (nonce.length !== 12) throw new Error("nonce: 12 bytes");
	const plain = base32Decode(ticketText({ peerId: peer, addrs }).slice(TICKET_PREFIX.length))!;
	const sealed = concatBytes(nonce, chacha20poly1305(pkarrKey(kNet, peer), nonce).encrypt(plain));
	return encodeDns({ id: 0, flags: 0x8400, questions: [], answers: [{ name: `_alligator.${name}`, type: DNS_TYPE.txt, cls: 1, ttl: PKARR_TTL, data: txtData(base32Encode(sealed)) }], authorities: [], additionals: [] });
}

/** Opens the DNS packet of `pkarrPacket`: the checks of `openPkarr` from DNS on. */
export function openPkarrPacket(packet: Uint8Array, name: string, peer: PeerId, kNet: Uint8Array): { addrs: Uint8Array[] } | { error: "dns" | "txt" | "decrypt" | "ticket" } {
	const m = decodeDns(packet);
	if (!m) return { error: "dns" };
	const r = m.answers.find((x) => x.type === DNS_TYPE.txt && x.cls === 1 && sameName(x.name, `_alligator.${name}`));
	if (!r) return { error: "txt" };
	let text = "";
	for (let i = 0; i < r.data.length; ) {
		const n = r.data[i]!;
		if (i + 1 + n > r.data.length) return { error: "txt" };
		for (const c of r.data.subarray(i + 1, i + 1 + n)) text += String.fromCharCode(c);
		i += 1 + n;
	}
	const sealed = base32Decode(text);
	if (!sealed || sealed.length < 12 + 16) return { error: "decrypt" };
	let plain: Uint8Array;
	try {
		plain = chacha20poly1305(pkarrKey(kNet, peer), sealed.subarray(0, 12)).decrypt(sealed.subarray(12));
	} catch {
		return { error: "decrypt" };
	}
	let t: Ticket;
	try {
		t = parseTicket(TICKET_PREFIX + base32Encode(plain));
	} catch {
		return { error: "ticket" };
	}
	if (!equalBytes(t.peerId, peer) || t.staticEk) return { error: "ticket" };
	return { addrs: t.addrs };
}
