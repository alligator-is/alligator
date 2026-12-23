/**
 * Keys and entries of the own DHT (SPEC 2.1, PLANUNG DH4, DH7, DH8): everything derived from the
 * network key, and the entry that carries the encrypted address record of a peer, signed with its
 * blinded key of the day. No network. Same behaviour as go/dht_entry.go and
 * rust/src/dht_entry.rs (vectors/dht.json).
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { createAddressRecord, MAX_RECORD_ADDRS, MAX_RECORD_FUTURE_MS, parseAddressRecord } from "./addrrecord.ts";
import { concatBytes, equalBytes } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { blindPublicKey, createBlindedKey, dhtBlindFactor, signBlinded } from "./dht-blind.ts";
import { alligatorError } from "./errors.ts";
import { type Identity, peerIdEd25519, peerIdEquals, type PeerId, verifyEd25519 } from "./identity.ts";
import { checkPeerAddr } from "./multiaddr.ts";

/** An address record in the DHT has at most this many bytes. */
export const DHT_MAX_RECORD_LEN = 768;
/**
 * Length of `ct` in every entry: nonce, length, record padded to `DHT_MAX_RECORD_LEN`, tag. One
 * length for all, so that it says nothing about the owner.
 */
export const DHT_SEALED_RECORD_LEN = 12 + 2 + DHT_MAX_RECORD_LEN + 16;
/** An entry is valid at most this long after the end of its day (ms). */
export const DHT_DAY_GRACE_MS = 3_600_000;

const utf8 = new TextEncoder();
const TARGET_LABEL = utf8.encode("alligator/2 dht key");
const ENTRY_LABEL = utf8.encode("alligator/2 dht entry");

const bad = () => alligatorError("dht-entry", "dht entry invalid");

function u32be(n: number): Uint8Array {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, n);
	return b;
}

/** `k_dht = BLAKE2s-256(key = k_net, "dht")`, the key of every packet. */
export const dhtPacketKey = (kNet: Uint8Array): Uint8Array => blake2s(utf8.encode("dht"), { key: kNet });

/** The place of a server in the DHT: `BLAKE2s-256(key = k_net, "dht node" ‖ peer-id)`. */
export const dhtNodeId = (kNet: Uint8Array, peer: PeerId): Uint8Array => blake2s(concatBytes(utf8.encode("dht node"), peer), { key: kNet });

/**
 * `k_rec = BLAKE2s-256(key = k_net, "dht rec" ‖ peer-id ‖ uint32be(day))`: only who knows appKey
 * and peer ID can read the record of a peer.
 */
export const dhtRecordKey = (kNet: Uint8Array, peer: PeerId, day: number): Uint8Array =>
	blake2s(concatBytes(utf8.encode("dht rec"), peer, u32be(day)), { key: kNet });

/** The blinded key of a peer for a day, `[h]A` with `h = dhtBlindFactor`. */
export const dhtBlindKey = (kNet: Uint8Array, peer: PeerId, day: number): Uint8Array => blindPublicKey(peerIdEd25519(peer), dhtBlindFactor(kNet, peer, day));

/** The place of an entry: `BLAKE2s-256("alligator/2 dht key" ‖ blind-key)`. */
export const dhtTarget = (blindKey: Uint8Array): Uint8Array => blake2s(concatBytes(TARGET_LABEL, blindKey));

/**
 * A dht-entry: `[blind-key, seq, exp, ct, sig]`. Whoever stores it learns neither whose it is nor
 * what it says.
 */
export type DhtEntry = {
	/** 32 bytes. */
	blindKey: Uint8Array;
	/** `seq` of the record in it, Unix time in ms. */
	seq: number;
	/** The last moment at which it is valid, Unix time in ms. */
	exp: number;
	/** `DHT_SEALED_RECORD_LEN` bytes: nonce ‖ sealed record. */
	ct: Uint8Array;
	/** 64 bytes, under `blindKey`. */
	sig: Uint8Array;
};

/** An entry as CBOR value, as it also stands in messages. */
export const dhtEntryValue = (e: DhtEntry): Value[] => [e.blindKey, e.seq, e.exp, e.ct, e.sig];

/** Returns the bytes of an entry. */
export const encodeDhtEntry = (e: DhtEntry): Uint8Array => encodeValue(dhtEntryValue(e));

/** An integer from 0 to 2^53 - 1; the float -0.0 is none. */
export const isDhtUint = (v: Value | undefined): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
const isBytes = (v: Value | undefined, n: number): v is Uint8Array => v instanceof Uint8Array && v.length === n;

/** Checks the form of a decoded dht-entry, not the signature; `undefined` if it is none. */
export function dhtEntryOf(v: Value | undefined): DhtEntry | undefined {
	if (!Array.isArray(v) || v.length !== 5) return undefined;
	const [blindKey, seq, exp, ct, sig] = v;
	if (!isBytes(blindKey, 32) || !isDhtUint(seq) || !isDhtUint(exp) || !isBytes(ct, DHT_SEALED_RECORD_LEN) || !isBytes(sig, 64)) return undefined;
	return { blindKey, seq, exp, ct, sig };
}

/**
 * Reads an entry strictly: deterministic CBOR, exact lengths, nothing after it. It does not check
 * the signature (`verifyDhtEntry`).
 */
export function decodeDhtEntry(b: Uint8Array): DhtEntry {
	let v: Value;
	try {
		v = decodeValue(b);
	} catch {
		throw bad();
	}
	const e = dhtEntryOf(v);
	if (!e) throw bad();
	return e;
}

