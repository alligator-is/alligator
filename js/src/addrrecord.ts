/**
 * Address record (SPEC 2): COSE_Sign1 with Ed25519 over `[peer-id, seq, [* multiaddr], ttl,
 * ? static-ek]`, `external_aad = "alligator/2 addr"`; verification, creation and store with
 * "highest seq wins". Same behaviour as go/addrrecord.go and rust/src/addrrecord.rs
 * (vectors/address-record.json).
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { equalBytes, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, isUint, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { parsePeerId, peerIdEd25519, verifyEd25519, verifyStaticKey, type Identity, type PeerId } from "./identity.ts";
import { checkPeerAddr } from "./multiaddr.ts";

/** A record has at most this many addresses. */
export const MAX_RECORD_ADDRS = 16;
/** Size of a record without static-ek in bytes. */
export const MAX_RECORD_LEN = 1024;
/** Longest validity in seconds (7 days). */
export const MAX_RECORD_TTL = 7 * 24 * 3600;
/** How far seq may lie in the future (ms). */
export const MAX_RECORD_FUTURE_MS = 5 * 60 * 1000;
/** Entries in the store until the earliest expiry is evicted. */
export const DEFAULT_ADDRESS_BOOK_SIZE = 10_000;

const ADDR_AAD = new TextEncoder().encode("alligator/2 addr");
const HDR_EDDSA = new Uint8Array([0xa1, 0x01, 0x27]); // {1: -8}
/** static-ek as CBOR bstr: head 0x59 + 2 bytes length + 1184 bytes. */
export const STATIC_EK_OVERHEAD = 3 + 1184;

/**
 * Verified payload of an address record: peer ID, seq (Unix time in ms at signing),
 * multiaddrs, validity in seconds and, in profile pq optionally, the static ML-KEM key.
 */
export type AddressRecord = { peerId: PeerId; seq: number; addrs: Uint8Array[]; ttl: number; staticEk?: Uint8Array };

const bad = () => alligatorError("address-record", "address record invalid");
const tbs = (payload: Uint8Array) => encodeValue(["Signature1", HDR_EDDSA, ADDR_AAD, payload]);

/** Signs a record (seq = nowMs); in profile pq optionally with the static ML-KEM key. */
export function createAddressRecord(id: Identity, addrs: Uint8Array[], ttl: number, nowMs: number, withStaticEk = false): Uint8Array {
	const p: Value[] = [id.peerId, nowMs, addrs, ttl];
	if (withStaticEk) {
		if (!id.mlkem) throw alligatorError("static-key-profile", "peer ID in profile classic has no ML-KEM key");
		p.push(id.mlkem.publicKey);
	}
	const payload = encodeValue(p);
	const rec = encodeValue([HDR_EDDSA, new Map(), payload, ed25519.sign(tbs(payload), id.seed)]);
	parseAddressRecord(rec);
	return rec;
}

const isEmptyMap = (x: Value | undefined) => (x instanceof Map ? x.size === 0 : typeof x === "object" && x !== null && !Array.isArray(x) && !(x instanceof Uint8Array) && Object.keys(x).length === 0);

/**
 * Verifies a record strictly per SPEC 2, without time: COSE structure, canonical encoding,
 * signature with the key from the peer ID, addresses, ttl, size and in profile pq the
 * static-ek against the peer ID.
 */
