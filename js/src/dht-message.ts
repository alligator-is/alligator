/**
 * Messages and packets of the own DHT (SPEC 2.1, PLANUNG DH4, DH5, DH6, DH10): four requests and
 * their signed answers as CBOR, encrypted with the network key and padded to one of three sizes.
 * No network, no clock. Same behaviour as go/dht_message.go and rust/src/dht_message.rs
 * (vectors/dht.json).
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { concatBytes } from "./bytes.ts";
import { decodeValue, encodeValue, isUint, type Value } from "./cbor.ts";
import { type DhtEntry, dhtEntryOf, dhtEntryValue, dhtPad, dhtUnpad } from "./dht-entry.ts";
import { alligatorError } from "./errors.ts";
import { type Identity, parsePeerId, peerIdEd25519, type PeerId, verifyEd25519 } from "./identity.ts";

/**
 * Sizes of packets. `small`: `ping`, its answer and the answer to `store`; `medium`: `find_node`
 * and `find_value`; `large`: their answers and `store`, never fragmented and at most three times
 * as large as the request.
 */
export const DHT_PACKET = { small: 256, medium: 416, large: 1232 } as const;
/** Contacts in one answer. */
export const DHT_MAX_CONTACTS = 8;
/** Bytes of a `txid`. */
export const DHT_TXID_LEN = 8;
/** Results of `store`; the number in the answer is the position. */
export const DHT_RESULTS = ["ok", "known", "old", "expired", "future", "invalid", "far", "full"] as const;
/** Result of `store`. */
export type DhtResult = (typeof DHT_RESULTS)[number];

/** The type of a request in the message is the position; an answer has 128 more. */
const KINDS = ["ping", "find_node", "find_value", "store"] as const;
type Kind = (typeof KINDS)[number];
const ANSWER = 128;
const PACKET_AAD = new TextEncoder().encode("alligator/2 dht");
const MESSAGE_LABEL = new TextEncoder().encode("alligator/2 dht msg");
/** Nonce and tag. */
const PACKET_HEAD = 12 + 16;

/** Names a server in an answer. It is only a hint until the server has answered itself. */
export type DhtContact = {
	peerId: PeerId;
	/** 4 or 16 bytes, IPv4 always 4. */
	ip: Uint8Array;
	/** UDP port. */
	port: number;
};

/** What a server says about itself in its requests; a client says nothing. */
export type DhtSender = { peerId: PeerId; tcpPort: number | null };

/** What a request asks for. */
export type DhtQuery = { kind: "ping" } | { kind: "find_node" | "find_value"; target: Uint8Array } | { kind: "store"; entry: DhtEntry };

/** `[typ, txid, t, body, ? [peer-id, tcp-port / null]]`; `t` is the Unix time in s. */
export type DhtRequest = { txid: Uint8Array; t: number; query: DhtQuery; sender: DhtSender | null };

/**
 * What an answer says. `observed`: the address the `ping` came from; `tcpPort`: that of the
 * answering server.
 */
export type DhtReply =
	| { kind: "ping"; observed: { ip: Uint8Array; port: number }; tcpPort: number | null }
	| { kind: "find_node" | "find_value"; contacts: DhtContact[] }
	| { kind: "find_value"; entry: DhtEntry }
	| { kind: "store"; result: DhtResult };

/** `[typ + 128, txid, body, peer-id, sig]`. */
export type DhtAnswer = { txid: Uint8Array; reply: DhtReply; peerId: PeerId; sig: Uint8Array };

/** A request or an answer. */
export type DhtMessage = { request: DhtRequest } | { answer: DhtAnswer };

const badMessage = () => alligatorError("dht-message", "dht message invalid");
const badPacket = () => alligatorError("dht-packet", "dht packet invalid");

const contactsValue = (cs: DhtContact[]): Value[] => cs.map((c) => [c.peerId, c.ip, c.port]);

function queryValue(q: DhtQuery): Value[] {
	if (q.kind === "ping") return [];
	return q.kind === "store" ? [dhtEntryValue(q.entry)] : [q.target];
}

/** Returns the bytes of a request; throws if `decodeDhtMessage` would reject them. */
export function encodeDhtRequest(r: DhtRequest): Uint8Array {
	const m: Value[] = [KINDS.indexOf(r.query.kind), r.txid, r.t, queryValue(r.query)];
	if (r.sender) m.push([r.sender.peerId, r.sender.tcpPort]);
	return checked(m);
}

