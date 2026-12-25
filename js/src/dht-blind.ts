/**
 * Ed25519 key blinding for the own DHT (SPEC 2.1, PLANUNG DH7), the Mainline DHT (2.5) and pkarr: a key pair that changes every day,
 * whose public half anybody computes from peer ID and network key, and whose private half only
 * the owner of the seed. The model is the key blinding of Tor onion services v3 (rend-spec,
 * appendix A). Same behaviour as go/dht_blind.go and rust/src/dht_blind.rs
 * (vectors/dht-blind.json).
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { concatBytes } from "./bytes.ts";
import { alligatorError } from "./errors.ts";
import { checkEd25519Key, type PeerId } from "./identity.ts";

/**
 * A blinded Ed25519 key pair. `scalar` and `prefix` are as secret as the seed: whoever knows
 * `scalar` and the blinding factor computes the private key of the node.
 */
export type BlindedKey = {
	/** `a' = h·a mod L`, 32 bytes little endian. */
	scalar: Uint8Array;
	/** Takes the place of `SHA-512(seed)[32..64]` when signing (RFC 8032, 5.1.6). */
	prefix: Uint8Array;
	/** `[h]A = [a']B`. */
	publicKey: Uint8Array;
};

const utf8 = new TextEncoder();
const BLIND_PREFIX_LABEL = utf8.encode("alligator/2 blind prefix");
const { Fn, BASE } = ed25519.Point;

/** The bits of RFC 8032, 5.1.5, in a copy: a multiple of 8 from 2^254 up to 2^255. */
function clampScalar(b: Uint8Array): Uint8Array {
	const k = b.slice();
	k[0]! &= 248;
	k[31]! &= 127;
	k[31]! |= 64;
	return k;
}

/** Little endian number modulo L. */
const scalarOf = (b: Uint8Array): bigint => Fn.create(b.reduceRight((a, x) => (a << 8n) | BigInt(x), 0n));

function factorScalar(h: Uint8Array): bigint {
	if (h.length !== 32) throw alligatorError("blind-factor", "blinding factor must be 32 bytes long");
	return scalarOf(clampScalar(h));
}

function blindFactor(label: string, kNet: Uint8Array, peer: PeerId, day: number): Uint8Array {
	const d = new Uint8Array(4);
	new DataView(d.buffer).setUint32(0, day);
	return clampScalar(blake2s(concatBytes(utf8.encode(label), peer, d), { key: kNet }));
}

/**
 * `h = clamp(BLAKE2s-256(key = k_net, "dht blind" ‖ peer-id ‖ uint32be(day)))` with
 * `day = floor(Unix time / 86400)` as for mDNS (`mdnsDay`).
 */
export const dhtBlindFactor = (kNet: Uint8Array, peer: PeerId, day: number): Uint8Array => blindFactor("dht blind", kNet, peer, day);

/** The same with `"mainline blind"`: nobody sees that a key in Mainline and one in the own DHT belong together. */
export const mainlineBlindFactor = (kNet: Uint8Array, peer: PeerId, day: number): Uint8Array => blindFactor("mainline blind", kNet, peer, day);

/** The same with `"pkarr blind"` for the own pkarr relays: a key from Mainline finds nothing there. */
export const pkarrBlindFactor = (kNet: Uint8Array, peer: PeerId, day: number): Uint8Array => blindFactor("pkarr blind", kNet, peer, day);

/**
 * `[h]A` for an Ed25519 public key A. Throws for a key that SPEC 1 rejects: with a torsion
 * component the result would depend on whether `h` is reduced modulo L first.
 */
export function blindPublicKey(pk: Uint8Array, h: Uint8Array): Uint8Array {
	const f = factorScalar(h);
	checkEd25519Key(pk);
	return ed25519.Point.fromBytes(pk, false).multiply(f).toBytes();
}

/**
 * Derives the blinded key pair for the blinding factor `h` from the seed: `a' = h·a mod L` and
 * `prefix' = BLAKE2s-256(key = prefix, "alligator/2 blind prefix" ‖ [a']B)`, with `a` and
 * `prefix` as in RFC 8032. The prefix depends on the blinded key, so two blinded keys of a node
 * never use the same nonce, not even for the same message.
 */
export function createBlindedKey(seed: Uint8Array, h: Uint8Array): BlindedKey {
	if (seed.length !== 32) throw alligatorError("seed-length", "seed must be 32 bytes long");
	const f = factorScalar(h);
	const d = sha512(seed);
	const a = Fn.mul(f, scalarOf(clampScalar(d.subarray(0, 32))));
	const publicKey = BASE.multiply(a).toBytes();
	const prefix = blake2s(concatBytes(BLIND_PREFIX_LABEL, publicKey), { key: d.slice(32) });
	return { scalar: Fn.toBytes(a), prefix, publicKey };
}

/**
 * Signs as in RFC 8032, 5.1.6, with `scalar` and `prefix` of the blinded key. The signature is an
 * ordinary Ed25519 signature under `publicKey` (`verifyEd25519`).
 */
export function signBlinded(k: BlindedKey, msg: Uint8Array): Uint8Array {
	const r = scalarOf(sha512(concatBytes(k.prefix, msg)));
	const R = BASE.multiply(r).toBytes();
	const c = scalarOf(sha512(concatBytes(R, k.publicKey, msg)));
	return concatBytes(R, Fn.toBytes(Fn.add(r, Fn.mul(c, Fn.fromBytes(k.scalar)))));
}