export function parseAddressRecord(rec: Uint8Array): AddressRecord {
	let v: Value;
	try {
		v = decodeValue(rec);
	} catch {
		throw bad();
	}
	if (!Array.isArray(v) || v.length !== 4 || !isEmptyMap(v[1])) throw bad();
	const [prot, , payload, sig] = v;
	if (!(prot instanceof Uint8Array) || !equalBytes(prot, HDR_EDDSA) || !(payload instanceof Uint8Array) || !(sig instanceof Uint8Array) || sig.length !== 64) throw bad();
	if (!equalBytes(encodeValue([prot, new Map(), payload, sig]), rec)) throw bad();
	let p: Value;
	try {
		p = decodeValue(payload);
	} catch {
		throw bad();
	}
	if (!Array.isArray(p) || (p.length !== 4 && p.length !== 5)) throw bad();
	const [pid, seq, list, ttl, ek] = p;
	if (!(pid instanceof Uint8Array) || !isUint(seq) || !Array.isArray(list) || !isUint(ttl) || ttl < 1 || ttl > MAX_RECORD_TTL || list.length > MAX_RECORD_ADDRS) throw bad();
	// decodeValue reads integers as floats (e.g. 1.0) as numbers; the encoding must match exactly.
	if (!equalBytes(encodeValue(p), payload)) throw bad();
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
	const r: AddressRecord = { peerId, seq, addrs, ttl };
	let size = rec.length;
	if (p.length === 5) {
		if (!(ek instanceof Uint8Array)) throw bad();
		try {
			verifyStaticKey(peerId, ek);
		} catch {
			throw bad();
		}
		r.staticEk = ek;
		size -= STATIC_EK_OVERHEAD;
	}
	if (size > MAX_RECORD_LEN) throw bad();
	if (!verifyEd25519(sig, tbs(payload), peerIdEd25519(peerId))) throw bad();
	return r;
}

/** The record is valid up to and including seq + ttl·1000 (Unix time in ms). */
export const recordExpired = (r: AddressRecord, nowMs: number) => nowMs > r.seq + r.ttl * 1000;

/**
 * Result of `putAddressRecord`: `ok` accepted, `known` exactly this record is already
 * stored, `old` seq not greater than the stored one's, `expired`, `future` seq more than
 * `MAX_RECORD_FUTURE_MS` ahead, `invalid` the record failed verification.
 */
export type PutResult = "ok" | "known" | "old" | "expired" | "future" | "invalid";
/** Store of address records: per peer ID (hex) the record with the highest seq, at most `max` entries. */
export type AddressBook = { max: number; entries: Map<string, { rec: Uint8Array; r: AddressRecord }> };

/** Creates an empty store; `max` ≤ 0 means `DEFAULT_ADDRESS_BOOK_SIZE`. */
export function createAddressBook(max = DEFAULT_ADDRESS_BOOK_SIZE): AddressBook {
	return { max: max > 0 ? max : DEFAULT_ADDRESS_BOOK_SIZE, entries: new Map() };
}

/**
 * Verifies a record and takes it over if seq is greater than the stored one's. If the
 * store is full, the entry that expires earliest is evicted. With `peer` only a record of this peer
 * is right, any other is `invalid`.
 */
export function putAddressRecord(b: AddressBook, rec: Uint8Array, nowMs: number, peer?: PeerId): { result: PutResult; record?: AddressRecord } {
	let r: AddressRecord;
	try {
		r = parseAddressRecord(rec);
	} catch {
		return { result: "invalid" };
	}
	if (peer && !equalBytes(r.peerId, peer)) return { result: "invalid", record: r };
	if (r.seq > nowMs + MAX_RECORD_FUTURE_MS) return { result: "future", record: r };
	if (recordExpired(r, nowMs)) return { result: "expired", record: r };
	const k = toHex(r.peerId);
	const old = b.entries.get(k);
	if (old) {
		if (equalBytes(old.rec, rec)) return { result: "known", record: r };
		if (r.seq <= old.r.seq) return { result: "old", record: r };
	} else if (b.entries.size >= b.max) {
		let victim: string | undefined;
		let until = 0;
		for (const [kk, e] of b.entries) {
			const u = e.r.seq + e.r.ttl * 1000;
			if (victim === undefined || u < until || (u === until && kk < victim)) [victim, until] = [kk, u];
		}
		if (victim !== undefined) b.entries.delete(victim);
	}
	b.entries.set(k, { rec: new Uint8Array(rec), r });
	return { result: "ok", record: r };
}

/** The stored record of a peer ID, as long as it is valid. */
export function getAddressRecord(b: AddressBook, peer: PeerId, nowMs: number): { rec: Uint8Array; record: AddressRecord } | undefined {
	const k = toHex(peer);
	const e = b.entries.get(k);
	if (!e) return undefined;
	if (recordExpired(e.r, nowMs)) {
		b.entries.delete(k);
		return undefined;
	}
	return { rec: e.rec, record: e.r };
}

/** Removes the record of a peer (deletion, 13.4); `false` if there was none. */
export function forgetAddressRecord(b: AddressBook, peer: PeerId): boolean {
	return b.entries.delete(toHex(peer));
}
