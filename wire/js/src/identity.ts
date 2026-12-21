/**
 * Identität (SPEC 1): Seed → Ed25519 → Peer-ID → Textform, Ed25519 → X25519 und im Profil
 * `pq` das statische ML-KEM-768-Schlüsselpaar. Nur Daten und Funktionen, keine Klassen.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { base32Decode, base32Encode, concatBytes, equalBytes, startsWith } from "./bytes.ts";
import { wireError } from "./errors.ts";

/** Profil eines Netzes (SPEC 1.1). `pq` ist der Standard. */
export type Profile = "pq" | "classic";

/** Binäre Peer-ID: 34 Byte (`classic`) oder 68 Byte (`pq`). Vergleich immer über alle Bytes. */
export type PeerId = Uint8Array;

/** Statisches ML-KEM-768-Schlüsselpaar (nur Profil `pq`). */
export type MlKemKeys = {
	/** `d ‖ z`, 64 Byte. */
	seed: Uint8Array;
	/** Encapsulation-Key `ek`, 1184 Byte. */
	publicKey: Uint8Array;
	/** Decapsulation-Key `dk`, 2400 Byte. */
	secretKey: Uint8Array;
};

/** Identität eines Knotens. Alle Logik steckt in den Funktionen dieses Moduls. */
export type Identity = {
	profile: Profile;
	/** 32-Byte-Seed, das einzige Geheimnis. */
	seed: Uint8Array;
	ed25519Public: Uint8Array;
	/** Nur im Profil `pq`. */
	mlkem?: MlKemKeys;
	peerId: PeerId;
};

export const PREFIX_CLASSIC = Uint8Array.of(0xed, 0x01);
export const PREFIX_PQ = Uint8Array.of(0x81, 0x80, 0xc0, 0x01);
export const PEER_ID_LENGTH = { classic: 34, pq: 68 } as const;
const MLKEM_LABEL = new TextEncoder().encode("alligator-wire/2 mlkem");

/** Leitet alle Schlüssel aus dem Seed ab. */
export function createIdentity(seed: Uint8Array, profile: Profile = "pq"): Identity {
	if (seed.length !== 32) throw wireError("seed-length", "Seed muss 32 Byte lang sein");
	const ed25519Public = ed25519.getPublicKey(seed);
	if (profile === "classic") {
		return { profile, seed: seed.slice(), ed25519Public, peerId: concatBytes(PREFIX_CLASSIC, ed25519Public) };
	}
	const kemSeed = mlkemSeed(seed);
	const { publicKey, secretKey } = ml_kem768.keygen(kemSeed);
	const mlkem = { seed: kemSeed, publicKey, secretKey };
	return { profile, seed: seed.slice(), ed25519Public, mlkem, peerId: concatBytes(PREFIX_PQ, ed25519Public, blake2s(publicKey)) };
}

/** Statischer privater Noise-Schlüssel: `clamp(SHA-512(seed)[0..32])`. */
export function x25519Private(seed: Uint8Array): Uint8Array {
	const k = sha512(seed).slice(0, 32);
	k[0]! &= 248;
	k[31]! &= 127;
	k[31]! |= 64;
	return k;
}

/** `d ‖ z = HKDF(seed, "alligator-wire/2 mlkem", 64 Byte)`. */
export function mlkemSeed(seed: Uint8Array): Uint8Array {
	return concatBytes(...noiseHkdf(seed, MLKEM_LABEL, 2));
}

/** HKDF der Noise-Spezifikation (4.3) mit HMAC-BLAKE2s; `n` Ausgaben zu je 32 Byte. */
export function noiseHkdf(ck: Uint8Array, ikm: Uint8Array, n: number): Uint8Array[] {
	const temp = hmac(blake2s, ck, ikm);
	const out: Uint8Array[] = [];
	let prev = new Uint8Array(0);
	for (let i = 1; i <= n; i++) {
		prev = hmac(blake2s, temp, concatBytes(prev, Uint8Array.of(i)));
		out.push(prev);
	}
	return out;
}

/**
 * Prüft einen Ed25519-Public-Key nach SPEC 1 / B4: Kurvenpunkt, kanonische Codierung,
 * keine kleine Ordnung. Wirft sonst einen `WireError`.
 */
export function checkEd25519Key(pk: Uint8Array): void {
	if (pk.length !== 32) throw wireError("peer-id-length", "Ed25519-Schlüssel muss 32 Byte lang sein");
	const hex = toHexKey(pk);
	if (CHECKED_KEYS.has(hex)) return;
	let point;
	try {
		point = ed25519.Point.fromBytes(pk, true);
	} catch {
		throw wireError("key-invalid-point", "Ed25519-Schlüssel ist kein Kurvenpunkt");
	}
	if (!equalBytes(point.toBytes(), pk)) throw wireError("key-non-canonical", "Ed25519-Schlüssel nicht kanonisch codiert");
	if (point.isSmallOrder()) throw wireError("key-small-order", "Ed25519-Schlüssel hat kleine Ordnung");
	if (!point.isTorsionFree()) throw wireError("key-torsion", "Ed25519-Schlüssel hat einen Torsionsanteil");
	// isTorsionFree kostet in noble rund 2 ms; gültige Schlüssel merken (begrenzt, älteste zuerst raus)
	if (CHECKED_KEYS.size >= CHECKED_KEYS_MAX) CHECKED_KEYS.delete(CHECKED_KEYS.values().next().value!);
	CHECKED_KEYS.add(hex);
}

