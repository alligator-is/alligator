/**
 * Identity (SPEC 1): seed → Ed25519 → peer ID → text form, Ed25519 → X25519 and in profile
 * `pq` the static ML-KEM-768 key pair. Only data and functions, no classes.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { base32Decode, base32Encode, concatBytes, equalBytes, lowerText, startsWith, wipe } from "./bytes.ts";
import { alligatorError } from "./errors.ts";

/** Profile of a network (SPEC 1.1). `pq` is the default. */
export type Profile = "pq" | "classic";

/** Binary peer ID: 34 bytes (`classic`) or 68 bytes (`pq`). Always compare over all bytes. */
export type PeerId = Uint8Array;

/** Static ML-KEM-768 key pair (profile `pq` only). */
export type MlKemKeys = {
	/** `d ‖ z`, 64 bytes. */
	seed: Uint8Array;
	/** Encapsulation key `ek`, 1184 bytes. */
	publicKey: Uint8Array;
	/** Decapsulation key `dk`, 2400 bytes. */
	secretKey: Uint8Array;
};

/** Identity of a node. All logic lives in the functions of this module. */
export type Identity = {
	profile: Profile;
	/** 32-byte seed, the only secret. */
	seed: Uint8Array;
	ed25519Public: Uint8Array;
	/** Only in profile `pq`. */
	mlkem?: MlKemKeys;
	peerId: PeerId;
};

/** Prefix of a peer ID in profile classic: multicodec ed25519-pub (SPEC 1). */
export const PREFIX_CLASSIC = Uint8Array.of(0xed, 0x01);
/** Prefix of a peer ID in profile pq: multicodec `0x300001` as varint (SPEC 1). */
export const PREFIX_PQ = Uint8Array.of(0x81, 0x80, 0xc0, 0x01);
/**
 * Length of a peer ID in bytes per profile: prefix and Ed25519 key, in pq also the
 * BLAKE2s-256 hash of the static ML-KEM key (SPEC 1).
 */
export const PEER_ID_LENGTH = { classic: 34, pq: 68 } as const;
const MLKEM_LABEL = new TextEncoder().encode("alligator/2 mlkem");

/** Derives all keys from the seed. */
export function createIdentity(seed: Uint8Array, profile: Profile = "pq"): Identity {
	if (seed.length !== 32) throw alligatorError("seed-length", "seed must be 32 bytes long");
	const ed25519Public = ed25519.getPublicKey(seed);
	if (profile === "classic") {
		return { profile, seed: seed.slice(), ed25519Public, peerId: concatBytes(PREFIX_CLASSIC, ed25519Public) };
	}
	const kemSeed = mlkemSeed(seed);
	const { publicKey, secretKey } = ml_kem768.keygen(kemSeed);
	const mlkem = { seed: kemSeed, publicKey, secretKey };
	return { profile, seed: seed.slice(), ed25519Public, mlkem, peerId: concatBytes(PREFIX_PQ, ed25519Public, blake2s(publicKey)) };
}

/** Static private Noise key: `clamp(SHA-512(seed)[0..32])`. */
export function x25519Private(seed: Uint8Array): Uint8Array {
	const k = sha512(seed).slice(0, 32);
	k[0]! &= 248;
	k[31]! &= 127;
	k[31]! |= 64;
	return k;
}

/** `d ‖ z = HKDF(seed, "alligator/2 mlkem", 64 bytes)`. */
export function mlkemSeed(seed: Uint8Array): Uint8Array {
	return concatBytes(...noiseHkdf(seed, MLKEM_LABEL, 2));
}

/** HKDF of the Noise specification (4.3) with HMAC-BLAKE2s; `n` outputs of 32 bytes each. */
export function noiseHkdf(ck: Uint8Array, ikm: Uint8Array, n: number): Uint8Array[] {
	const temp = hmac(blake2s, ck, ikm);
	const out: Uint8Array[] = [];
	let prev = new Uint8Array(0);
	for (let i = 1; i <= n; i++) {
		const input = concatBytes(prev, Uint8Array.of(i));
		prev = hmac(blake2s, temp, input);
		out.push(prev);
		wipe(input);
	}
	wipe(temp);
	return out;
}

/**
 * Checks an Ed25519 public key per SPEC 1 / B4: curve point, canonical encoding,
 * no small order. Otherwise throws an `AlligatorError`.
 */
