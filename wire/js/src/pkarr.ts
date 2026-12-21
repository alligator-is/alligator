/**
 * pkarr (SPEC 2, PLANUNG 4.7), ohne Bibliothek: Ein Knoten legt sein Ticket verschlüsselt in
 * ein signiertes DNS-Paket und gibt es einem pkarr-Relay (HTTP), das es in die Mainline-DHT
 * schreibt. Gefunden wird er unter dem z-base32-codierten Ed25519-Schlüssel seiner Peer-ID.
 *
 * - Paket: TXT `_alligator.<z32>` mit `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, ticket))`,
 *   `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)`; das Ticket ohne `static-ek`.
 * - Signiert wie BEP44: `3:seqi<µs>e1:v<länge>:<paket>`; zum Relay geht
 *   `signatur ‖ uint64be(µs) ‖ paket` per `PUT /<z32>`, zurück per `GET /<z32>`.
 * - Gleich wie go/pkarr.go und rust/src/pkarr.rs, geprüft mit vectors/pkarr.json.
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

/** TTL des TXT-Eintrags in Sekunden. */
export const PKARR_TTL = 3600;
/** Neu veröffentlichen nach ¾ der TTL (45 min), wie beim eigenen Record. */
export const PKARR_REPUBLISH_MS = (PKARR_TTL * 1000 * 3) / 4;
/** Größtes DNS-Paket (pkarr: unter 1000 Byte; Relays nehmen bis 1072 Byte Nutzlast). */
export const PKARR_MAX_PACKET = 1000;
/** Ein Paket, dessen Zeitstempel mehr als 5 min in der Zukunft liegt, gilt nicht (wie beim Record, SPEC 2). */
export const PKARR_MAX_FUTURE_US = 300_000_000;

const Z32 = "ybndrfg8ejkmcpqxot1uwisza345h769";
const enc = new TextEncoder();

/** z-base32 (Zimmermann), wie pkarr: 32 Byte → 52 Zeichen. */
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

/** Schlüssel aus z-base32 lesen: genau 52 Zeichen → 32 Byte; `undefined` bei fremden Zeichen oder Füllbits ≠ 0. */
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

/** Name unter pkarr: z-base32 des Ed25519-Schlüssels aus der Peer-ID. */
export const pkarrName = (peer: PeerId) => z32Encode(peerIdEd25519(peer));

/** `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)`. */
export const pkarrKey = (kNet: Uint8Array, peer: PeerId) => blake2s(concatBytes(enc.encode("pkarr"), peer), { key: kNet });

/** BEP44: `3:seqi<seq>e1:v<länge>:<paket>`. */
export const pkarrSignable = (timestampUs: number, packet: Uint8Array) => concatBytes(enc.encode(`3:seqi${timestampUs}e1:v${packet.length}:`), packet);

function u64be(n: number): Uint8Array {
	const b = new Uint8Array(8);
	new DataView(b.buffer).setBigUint64(0, BigInt(n));
	return b;
}

/** TXT-Daten: Zeichenketten von höchstens 255 Byte. */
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
 * Nutzlast für den Relay: `signatur ‖ uint64be(µs) ‖ paket` mit dem Ticket aus Peer-ID und
 * `addrs` (ohne `static-ek`; nur öffentliche Adressen, SPEC 2, wählt der Aufrufer). Wirft,
 * wenn das Paket zu groß wird.
 */
export function createPkarr(id: Identity, kNet: Uint8Array, addrs: Uint8Array[], timestampUs: number, nonce: Uint8Array): Uint8Array {
	if (nonce.length !== 12) throw new Error("Nonce: 12 Byte");
	const plain = base32Decode(ticketText({ peerId: id.peerId, addrs }).slice(TICKET_PREFIX.length))!;
	const sealed = concatBytes(nonce, chacha20poly1305(pkarrKey(kNet, id.peerId), nonce).encrypt(plain));
	const name = `_alligator.${pkarrName(id.peerId)}`;
	const packet = encodeDns({ id: 0, flags: 0x8400, questions: [], answers: [{ name, type: DNS_TYPE.txt, cls: 1, ttl: PKARR_TTL, data: txtData(base32Encode(sealed)) }], authorities: [], additionals: [] });
	if (packet.length > PKARR_MAX_PACKET) throw new Error(`pkarr-Paket zu groß (${packet.length} Byte)`);
	return concatBytes(ed25519.sign(pkarrSignable(timestampUs, packet), id.seed), u64be(timestampUs), packet);
}

