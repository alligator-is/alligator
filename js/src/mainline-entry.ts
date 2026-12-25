/**
 * The entry of a node in the Mainline DHT (SPEC 2.5, PLANUNG DH22): the packet of pkarr with the
 * encrypted ticket, signed as BEP 44 wants it, under a key that changes every day and that only
 * who knows `appKey` and peer ID can compute. The target is `SHA-1(m-key)`.
 *
 * The packet is filled up to one of two sizes: otherwise its length would tell strangers which
 * entries of two days belong together. Same in Go (`mainline_entry.go`) and Rust
 * (`mainline_entry.rs`), checked with vectors/mainline.json.
 */
import { createHash } from "node:crypto";
import { equalBytes } from "./bytes.ts";
import { blindPublicKey, createBlindedKey, mainlineBlindFactor, signBlinded } from "./dht-blind.ts";
import { alligatorError } from "./errors.ts";
import { peerIdEd25519, verifyEd25519, type Identity, type PeerId } from "./identity.ts";
import type { MainlineEntry } from "./mainline-message.ts";
import { DNS_TYPE } from "./mdns.ts";
import { openPkarrPacket, PKARR_MAX_FUTURE_US, pkarrPacket, pkarrSignable, z32Encode } from "./pkarr.ts";

/** Sizes of the packet in an own entry; the smallest one that fits. BEP 44 wants less than 1000 bytes with the length in front. */
export const MAINLINE_SIZES = [512, 995];
/** Name (root), type, class, TTL and length of the record that fills the packet up. */
const FILL_HEAD = 11;

/** The key of a peer in Mainline on this day (`m-key`), for whoever knows the network key. */
export const mainlineKey = (kNet: Uint8Array, peer: PeerId, day: number): Uint8Array => blindPublicKey(peerIdEd25519(peer), mainlineBlindFactor(kNet, peer, day));

/** Where an entry is stored: `SHA-1(m-key)`. */
export const mainlineTarget = (mKey: Uint8Array): Uint8Array => new Uint8Array(createHash("sha1").update(mKey).digest());

/**
 * Fills a DNS packet up to the next of `MAINLINE_SIZES` with a TXT record of zeros without a
 * name, which every reader passes over. Fails with the code `mainline` if it is too large.
 */
export function fillMainlinePacket(packet: Uint8Array): Uint8Array {
	const size = MAINLINE_SIZES.find((n) => packet.length + FILL_HEAD + 1 <= n);
	if (size === undefined) throw alligatorError("mainline", `entry for the Mainline DHT too large (${packet.length} bytes)`);
	const out = new Uint8Array(size);
	out.set(packet);
	const v = new DataView(out.buffer);
	const n = size - packet.length - FILL_HEAD;
	v.setUint16(10, 1); // one additional record
	v.setUint16(packet.length + 1, DNS_TYPE.txt);
	v.setUint16(packet.length + 3, 1);
	v.setUint16(packet.length + 9, n);
	for (let at = packet.length + FILL_HEAD; at < size; at += 256) out[at] = Math.min(255, size - at - 1);
	return out;
}

/** Do these addresses fit into an entry? Its size depends on nothing but them, so that nobody has to search first. */
export function mainlineFits(peer: PeerId, kNet: Uint8Array, addrs: Uint8Array[]): boolean {
	try {
		fillMainlinePacket(pkarrPacket(z32Encode(new Uint8Array(32)), peer, kNet, addrs, new Uint8Array(12)));
		return true;
	} catch {
		return false;
	}
}

/**
 * The own entry for a day. `seq` is the time in µs as with pkarr, `nonce` 12 random bytes; the
 * caller picks only public addresses. Fails with the code `mainline` if they do not fit (`mainlineFits`).
 */
export const createMainlineEntry = (id: Identity, kNet: Uint8Array, addrs: Uint8Array[], seq: number, day: number, nonce: Uint8Array): MainlineEntry =>
	createBlindedEntry(id, kNet, mainlineBlindFactor(kNet, id.peerId, day), addrs, seq, nonce);

/** The own entry under the key with the blinding factor `h`; also for the pkarr relays (`pkarr-relay.ts`). */
export function createBlindedEntry(id: Identity, kNet: Uint8Array, h: Uint8Array, addrs: Uint8Array[], seq: number, nonce: Uint8Array): MainlineEntry {
	const key = createBlindedKey(id.seed, h);
	const v = fillMainlinePacket(pkarrPacket(z32Encode(key.publicKey), id.peerId, kNet, addrs, nonce));
	return { k: key.publicKey, seq, sig: signBlinded(key, pkarrSignable(seq, v)), v };
}

/** Why `openMainlineEntry` rejects an entry, by the check that failed, in this order. */
export type MainlineEntryError = "key" | "signature" | "future" | "dns" | "txt" | "decrypt" | "ticket";

/**
 * Checks and opens an entry that somebody returned for the key `mKey` of `peer` (`mainlineKey`):
 * key, signature, time (at most 5 min ahead), then as with pkarr; the ticket in it must name
 * `peer`. The caller filters the addresses like foreign ones (SPEC 2).
 */
export function openMainlineEntry(e: MainlineEntry, mKey: Uint8Array, peer: PeerId, kNet: Uint8Array, nowMs: number): { addrs: Uint8Array[] } | { error: MainlineEntryError } {
	if (!equalBytes(e.k, mKey)) return { error: "key" };
	if (!verifyEd25519(e.sig, pkarrSignable(e.seq, e.v), e.k)) return { error: "signature" };
	if (e.seq > nowMs * 1000 + PKARR_MAX_FUTURE_US) return { error: "future" };
	return openPkarrPacket(e.v, z32Encode(e.k), peer, kNet);
}