/** What the blinded key signs. */
const entryTbs = (e: Omit<DhtEntry, "sig">) => concatBytes(ENTRY_LABEL, encodeValue([e.blindKey, e.seq, e.exp, e.ct]));

/**
 * Checks the signature under the blinded key in the entry (strictly, SPEC 1). A server that
 * stores entries can check no more than that.
 */
export const verifyDhtEntry = (e: DhtEntry): boolean => verifyEd25519(e.sig, entryTbs(e), e.blindKey);

const dayEndMs = (day: number) => (day + 1) * 86_400_000;

/**
 * Makes the entry of the identity for a day: a new address record (`seq` = `nowMs`) without
 * `static-ek`, sealed and signed with the blinded key. Later addresses that do not fit into
 * `DHT_MAX_RECORD_LEN` are left out. `exp` is the end of the record, at most an hour after the
 * end of the day. `nonce`: 12 random bytes. The entries for two days need two calls with
 * different `nowMs`: the same `seq` would show that they belong together.
 */
export function createDhtEntry(id: Identity, kNet: Uint8Array, addrs: Uint8Array[], ttl: number, nowMs: number, day: number, nonce: Uint8Array): DhtEntry {
	for (const a of addrs) checkPeerAddr(a);
	let record: Uint8Array | undefined;
	for (let n = Math.min(addrs.length, MAX_RECORD_ADDRS); !record; n--) {
		try {
			const r = createAddressRecord(id, addrs.slice(0, n), ttl, nowMs);
			if (r.length <= DHT_MAX_RECORD_LEN) record = r;
		} catch (e) {
			if (n === 0) throw e; // not the size: ttl or time
		}
	}
	const exp = Math.min(nowMs + ttl * 1000, dayEndMs(day) + DHT_DAY_GRACE_MS);
	if (exp < nowMs) throw alligatorError("dht-entry", "the day of the entry is over");
	return sealDhtEntry(id.seed, kNet, id.peerId, day, nowMs, exp, record, nonce);
}

/**
 * Encrypts a record and signs the entry as given, without checking either: the lower half of
 * `createDhtEntry`, for tests.
 */
export function sealDhtEntry(seed: Uint8Array, kNet: Uint8Array, peer: PeerId, day: number, seq: number, exp: number, record: Uint8Array, nonce: Uint8Array): DhtEntry {
	if (record.length > DHT_MAX_RECORD_LEN || nonce.length !== 12) throw bad();
	const k = createBlindedKey(seed, dhtBlindFactor(kNet, peer, day));
	const ct = concatBytes(nonce, chacha20poly1305(dhtRecordKey(kNet, peer, day), nonce).encrypt(dhtPad(record, 2 + DHT_MAX_RECORD_LEN)));
	const e = { blindKey: k.publicKey, seq, exp, ct };
	return { ...e, sig: signBlinded(k, entryTbs(e)) };
}

/** `uint16be(length of b) ‖ b ‖ zero bytes`, `size` bytes in all. */
export function dhtPad(b: Uint8Array, size: number): Uint8Array {
	const out = new Uint8Array(size);
	out.set([b.length >> 8, b.length & 0xff]);
	out.set(b, 2);
	return out;
}

/** Takes `b` out of `dhtPad(b)`; `undefined` if the length does not fit or the rest is not zero. */
export function dhtUnpad(p: Uint8Array): Uint8Array | undefined {
	if (p.length < 2) return undefined;
	const n = (p[0]! << 8) | p[1]!;
	if (n > p.length - 2 || p.subarray(2 + n).some((x) => x !== 0)) return undefined;
	return p.slice(2, 2 + n);
}

/**
 * Why `openDhtEntry` rejects an entry, by the check that failed: `key` (blind-key of another peer
 * or day), `signature`, `future` (`seq` more than 5 min ahead), `expired`, `exp` (later than an
 * hour after the day or than the end of the record), `decrypt`, `record` (SPEC 2, of this peer,
 * without `static-ek`), `seq` (not that of the record).
 */
export type DhtEntryError = "key" | "signature" | "future" | "expired" | "exp" | "decrypt" | "record" | "seq";

/**
 * Checks an entry found for a peer and a day and opens its record. Order of the checks (same in
 * all languages): key, signature, future, expired, exp (day), decrypt, record, seq, exp (record).
 * The caller filters the addresses like foreign addresses (SPEC 2).
 */
export function openDhtEntry(e: DhtEntry, kNet: Uint8Array, peer: PeerId, day: number, nowMs: number): { record: Uint8Array } | { error: DhtEntryError } {
	if (!equalBytes(dhtBlindKey(kNet, peer, day), e.blindKey)) return { error: "key" };
	if (!verifyDhtEntry(e)) return { error: "signature" };
	if (e.seq > nowMs + MAX_RECORD_FUTURE_MS) return { error: "future" };
	if (nowMs > e.exp) return { error: "expired" };
	if (e.exp > dayEndMs(day) + DHT_DAY_GRACE_MS) return { error: "exp" };
	let record: Uint8Array | undefined;
	try {
		record = dhtUnpad(chacha20poly1305(dhtRecordKey(kNet, peer, day), e.ct.subarray(0, 12)).decrypt(e.ct.subarray(12)));
	} catch {
		// wrong key or changed bytes
	}
	if (!record) return { error: "decrypt" };
	let r;
	try {
		r = parseAddressRecord(record);
	} catch {
		return { error: "record" };
	}
	if (!peerIdEquals(r.peerId, peer) || r.staticEk) return { error: "record" };
	if (r.seq !== e.seq) return { error: "seq" };
	if (e.exp > r.seq + r.ttl * 1000) return { error: "exp" };
	return { record };
}
