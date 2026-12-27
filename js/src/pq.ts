/**
 * Profile pq (SPEC 4.1): three ML-KEM-768 exchanges in the HELLO payloads and new
 * transport keys. Plus the cache of checked static keys. Only data and
 * functions.
 */
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { concatBytes, toHex, wipe } from "./bytes.ts";
import { alligatorError } from "./errors.ts";
import type { Hello } from "./hello.ts";
import { noiseHkdf, verifyStaticKey, type Identity, type PeerId } from "./identity.ts";
import { createCipherState, type HandshakeConfig, type Transport } from "./noise.ts";

/** Limit of the static key cache (SPEC 9.2). */
export const DEFAULT_KEY_CACHE_SIZE = 10_000;
const PQ_LABEL = new TextEncoder().encode("alligator/2 pq");

/** Static keys by peer ID; the least recently used one is evicted. */
export type KeyCache = {
	max: number;
	tick: number;
	keys: Map<string, { ek: Uint8Array; used: number; knowsUs: boolean }>;
};

/** Creates an empty cache of static keys; `max` ≤ 0 means `DEFAULT_KEY_CACHE_SIZE`. */
export function createKeyCache(max = DEFAULT_KEY_CACHE_SIZE): KeyCache {
	return { max: max > 0 ? max : DEFAULT_KEY_CACHE_SIZE, tick: 0, keys: new Map() };
}

/** Applies to connections without their own cache in the configuration. */
const defaultKeys = createKeyCache();

/** The cache that handshakes with this configuration use. */
export function keyCacheOf(cfg: HandshakeConfig): KeyCache {
	return cfg.keys ?? defaultKeys;
}
const keyCache = keyCacheOf;

/** Removes a peer's static key (deletion, 13.4); `false` if there was none. */
export function forgetStaticKey(c: KeyCache, p: PeerId): boolean {
	return c.keys.delete(toHex(p));
}

/** Cached static key of a peer or `undefined`. */
export function cachedStaticKey(c: KeyCache, p: PeerId): Uint8Array | undefined {
	const e = c.keys.get(toHex(p));
	if (e) e.used = ++c.tick;
	return e?.ek;
}

/** Checks a static key against the hash in the peer ID and against FIPS 203 and stores it. */
export function storeStaticKey(c: KeyCache, p: PeerId, ek: Uint8Array): void {
	verifyStaticKey(p, ek);
	try {
		ml_kem768.encapsulate(ek); // length and modulus check
	} catch {
		throw alligatorError("static-key-hash", "invalid static ML-KEM key");
	}
	const k = toHex(p);
	const e = c.keys.get(k);
	if (e) {
		e.used = ++c.tick;
		return;
	}
	if (c.keys.size >= c.max) {
		let oldest: string | undefined;
		let min = Infinity;
		for (const [key, x] of c.keys) if (x.used < min) [oldest, min] = [key, x.used];
		c.keys.delete(oldest!);
	}
	c.keys.set(k, { ek: ek.slice(), used: ++c.tick, knowsUs: false });
}

/** Peer `p` knows the own static key; static-ek-i is no longer sent along. */
export function markKeyKnown(c: KeyCache, p: PeerId, known = true): void {
	const e = c.keys.get(toHex(p));
	if (e) e.knowsUs = known;
}

function knowsUs(c: KeyCache, p: PeerId): boolean {
	return c.keys.get(toHex(p))?.knowsUs ?? false;
}

/** Randomness for ML-KEM: from `cfg.kemRandom` (test vectors only, in order) or from the system. */
export type KemRandom = { take(n: number): Uint8Array };

/**
 * Source of randomness for the ML-KEM steps of a handshake: from the system, or for test
 * vectors from `cfg.kemRandom` in order (throws when it runs out).
 */
export function kemRandom(cfg: HandshakeConfig): KemRandom {
	let off = 0;
	return {
		take(n) {
			if (!cfg.kemRandom) return crypto.getRandomValues(new Uint8Array(n));
			const b = cfg.kemRandom.slice(off, off + n);
			off += n;
			if (b.length !== n) throw alligatorError("handshake", "kemRandom too short");
			return b;
		},
	};
}

function encapsulate(ek: Uint8Array, rnd: KemRandom): { ss: Uint8Array; ct: Uint8Array } {
	const m = rnd.take(32); // whoever has it can compute the secret
	const { cipherText, sharedSecret } = ml_kem768.encapsulate(ek, m); // checks ek (FIPS 203)
	wipe(m);
	return { ss: sharedSecret, ct: cipherText };
}

