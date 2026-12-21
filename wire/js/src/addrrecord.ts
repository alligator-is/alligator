/**
 * Adress-Record (SPEC 2): COSE_Sign1 mit Ed25519 über `[peer-id, seq, [* multiaddr], ttl,
 * ? static-ek]`, `external_aad = "alligator-wire/2 addr"`; Prüfung, Erzeugung und Speicher mit
 * „höchste seq gewinnt“. Gleiches Verhalten wie go/addrrecord.go und rust/src/addrrecord.rs
 * (vectors/address-record.json).
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { equalBytes, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { wireError } from "./errors.ts";
import { parsePeerId, peerIdEd25519, verifyEd25519, verifyStaticKey, type Identity, type PeerId } from "./identity.ts";
import { multiaddrComponents } from "./multiaddr.ts";

/** Höchstens so viele Adressen hat ein Record. */
export const MAX_RECORD_ADDRS = 16;
/** Größe eines Records ohne static-ek in Byte. */
export const MAX_RECORD_LEN = 1024;
/** Längste Gültigkeit in Sekunden (7 Tage). */
export const MAX_RECORD_TTL = 7 * 24 * 3600;
/** So weit darf seq in der Zukunft liegen (ms). */
export const MAX_RECORD_FUTURE_MS = 5 * 60 * 1000;
/** Einträge im Speicher, bis der früheste Ablauf weicht. */
export const DEFAULT_ADDRESS_BOOK_SIZE = 10_000;

const ADDR_AAD = new TextEncoder().encode("alligator-wire/2 addr");
const HDR_EDDSA = new Uint8Array([0xa1, 0x01, 0x27]); // {1: -8}
/** static-ek als CBOR-bstr: Kopf 0x59 + 2 Byte Länge + 1184 Byte. */
export const STATIC_EK_OVERHEAD = 3 + 1184;

export type AddressRecord = { peerId: PeerId; seq: number; addrs: Uint8Array[]; ttl: number; staticEk?: Uint8Array };

const bad = () => wireError("address-record", "Adress-Record ungültig");
const tbs = (payload: Uint8Array) => encodeValue(["Signature1", HDR_EDDSA, ADDR_AAD, payload]);

/** Signiert einen Record (seq = nowMs); im Profil pq auf Wunsch mit dem statischen ML-KEM-Schlüssel. */
export function createAddressRecord(id: Identity, addrs: Uint8Array[], ttl: number, nowMs: number, withStaticEk = false): Uint8Array {
	const p: Value[] = [id.peerId, nowMs, addrs, ttl];
	if (withStaticEk) {
		if (!id.mlkem) throw wireError("static-key-profile", "Peer-ID im Profil classic hat keinen ML-KEM-Schlüssel");
		p.push(id.mlkem.publicKey);
	}
	const payload = encodeValue(p);
	const rec = encodeValue([HDR_EDDSA, new Map(), payload, ed25519.sign(tbs(payload), id.seed)]);
	parseAddressRecord(rec);
	return rec;
}

const uint = (x: Value | undefined): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const isEmptyMap = (x: Value | undefined) => (x instanceof Map ? x.size === 0 : typeof x === "object" && x !== null && !Array.isArray(x) && !(x instanceof Uint8Array) && Object.keys(x).length === 0);

/**
 * Prüft einen Record streng nach SPEC 2, ohne Zeit: COSE-Aufbau, kanonische Codierung,
 * Signatur mit dem Schlüssel aus der Peer-ID, Adressen, ttl, Größe und im Profil pq den
 * static-ek gegen die Peer-ID.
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
	if (!(pid instanceof Uint8Array) || !uint(seq) || !Array.isArray(list) || !uint(ttl) || ttl < 1 || ttl > MAX_RECORD_TTL || list.length > MAX_RECORD_ADDRS) throw bad();
	// Ganze Zahlen als Float (z. B. 1.0) liest decodeValue als Zahl; die Codierung muss genau stimmen.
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
			multiaddrComponents(a);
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

/** Der Record gilt bis seq + ttl·1000 (Unix-Zeit in ms) einschließlich. */
export const recordExpired = (r: AddressRecord, nowMs: number) => nowMs > r.seq + r.ttl * 1000;

export type PutResult = "ok" | "known" | "old" | "expired" | "future" | "invalid";
export type AddressBook = { max: number; entries: Map<string, { rec: Uint8Array; r: AddressRecord }> };

export function createAddressBook(max = DEFAULT_ADDRESS_BOOK_SIZE): AddressBook {
	return { max: max > 0 ? max : DEFAULT_ADDRESS_BOOK_SIZE, entries: new Map() };
}

/**
 * Prüft einen Record und übernimmt ihn, wenn seq größer ist als beim gespeicherten. Ist der
 * Speicher voll, weicht der Eintrag, der am frühesten abläuft.
 */
export function putAddressRecord(b: AddressBook, rec: Uint8Array, nowMs: number): { result: PutResult; record?: AddressRecord } {
	let r: AddressRecord;
	try {
		r = parseAddressRecord(rec);
	} catch {
		return { result: "invalid" };
	}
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

/** Der gespeicherte Record einer Peer-ID, solange er gilt. */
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
