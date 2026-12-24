/**
 * pkarr (SPEC 2, PLANUNG 4.7), without a library: a node puts its ticket encrypted into
 * a signed DNS packet and hands it to a pkarr relay (HTTP), which may write it into the Mainline DHT.
 * It is found under the z-base32-encoded Ed25519 key of its peer ID. With `"mainline"` the node
 * itself writes such a packet there, under a key of the day (`mainline-entry.ts`).
 *
 * - Packet: TXT `_alligator.<z32>` with `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, ticket))`,
 *   `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)`; the ticket without `static-ek`.
 * - Signed like BEP44: `3:seqi<µs>e1:v<length>:<packet>`; to the relay goes
 *   `signature ‖ uint64be(µs) ‖ packet` via `PUT /<z32>`, back via `GET /<z32>`.
 * - Same as go/pkarr.go and rust/src/pkarr.rs, checked with vectors/pkarr.json.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ed25519 } from "@noble/curves/ed25519.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { base32Decode, base32Encode, concatBytes, equalBytes } from "./bytes.ts";
import { peerIdEd25519, verifyEd25519, type Identity, type PeerId } from "./identity.ts";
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

/** Name under pkarr: z-base32 of the Ed25519 key from the peer ID. */
export const pkarrName = (peer: PeerId) => z32Encode(peerIdEd25519(peer));

/** `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)`. */
export const pkarrKey = (kNet: Uint8Array, peer: PeerId) => blake2s(concatBytes(enc.encode("pkarr"), peer), { key: kNet });

/** BEP44: `3:seqi<seq>e1:v<length>:<packet>`. */
export const pkarrSignable = (timestampUs: number, packet: Uint8Array) => concatBytes(enc.encode(`3:seqi${timestampUs}e1:v${packet.length}:`), packet);

function u64be(n: number): Uint8Array {
	const b = new Uint8Array(8);
	new DataView(b.buffer).setBigUint64(0, BigInt(n));
	return b;
}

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

/**
 * Payload for the relay: `signature ‖ uint64be(µs) ‖ packet` with the ticket from peer ID and
 * `addrs` (without `static-ek`; the caller picks only public addresses, SPEC 2). Throws
 * if the packet gets too large.
 */
export function createPkarr(id: Identity, kNet: Uint8Array, addrs: Uint8Array[], timestampUs: number, nonce: Uint8Array): Uint8Array {
	const packet = pkarrPacket(pkarrName(id.peerId), id.peerId, kNet, addrs, nonce);
	if (packet.length > PKARR_MAX_PACKET) throw new Error(`pkarr packet too large (${packet.length} bytes)`);
	return concatBytes(ed25519.sign(pkarrSignable(timestampUs, packet), id.seed), u64be(timestampUs), packet);
}

/**
 * Why `openPkarr` rejects a payload, by the check that failed: size, signature, timestamp in
 * the `future`, DNS packet, TXT record, decryption or ticket.
 */
export type PkarrError = "size" | "signature" | "future" | "dns" | "txt" | "decrypt" | "ticket";
/** Result of `openPkarr`: the addresses with the timestamp (µs), or the reason for rejection. */
export type PkarrResult = { addrs: Uint8Array[]; timestampUs: number } | { error: PkarrError };

/** Checks size and signature of the payload (the relay does this too); returns timestamp and packet. */
export function verifyPkarr(payload: Uint8Array, edKey: Uint8Array): { timestampUs: number; packet: Uint8Array } | { error: "size" | "signature" } {
	if (payload.length < 72 + 12 || payload.length > 72 + PKARR_MAX_PACKET) return { error: "size" };
	const ts = Number(new DataView(payload.buffer, payload.byteOffset + 64, 8).getBigUint64(0));
	const packet = payload.subarray(72);
	if (!Number.isSafeInteger(ts) || !verifyEd25519(payload.subarray(0, 64), pkarrSignable(ts, packet), edKey)) return { error: "signature" };
	return { timestampUs: ts, packet };
}