export type PkarrError = "size" | "signature" | "future" | "dns" | "txt" | "decrypt" | "ticket";
export type PkarrResult = { addrs: Uint8Array[]; timestampUs: number } | { error: PkarrError };

/** Größe und Signatur der Nutzlast prüfen (auch der Relay tut das); gibt Zeitstempel und Paket. */
export function verifyPkarr(payload: Uint8Array, edKey: Uint8Array): { timestampUs: number; packet: Uint8Array } | { error: "size" | "signature" } {
	if (payload.length < 72 + 12 || payload.length > 72 + PKARR_MAX_PACKET) return { error: "size" };
	const ts = Number(new DataView(payload.buffer, payload.byteOffset + 64, 8).getBigUint64(0));
	const packet = payload.subarray(72);
	if (!Number.isSafeInteger(ts) || !verifyEd25519(payload.subarray(0, 64), pkarrSignable(ts, packet), edKey)) return { error: "signature" };
	return { timestampUs: ts, packet };
}

/**
 * Nutzlast vom Relay prüfen und öffnen. Reihenfolge der Prüfungen (gleich in allen
 * Sprachen): Größe, Signatur, Zeit (höchstens 5 min voraus), DNS, TXT `_alligator.<z32>`,
 * Entschlüsseln, Ticket (gültig, dieselbe Peer-ID, ohne `static-ek`). Die Adressen filtert
 * der Aufrufer wie fremde Adressen (SPEC 2).
 */
export function openPkarr(payload: Uint8Array, peer: PeerId, kNet: Uint8Array, nowUs: number): PkarrResult {
	const v = verifyPkarr(payload, peerIdEd25519(peer));
	if ("error" in v) return v;
	if (v.timestampUs > nowUs + PKARR_MAX_FUTURE_US) return { error: "future" };
	const m = decodeDns(v.packet);
	if (!m) return { error: "dns" };
	const name = `_alligator.${pkarrName(peer)}`;
	const r = m.answers.find((x) => x.type === DNS_TYPE.txt && x.cls === 1 && sameName(x.name, name));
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
	return { addrs: t.addrs, timestampUs: v.timestampUs };
}

const relayUrl = (relay: string, peer: PeerId) => `${relay.replace(/\/+$/, "")}/${pkarrName(peer)}`;

/** Nutzlast an einen Relay (`PUT /<z32>`); wirft bei einer Antwort außer 2xx (409: älter als bekannt). */
export async function publishPkarr(relay: string, peer: PeerId, payload: Uint8Array, signal?: AbortSignal): Promise<void> {
	const r = await fetch(relayUrl(relay, peer), { method: "PUT", body: payload.slice(), signal });
	await r.arrayBuffer();
	if (!r.ok) throw new Error(`pkarr-Relay ${relay}: ${r.status}`);
}

/** Nutzlast vom Relay (`GET /<z32>`); `undefined` bei 404. */
export async function fetchPkarr(relay: string, peer: PeerId, signal?: AbortSignal): Promise<Uint8Array | undefined> {
	const r = await fetch(relayUrl(relay, peer), { signal });
	const b = new Uint8Array(await r.arrayBuffer());
	if (r.status === 404) return undefined;
	if (!r.ok) throw new Error(`pkarr-Relay ${relay}: ${r.status}`);
	return b;
}

/** Höchstens so viele Einträge hält der Test-Relay; dann weicht der älteste. */
export const PKARR_RELAY_MAX = 10_000;

/**
 * Kleiner pkarr-Relay nur im Speicher, ohne DHT: für Tests und für ein eigenes Netz ohne
 * Mainline-DHT. `PUT /<z32>` prüft Größe und Signatur (400, 413), lehnt einen älteren
 * Zeitstempel ab (409) und antwortet 204; `GET /<z32>` gibt die Nutzlast (200) oder 404.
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