function replyValue(r: DhtReply): Value[] {
	if (r.kind === "ping") return [[r.observed.ip, r.observed.port], r.tcpPort];
	if (r.kind === "store") return [DHT_RESULTS.indexOf(r.result)];
	if ("entry" in r) return [1, dhtEntryValue(r.entry)];
	return r.kind === "find_node" ? [contactsValue(r.contacts)] : [0, contactsValue(r.contacts)];
}

/** `[typ + 128, txid, body]`, the first part of an answer. */
const answerPart = (txid: Uint8Array, r: DhtReply): Value[] => [KINDS.indexOf(r.kind) + ANSWER, txid, replyValue(r)];
/**
 * What the signature of an answer covers: also the whole request, as its hash. Otherwise somebody in
 * between could pass on the honest answer to another question.
 */
const answerTbs = (request: Uint8Array, txid: Uint8Array, r: DhtReply) => concatBytes(MESSAGE_LABEL, encodeValue([...answerPart(txid, r), blake2s(request)]));

/** Returns the bytes of a signed answer; throws if `decodeDhtMessage` would reject them. */
export const encodeDhtAnswer = (a: DhtAnswer): Uint8Array => checked([...answerPart(a.txid, a.reply), a.peerId, a.sig]);

/**
 * Signs an answer to `request`, the message from its packet; `txid` is the one in it. The signature
 * is fresh because the asking node has chosen the `txid`.
 */
export const createDhtAnswer = (id: Identity, request: Uint8Array, txid: Uint8Array, reply: DhtReply): DhtAnswer => ({
	txid,
	reply,
	peerId: id.peerId,
	sig: ed25519.sign(answerTbs(request, txid, reply), id.seed),
});

/**
 * Checks the signature of an answer to `request` with the key from the peer ID in it (strictly,
 * SPEC 1). It costs more than everything before it: only for an answer to an own open `txid`.
 */
export const verifyDhtAnswer = (request: Uint8Array, a: DhtAnswer): boolean => verifyEd25519(a.sig, answerTbs(request, a.txid, a.reply), peerIdEd25519(a.peerId));

/** Encodes a message and reads it again, so that nothing goes out that others reject. */
function checked(m: Value[]): Uint8Array {
	const b = encodeValue(m);
	decodeDhtMessage(b);
	return b;
}

/** An array with exactly `n` parts. */
function parts(v: Value | undefined, n: number): Value[] {
	if (!Array.isArray(v) || v.length !== n) throw badMessage();
	return v;
}

/** 4 or 16 bytes; IPv4 in IPv6 (`::ffff:a.b.c.d`) is not allowed, it has 4 bytes. */
function ipOf(v: Value | undefined): Uint8Array {
	if (!(v instanceof Uint8Array) || (v.length !== 4 && v.length !== 16)) throw badMessage();
	if (v.length === 16 && v.subarray(0, 10).every((x) => x === 0) && v[10] === 0xff && v[11] === 0xff) throw badMessage();
	return v;
}

function portOf(v: Value | undefined): number {
	if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 65535) throw badMessage();
	return v;
}

const optPortOf = (v: Value | undefined): number | null => (v === null ? null : portOf(v));

function peerOf(v: Value | undefined): PeerId {
	if (!(v instanceof Uint8Array)) throw badMessage();
	try {
		return parsePeerId(v);
	} catch {
		throw badMessage();
	}
}

function bytesOf(v: Value | undefined, n: number): Uint8Array {
	if (!(v instanceof Uint8Array) || v.length !== n) throw badMessage();
	return v;
}

function entryOf(v: Value | undefined): DhtEntry {
	const e = dhtEntryOf(v);
	if (!e) throw badMessage();
	return e;
}

function contactsOf(v: Value | undefined): DhtContact[] {
	if (!Array.isArray(v) || v.length > DHT_MAX_CONTACTS) throw badMessage();
	return v.map((x) => {
		const [peer, ip, port] = parts(x, 3);
		return { peerId: peerOf(peer), ip: ipOf(ip), port: portOf(port) };
	});
}

function queryOf(kind: Kind, body: Value | undefined): DhtQuery {
	if (kind === "ping") {
		parts(body, 0);
		return { kind };
	}
	const [x] = parts(body, 1);
	return kind === "store" ? { kind, entry: entryOf(x) } : { kind, target: bytesOf(x, 32) };
}