/**
 * Checks and opens a payload from the relay. Order of the checks (same in all
 * languages): size, signature, time (at most 5 min ahead), DNS, TXT `_alligator.<z32>`,
 * decryption, ticket (valid, same peer ID, without `static-ek`). The caller filters the
 * addresses like foreign addresses (SPEC 2).
 */
export function openPkarr(payload: Uint8Array, peer: PeerId, kNet: Uint8Array, nowUs: number): PkarrResult {
	const v = verifyPkarr(payload, peerIdEd25519(peer));
	if ("error" in v) return v;
	if (v.timestampUs > nowUs + PKARR_MAX_FUTURE_US) return { error: "future" };
	const r = openPkarrPacket(v.packet, pkarrName(peer), peer, kNet);
	return "error" in r ? r : { ...r, timestampUs: v.timestampUs };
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

const relayUrl = (relay: string, peer: PeerId) => `${relay.replace(/\/+$/, "")}/${pkarrName(peer)}`;

/** Payload to a relay (`PUT /<z32>`); throws on any response other than 2xx (409: older than known). */
export async function publishPkarr(relay: string, peer: PeerId, payload: Uint8Array, signal?: AbortSignal): Promise<void> {
	const r = await fetch(relayUrl(relay, peer), { method: "PUT", body: payload.slice(), signal });
	await r.arrayBuffer();
	if (!r.ok) throw new Error(`pkarr relay ${relay}: ${r.status}`);
}

/** Payload from the relay (`GET /<z32>`); `undefined` on 404. */
export async function fetchPkarr(relay: string, peer: PeerId, signal?: AbortSignal): Promise<Uint8Array | undefined> {
	const r = await fetch(relayUrl(relay, peer), { signal });
	const b = new Uint8Array(await r.arrayBuffer());
	if (r.status === 404) return undefined;
	if (!r.ok) throw new Error(`pkarr relay ${relay}: ${r.status}`);
	return b;
}

/** The test relay holds at most this many entries; then the oldest gives way. */
export const PKARR_RELAY_MAX = 10_000;

/**
 * Small in-memory pkarr relay, without DHT: for tests and for an own network without
 * Mainline DHT. `PUT /<z32>` checks size and signature (400, 413), rejects an older
 * timestamp (409) and answers 204; `GET /<z32>` returns the payload (200) or 404.
 */
export function servePkarrRelay(o: { host: string; port: number }): Promise<{ port: number; close: () => Promise<void> }> {
	const store = new Map<string, { ts: number; payload: Uint8Array }>();
	const server = createServer((req, res) => {
		const key = (req.url ?? "").slice(1);
		const ed = z32Decode(key);
		const end = (code: number, body?: Uint8Array) => {
			res.writeHead(code, body ? { "content-type": "application/pkarr.org/relays#payload", "content-length": body.length } : { "content-length": 0 });
			res.end(body);
		};
		if (!ed) return end(400);
		if (req.method === "GET") {
			const e = store.get(key);
			return e ? end(200, e.payload) : end(404);
		}
		if (req.method !== "PUT") return end(405);
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size <= 72 + PKARR_MAX_PACKET) chunks.push(c);
		});
		req.on("end", () => {
			if (size > 72 + PKARR_MAX_PACKET) return end(413);
			const payload = new Uint8Array(Buffer.concat(chunks));
			const v = verifyPkarr(payload, ed);
			if ("error" in v) return end(400);
			const old = store.get(key);
			if (old && (old.ts > v.timestampUs || (old.ts === v.timestampUs && !equalBytes(old.payload, payload)))) return end(409);
			store.delete(key);
			store.set(key, { ts: v.timestampUs, payload });
			if (store.size > PKARR_RELAY_MAX) store.delete(store.keys().next().value!);
			end(204);
		});
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(o.port, o.host, () => {
			const port = (server.address() as AddressInfo).port;
			resolve({ port, close: () => new Promise<void>((r) => server.close(() => r())) });
		});
	});
}