export function checkEd25519Key(pk: Uint8Array): void {
	if (pk.length !== 32) throw alligatorError("peer-id-length", "Ed25519 key must be 32 bytes long");
	const hex = toHexKey(pk);
	if (CHECKED_KEYS.has(hex)) return;
	let point;
	try {
		point = ed25519.Point.fromBytes(pk, true);
	} catch {
		throw alligatorError("key-invalid-point", "Ed25519 key is not a curve point");
	}
	if (!equalBytes(point.toBytes(), pk)) throw alligatorError("key-non-canonical", "Ed25519 key not canonically encoded");
	if (point.isSmallOrder()) throw alligatorError("key-small-order", "Ed25519 key has small order");
	if (!point.isTorsionFree()) throw alligatorError("key-torsion", "Ed25519 key has a torsion component");
	// isTorsionFree costs about 2 ms in noble; remember valid keys (bounded, oldest evicted first)
	if (CHECKED_KEYS.size >= CHECKED_KEYS_MAX) CHECKED_KEYS.delete(CHECKED_KEYS.values().next().value!);
	CHECKED_KEYS.add(hex);
}

const CHECKED_KEYS = new Set<string>();
const CHECKED_KEYS_MAX = 4096;
const toHexKey = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const ED_L = ed25519.Point.Fn.ORDER;
const leNumber = (b: Uint8Array) => b.reduceRight((a, x) => (a << 8n) | BigInt(x), 0n);

/**
 * Ed25519 verification per SPEC 1 outside of Noise and Biscuit, exactly like Go and Rust: RFC 8032
 * without cofactor, `s < L`, A canonical and without torsion component (checkEd25519Key), and
 * `encode([s]B − [k]A)` must be byte-equal to R (so R is canonical too). noble itself
 * only verifies with cofactor and is therefore not used here.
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

/** Checks a binary peer ID: prefix, length and key. Returns a copy. */
export function parsePeerId(b: Uint8Array): PeerId {
	let pk: Uint8Array;
	if (startsWith(b, PREFIX_CLASSIC)) {
		if (b.length !== PEER_ID_LENGTH.classic) throw alligatorError("peer-id-length", "peer ID has wrong length");
		pk = b.subarray(2);
	} else if (startsWith(b, PREFIX_PQ)) {
		if (b.length !== PEER_ID_LENGTH.pq) throw alligatorError("peer-id-length", "peer ID has wrong length");
		pk = b.subarray(4, 36);
	} else {
		throw alligatorError("peer-id-prefix", "peer ID has unknown prefix");
	}
	checkEd25519Key(pk);
	return b.slice();
}

/** Reads the text form: multibase `b` + base32; case-insensitive, canonical only. */
export function parsePeerIdText(s: string): PeerId {
	const l = lowerText(s);
	const b = l.length >= 2 && l[0] === "b" ? base32Decode(l.slice(1)) : undefined;
	if (!b) throw alligatorError("peer-id-text", "text form of the peer ID invalid");
	return parsePeerId(b);
}

/** Text form: `b` + lowercase base32 without padding (56 or 110 characters). */
export function peerIdText(p: PeerId): string {
	return "b" + base32Encode(p);
}

/** Profile of a valid peer ID, by its length. */
export function peerIdProfile(p: PeerId): Profile {
	return p.length === PEER_ID_LENGTH.classic ? "classic" : "pq";
}

/** The Ed25519 public key (32 bytes) contained in a valid peer ID. */
export function peerIdEd25519(p: PeerId): Uint8Array {
	return peerIdProfile(p) === "classic" ? p.subarray(2) : p.subarray(4, 36);
}

/** Static public Noise key of the peer: Edwards → Montgomery. */
export function peerIdX25519(p: PeerId): Uint8Array {
	return ed25519.utils.toMontgomery(peerIdEd25519(p));
}

/** Compares two peer IDs over all bytes (never via the X25519 key, SPEC 1). */
export function peerIdEquals(a: PeerId, b: PeerId): boolean {
	return equalBytes(a, b);
}

/** Checks a static ML-KEM key against the hash in the peer ID. */
export function verifyStaticKey(p: PeerId, ek: Uint8Array): void {
	if (peerIdProfile(p) !== "pq") throw alligatorError("static-key-profile", "peer ID in profile classic has no ML-KEM key");
	if (!equalBytes(blake2s(ek), p.subarray(36))) throw alligatorError("static-key-hash", "static ML-KEM key does not match the peer ID");
}