function replyOf(kind: Kind, body: Value | undefined): DhtReply {
	switch (kind) {
		case "ping": {
			const [observed, tcp] = parts(body, 2);
			const [ip, port] = parts(observed, 2);
			return { kind, observed: { ip: ipOf(ip), port: portOf(port) }, tcpPort: optPortOf(tcp) };
		}
		case "find_node":
			return { kind, contacts: contactsOf(parts(body, 1)[0]) };
		case "find_value": {
			const [found, x] = parts(body, 2);
			if (found === 1) return { kind, entry: entryOf(x) };
			if (found !== 0 || !isUint(found)) throw badMessage();
			return { kind, contacts: contactsOf(x) };
		}
		case "store": {
			const [n] = parts(body, 1);
			const result = isUint(n) ? DHT_RESULTS[n] : undefined;
			if (!result) throw badMessage();
			return { kind, result };
		}
	}
}

/**
 * Reads a request or an answer strictly: known type, exact form, deterministic CBOR, nothing
 * after it. It checks no signature: neither that of an answer (`verifyDhtAnswer`) nor that of an
 * entry (`verifyDhtEntry`), and not the time `t`.
 */
export function decodeDhtMessage(b: Uint8Array): DhtMessage {
	let a: Value;
	try {
		a = decodeValue(b);
	} catch {
		throw badMessage();
	}
	if (!Array.isArray(a) || (a.length !== 4 && a.length !== 5)) throw badMessage();
	const typ = a[0];
	if (!isUint(typ)) throw badMessage();
	const answer = typ >= ANSWER;
	const kind = KINDS[answer ? typ - ANSWER : typ];
	const txid = bytesOf(a[1], DHT_TXID_LEN);
	if (!kind) throw badMessage();
	if (answer) {
		const [, , body, peer, sig] = parts(a, 5);
		return { answer: { txid, reply: replyOf(kind, body), peerId: peerOf(peer), sig: bytesOf(sig, 64) } };
	}
	const [, , t, body, from] = a;
	if (!isUint(t)) throw badMessage();
	const query = queryOf(kind, body);
	if (a.length === 4) return { request: { txid, t, query, sender: null } };
	const [peer, tcp] = parts(from, 2);
	return { request: { txid, t, query, sender: { peerId: peerOf(peer), tcpPort: optPortOf(tcp) } } };
}

/** Size of the packet for a message, by its type; 0 for an unknown one. */
export function dhtPacketSize(message: Uint8Array): number {
	if (message.length < 3) return 0;
	const { small, medium, large } = DHT_PACKET;
	// behind the head of the array: 0 to 3, or 0x18 and 128 to 131
	if (message[1] === 0x18) return [small, large, large, small][message[2]! - ANSWER] ?? 0;
	return [small, medium, medium, large][message[1]!] ?? 0;
}

/**
 * The nonce of a packet that is sent: 12 random bytes, the two highest bits 0, so that other
 * protocols can share the UDP port (SPEC 2.1). Whoever receives accepts any nonce.
 */
export function dhtPacketNonce(random: Uint8Array): Uint8Array {
	const nonce = random.slice();
	nonce[0]! &= 0x3f;
	return nonce;
}

/**
 * Makes the packet: `nonce ‖ ChaCha20-Poly1305(k_dht, nonce, uint16be(n) ‖ message ‖ zero bytes,
 * "alligator/2 dht")`, padded to the size of its type. `nonce`: see `dhtPacketNonce`.
 */
export function sealDhtPacket(kDht: Uint8Array, message: Uint8Array, nonce: Uint8Array): Uint8Array {
	const size = dhtPacketSize(message);
	if (size === 0 || message.length > size - PACKET_HEAD - 2 || nonce.length !== 12) throw badPacket();
	return concatBytes(nonce, chacha20poly1305(kDht, nonce, PACKET_AAD).encrypt(dhtPad(message, size - PACKET_HEAD)));
}

/**
 * Decrypts a packet and returns the message in it (for `decodeDhtMessage`). Throws if the size is
 * none of the three or not that of the type, if it comes from another network or if the padding
 * is not zero; there is never an answer to such a packet.
 */
export function openDhtPacket(kDht: Uint8Array, packet: Uint8Array): Uint8Array {
	const { small, medium, large } = DHT_PACKET;
	if (packet.length !== small && packet.length !== medium && packet.length !== large) throw badPacket();
	let plain: Uint8Array;
	try {
		plain = chacha20poly1305(kDht, packet.subarray(0, 12), PACKET_AAD).decrypt(packet.subarray(12));
	} catch {
		throw badPacket();
	}
	const message = dhtUnpad(plain);
	if (!message || dhtPacketSize(message) !== packet.length) throw badPacket();
	return message;
}