const CHECKED_KEYS = new Set<string>();
const CHECKED_KEYS_MAX = 4096;
const toHexKey = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const ED_L = ed25519.Point.Fn.ORDER;
const leNumber = (b: Uint8Array) => b.reduceRight((a, x) => (a << 8n) | BigInt(x), 0n);

/**
 * Ed25519-Prüfung nach SPEC 1 außerhalb von Noise und Biscuit, genau wie Go und Rust: RFC 8032
 * ohne Cofactor, `s < L`, A kanonisch und ohne Torsionsanteil (checkEd25519Key), und
 * `encode([s]B − [k]A)` muss byte-gleich R sein (damit ist auch R kanonisch). noble selbst
 * prüft nur mit Cofactor und wird darum hier nicht benutzt.
 */
export function verifyEd25519(sig: Uint8Array, msg: Uint8Array, pk: Uint8Array): boolean {
	if (sig.length !== 64) return false;
	try {
		checkEd25519Key(pk);
		const s = leNumber(sig.subarray(32));
		if (s >= ED_L) return false;
		const A = ed25519.Point.fromBytes(pk, false);
		const k = leNumber(sha512(concatBytes(sig.subarray(0, 32), pk, msg))) % ED_L;
		const R = ed25519.Point.BASE.multiplyUnsafe(s).subtract(A.multiplyUnsafe(k));
		return equalBytes(R.toBytes(), sig.subarray(0, 32));
	} catch {
		return false;
	}
}

/** Prüft eine binäre Peer-ID: Präfix, Länge und Schlüssel. Gibt eine Kopie zurück. */
export function parsePeerId(b: Uint8Array): PeerId {
	let pk: Uint8Array;
	if (startsWith(b, PREFIX_CLASSIC)) {
		if (b.length !== PEER_ID_LENGTH.classic) throw wireError("peer-id-length", "Peer-ID hat falsche Länge");
		pk = b.subarray(2);
	} else if (startsWith(b, PREFIX_PQ)) {
		if (b.length !== PEER_ID_LENGTH.pq) throw wireError("peer-id-length", "Peer-ID hat falsche Länge");
		pk = b.subarray(4, 36);
	} else {
		throw wireError("peer-id-prefix", "Peer-ID hat unbekanntes Präfix");
	}
	checkEd25519Key(pk);
	return b.slice();
}

/** Liest die Textform: Multibase `b` + base32; Groß-/Kleinschreibung egal, nur kanonisch. */
export function parsePeerIdText(s: string): PeerId {
	const l = s.toLowerCase();
	const b = l.length >= 2 && l[0] === "b" ? base32Decode(l.slice(1)) : undefined;
	if (!b) throw wireError("peer-id-text", "Textform der Peer-ID ungültig");
	return parsePeerId(b);
}

/** Textform: `b` + base32 klein ohne Padding (56 bzw. 110 Zeichen). */
export function peerIdText(p: PeerId): string {
	return "b" + base32Encode(p);
}

export function peerIdProfile(p: PeerId): Profile {
	return p.length === PEER_ID_LENGTH.classic ? "classic" : "pq";
}

export function peerIdEd25519(p: PeerId): Uint8Array {
	return peerIdProfile(p) === "classic" ? p.subarray(2) : p.subarray(4, 36);
}

/** Statischer öffentlicher Noise-Schlüssel des Peers: Edwards → Montgomery. */
export function peerIdX25519(p: PeerId): Uint8Array {
	return ed25519.utils.toMontgomery(peerIdEd25519(p));
}

/** Vergleicht zwei Peer-IDs über alle Bytes (nie über den X25519-Schlüssel, SPEC 1). */
export function peerIdEquals(a: PeerId, b: PeerId): boolean {
	return equalBytes(a, b);
}

/** Prüft einen statischen ML-KEM-Schlüssel gegen den Hash in der Peer-ID. */
export function verifyStaticKey(p: PeerId, ek: Uint8Array): void {
	if (peerIdProfile(p) !== "pq") throw wireError("static-key-profile", "Peer-ID im Profil classic hat keinen ML-KEM-Schlüssel");
	if (!equalBytes(blake2s(ek), p.subarray(36))) throw wireError("static-key-hash", "statischer ML-KEM-Schlüssel passt nicht zur Peer-ID");
}