/** The responder's static key was fetched; reconnect. */
export const STATIC_KEY_FETCHED = "static-key-fetched";
/** The responder does not know the initiator's static key; reconnect with static-ek-i. */
export const STATIC_KEY_WANTED = "static-key-wanted";
/** The responder's static key does not fit the hash in the peer ID: the peer ID is wrong, reconnecting does not help. */
export const STATIC_KEY_HASH = "static-key-hash";

/**
 * State of the initiator between HELLO_I and HELLO_R: the ephemeral ML-KEM decapsulation key
 * and `ss-r` if it encapsulated to the responder's static key (SPEC 4.1).
 */
export type PqInitiator = { dk: Uint8Array; ssR?: Uint8Array };

/** Sets the ML-KEM fields in HELLO_I. `sendOwn` forces static-ek-i. */
export function pqHelloI(cfg: HandshakeConfig, id: Identity, h: Hello, rnd: KemRandom, sendOwn: boolean): PqInitiator {
	const seed = rnd.take(64);
	const { publicKey, secretKey } = ml_kem768.keygen(seed);
	wipe(seed);
	h.kem = publicKey;
	const st: PqInitiator = { dk: secretKey };
	const keys = keyCache(cfg);
	const ekR = cachedStaticKey(keys, cfg.remote!);
	if (ekR) {
		const { ss, ct } = encapsulate(ekR, rnd);
		st.ssR = ss;
		h.kemStatic = ct;
		// Without ek-r it is only a fetch; static-ek-i is of no use then (SPEC 4.1).
		if (sendOwn || !knowsUs(keys, cfg.remote!)) h.staticEk = id.mlkem!.publicKey;
	}
	return st;
}

/** Evaluates HELLO_R and derives the transport keys anew. */
export function pqFinishInitiator(cfg: HandshakeConfig, id: Identity, st: PqInitiator, r: Hello, t: Transport): void {
	const keys = keyCache(cfg);
	if (!st.ssR) {
		// Fetch: the responder sends its static key and closes.
		if (!r.staticEk) throw alligatorError("hello", "static-ek-r missing");
		storeStaticKey(keys, cfg.remote!, r.staticEk);
		throw alligatorError(STATIC_KEY_FETCHED, "static key of the responder fetched, reconnect");
	}
	if (r.staticEk) throw alligatorError("hello", "unexpected static-ek-r");
	if (!r.kemStatic) {
		markKeyKnown(keys, cfg.remote!, false);
		throw alligatorError(STATIC_KEY_WANTED, "responder needs the static key, reconnect");
	}
	const ssE = ml_kem768.decapsulate(r.kem!, st.dk);
	const ssI = ml_kem768.decapsulate(r.kemStatic, id.mlkem!.secretKey);
	wipe(st.dk);
	rekey(t, true, ssE, st.ssR, ssI);
	markKeyKnown(keys, cfg.remote!);
}

/** Result of the responder; `undefined`: the connection only serves the fetch and is closed. */
export type PqResponse = { ssE: Uint8Array; ssR: Uint8Array; ssI: Uint8Array } | undefined;

/** Checks the ML-KEM fields in HELLO_I and sets them in HELLO_R. */
export function pqHelloR(cfg: HandshakeConfig, id: Identity, hi: Hello, r: Hello, rnd: KemRandom): PqResponse {
	const keys = keyCache(cfg);
	if (hi.staticEk) storeStaticKey(keys, hi.peerId!, hi.staticEk);
	const e = encapsulate(hi.kem!, rnd); // checks kem-ek
	r.kem = e.ct;
	if (!hi.kemStatic) {
		r.staticEk = id.mlkem!.publicKey; // fetch of static-ek-r
		return undefined;
	}
	const ssR = ml_kem768.decapsulate(hi.kemStatic, id.mlkem!.secretKey);
	const ekI = hi.staticEk ?? cachedStaticKey(keys, hi.peerId!);
	if (!ekI) return undefined; // kem-ct-i = null: the initiator reconnects with static-ek-i
	const i = encapsulate(ekI, rnd);
	r.kemStatic = i.ct;
	return { ssE: e.ss, ssR, ssI: i.ss };
}

/** `(k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)` (SPEC 4.1). */
export function rekey(t: Transport, initiator: boolean, ssE: Uint8Array, ssR: Uint8Array, ssI: Uint8Array): void {
	const [c1, c2] = initiator ? [t.send, t.recv] : [t.recv, t.send]; // c1: Initiator → Responder
	const ikm = concatBytes(PQ_LABEL, c1.k!, c2.k!, ssE, ssR, ssI);
	const [k1, k2] = noiseHkdf(t.handshakeHash, ikm, 2);
	wipe(ikm, c1.k, c2.k, ssE, ssR, ssI);
	const n1 = createCipherState(k1);
	const n2 = createCipherState(k2);
	[t.send, t.recv] = initiator ? [n1, n2] : [n2, n1];
}
