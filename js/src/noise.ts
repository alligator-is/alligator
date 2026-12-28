/**
 * Noise IK (SPEC 4): `Noise_IK_25519_ChaChaPoly_BLAKE2s`, own implementation for this
 * pattern only. States are plain objects, all steps are functions (Noise specification,
 * sections 5.1–5.3).
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { concatBytes, wipe } from "./bytes.ts";
import { alligatorError } from "./errors.ts";
import { noiseHkdf, peerIdX25519, x25519Private, type PeerId, type Profile } from "./identity.ts";
import type { KeyCache } from "./pq.ts";
import type { KeysNow } from "./renewals.ts";

/** Noise protocol name (SPEC 4); the handshake hash starts from it (Noise 5.2). */
export const NOISE_PROTOCOL = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
const MAX_NONCE = 0xffffffffffffffffn;
const EMPTY = new Uint8Array(0);

/** CipherState (Noise 5.1). */
export type CipherState = { k: Uint8Array | undefined; n: bigint };

/** SymmetricState (Noise 5.2). */
export type SymmetricState = { cs: CipherState; ck: Uint8Array; h: Uint8Array };

/** An X25519 key pair. */
export type KeyPair = { secretKey: Uint8Array; publicKey: Uint8Array };

/** HandshakeState for IK (Noise 5.3). */
export type HandshakeState = {
	ss: SymmetricState;
	initiator: boolean;
	s: KeyPair;
	e: KeyPair | undefined;
	rs: Uint8Array | undefined;
	re: Uint8Array | undefined;
	/** Next message: 0 or 1; 2 = done. */
	step: number;
	/** Test vectors only: fixed private ephemeral key. */
	fixedEphemeral: Uint8Array | undefined;
};

/** Keys after the handshake. */
export type Transport = { send: CipherState; recv: CipherState; handshakeHash: Uint8Array };

/**
 * The keys of a network whose `appKey` can be renewed (2.6): which apply now, and who is excluded
 * (a peer ID).
 */
export type NetworkKeys = { now: () => KeysNow; excluded: (peer: PeerId) => boolean };

/**
 * Settings of a handshake: profile and appKey (both go into the prologue), the own seed, and
 * for the initiator the target's peer ID.
 */
export type HandshakeConfig = {
	profile: Profile;
	appKey: string;
	/** Of a node: the keys that apply at the moment (2.6). Then `appKey` counts only for a single handshake. */
	net?: NetworkKeys;
	/** Seed of the own identity; the static X25519 key derives from it. */
	seed: Uint8Array;
	/** Initiator only: peer ID of the target. */
	remote?: PeerId;
	/** Test vectors only. */
	ephemeral?: Uint8Array;
	/** Profile pq only: cache of static ML-KEM keys; missing = shared cache of the process. */
	keys?: KeyCache;
	/**
	 * Test vectors only: randomness for ML-KEM (64 bytes KeyGen, 32 bytes per Encaps, in the
	 * order of the flow).
	 */
	kemRandom?: Uint8Array;
};

/** Any handshake failure; the reasons are not distinguished (SPEC 4). */
function handshakeError() {
	return alligatorError("handshake", "handshake failed");
}

/** `"alligator/2" ‖ 0x00 ‖ UTF-8(profile) ‖ 0x00 ‖ UTF-8(appKey)`. */
export function prologue(profile: Profile, appKey: string): Uint8Array {
	const enc = new TextEncoder();
	return concatBytes(enc.encode("alligator/2"), Uint8Array.of(0), enc.encode(profile), Uint8Array.of(0), enc.encode(appKey));
}

// --- CipherState ---

function nonceBytes(n: bigint): Uint8Array {
	const b = new Uint8Array(12);
	new DataView(b.buffer).setBigUint64(4, n, true);
	return b;
}

/** A CipherState with key `k` (without one, encryption passes data through) and nonce 0 (Noise 5.1). */
export function createCipherState(k?: Uint8Array): CipherState {
	return { k, n: 0n };
}

/**
 * `EncryptWithAd` (Noise 5.1): ChaCha20-Poly1305 with the next nonce; without a key the
 * plaintext is returned unchanged. Throws when the nonces are used up.
 */
export function encryptWithAd(cs: CipherState, ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
	if (!cs.k) return plaintext.slice();
	if (cs.n >= MAX_NONCE) throw alligatorError("nonce", "nonce exhausted");
	const out = chacha20poly1305(cs.k, nonceBytes(cs.n), ad).encrypt(plaintext);
	cs.n++;
	return out;
}

/**
 * `DecryptWithAd` (Noise 5.1): ChaCha20-Poly1305 with the next nonce; without a key the
 * ciphertext is returned unchanged. Throws on a wrong tag or when the nonces are used up.
 */
export function decryptWithAd(cs: CipherState, ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
	if (!cs.k) return ciphertext.slice();
	if (cs.n >= MAX_NONCE) throw alligatorError("nonce", "nonce exhausted");
	const out = chacha20poly1305(cs.k, nonceBytes(cs.n), ad).decrypt(ciphertext);
	cs.n++;
	return out;
}

/**
 * The connection has ended: overwrites both keys (SPEC 5.1). Nothing can be encrypted or decrypted any
 * more, above all not with a key of zeros.
 */
export function endTransport(t: Transport): void {
	for (const cs of [t.send, t.recv]) {
		cs.n = MAX_NONCE;
		wipe(cs.k);
	}
}

// --- SymmetricState ---

function initializeSymmetric(name: string): SymmetricState {
	const b = new TextEncoder().encode(name);
	const h = b.length <= 32 ? concatBytes(b, new Uint8Array(32 - b.length)) : blake2s(b);
	return { cs: createCipherState(), ck: h.slice(), h };
}

/** Overwrites what it replaces, and `ikm`: nobody needs the result of a DH twice. */
function mixKey(ss: SymmetricState, ikm: Uint8Array): void {
	const [ck, k] = noiseHkdf(ss.ck, ikm, 2) as [Uint8Array, Uint8Array];
	wipe(ss.ck, ss.cs.k, ikm);
	ss.ck = ck;
	ss.cs = createCipherState(k);
}

function mixHash(ss: SymmetricState, data: Uint8Array): void {
	ss.h = blake2s(concatBytes(ss.h, data));
}

function encryptAndHash(ss: SymmetricState, plaintext: Uint8Array): Uint8Array {
	const c = encryptWithAd(ss.cs, ss.h, plaintext);
	mixHash(ss, c);
	return c;
}

function decryptAndHash(ss: SymmetricState, ciphertext: Uint8Array): Uint8Array {
	const p = decryptWithAd(ss.cs, ss.h, ciphertext);
	mixHash(ss, ciphertext);
	return p;
}

function split(ss: SymmetricState): [CipherState, CipherState] {
	const [k1, k2] = noiseHkdf(ss.ck, EMPTY, 2) as [Uint8Array, Uint8Array];
	return [createCipherState(k1), createCipherState(k2)];
}

// --- HandshakeState ---

function keyPair(secretKey: Uint8Array): KeyPair {
	return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

/** DH that aborts on an all-zero result (SPEC 4). */
function dh(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
	let out: Uint8Array;
	try {
		out = x25519.getSharedSecret(secretKey, publicKey);
	} catch {
		throw handshakeError();
	}
	if (out.every((x) => x === 0)) throw handshakeError();
	return out;
}

/** Raw keys instead of seed and peer ID; for tests with third-party vectors (cacophony). */
export type RawHandshakeConfig = {
	initiator: boolean;
	prologue: Uint8Array;
	staticSecret: Uint8Array;
	/** Initiator only: static X25519 key of the target. */
	remoteStatic?: Uint8Array;
	ephemeral?: Uint8Array;
};

/**
 * Starts a handshake from raw keys: prologue, own static X25519 secret and, for the
 * initiator, the target's static key (32 bytes).
 */
export function createHandshakeRaw(r: RawHandshakeConfig): HandshakeState {
	const ss = initializeSymmetric(NOISE_PROTOCOL);
	mixHash(ss, r.prologue);
	const s = keyPair(r.staticSecret);
	if (r.initiator && r.remoteStatic?.length !== 32) throw alligatorError("handshake-config", "initiator needs the static key of the target");
	// Pre-message `<- s`: the responder's static key.
	mixHash(ss, r.initiator ? r.remoteStatic! : s.publicKey);
	return { ss, initiator: r.initiator, s, e: undefined, rs: r.remoteStatic, re: undefined, step: 0, fixedEphemeral: r.ephemeral };
}

function createHandshake(c: HandshakeConfig, initiator: boolean, remoteStatic: Uint8Array | undefined): HandshakeState {
	if (c.seed.length !== 32) throw alligatorError("seed-length", "seed must be 32 bytes long");
	return createHandshakeRaw({ initiator, prologue: prologue(c.profile, c.appKey), staticSecret: x25519Private(c.seed), remoteStatic, ephemeral: c.ephemeral });
}

/** Starts a handshake as initiator; the target is given by its peer ID. */
export function createInitiator(c: HandshakeConfig): HandshakeState {
	if (!c.remote) throw alligatorError("handshake-config", "initiator needs the peer ID of the target");
	return createHandshake(c, true, peerIdX25519(c.remote));
}

/** Starts a handshake as responder; the initiator's identity comes with message 1. */
export function createResponder(c: HandshakeConfig): HandshakeState {
	return createHandshake(c, false, undefined);
}

function generateEphemeral(hs: HandshakeState): KeyPair {
	return keyPair(hs.fixedEphemeral?.slice() ?? x25519.utils.randomSecretKey());
}

function finish(hs: HandshakeState): Transport {
	const [c1, c2] = split(hs.ss);
	hs.step = 2;
	// Whoever reads the memory later must not be able to compute the keys again (SPEC 4).
	wipe(hs.e!.secretKey, hs.ss.ck, hs.ss.cs.k);
	return hs.initiator ? { send: c1, recv: c2, handshakeHash: hs.ss.h } : { send: c2, recv: c1, handshakeHash: hs.ss.h };
}

/**
 * Writes the next handshake message. After message 2 (responder) `transport` is set.
 */
export function writeHandshake(hs: HandshakeState, payload: Uint8Array): { message: Uint8Array; transport?: Transport } {
	try {
		return writeNext(hs, payload);
	} catch (e) {
		hs.step = -1; // as after an error while reading
		throw e;
	}
}

function writeNext(hs: HandshakeState, payload: Uint8Array): { message: Uint8Array; transport?: Transport } {
	const ss = hs.ss;
	if (hs.initiator && hs.step === 0) {
		// -> e, es, s, ss
		const e = (hs.e = generateEphemeral(hs));
		mixHash(ss, e.publicKey);
		mixKey(ss, dh(e.secretKey, hs.rs!));
		const sEnc = encryptAndHash(ss, hs.s.publicKey);
		mixKey(ss, dh(hs.s.secretKey, hs.rs!));
		const p = encryptAndHash(ss, payload);
		hs.step = 1;
		return { message: concatBytes(e.publicKey, sEnc, p) };
	}
	if (!hs.initiator && hs.step === 1) {
		// <- e, ee, se
		const e = (hs.e = generateEphemeral(hs));
		mixHash(ss, e.publicKey);
		mixKey(ss, dh(e.secretKey, hs.re!));
		mixKey(ss, dh(e.secretKey, hs.rs!));
		const p = encryptAndHash(ss, payload);
		return { message: concatBytes(e.publicKey, p), transport: finish(hs) };
	}
	throw handshakeError();
}

/** Reads the next handshake message. After message 2 (initiator) `transport` is set. */
export function readHandshake(hs: HandshakeState, message: Uint8Array): { payload: Uint8Array; transport?: Transport } {
	const ss = hs.ss;
	try {
		if (!hs.initiator && hs.step === 0) {
			if (message.length < 32 + 48 + 16) throw handshakeError();
			hs.re = message.slice(0, 32);
			mixHash(ss, hs.re);
			mixKey(ss, dh(hs.s.secretKey, hs.re));
			hs.rs = decryptAndHash(ss, message.subarray(32, 80));
			mixKey(ss, dh(hs.s.secretKey, hs.rs));
			const payload = decryptAndHash(ss, message.subarray(80));
			hs.step = 1;
			return { payload };
		}
		if (hs.initiator && hs.step === 1) {
			if (message.length < 32 + 16) throw handshakeError();
			hs.re = message.slice(0, 32);
			mixHash(ss, hs.re);
			mixKey(ss, dh(hs.e!.secretKey, hs.re));
			mixKey(ss, dh(hs.s.secretKey, hs.re));
			const payload = decryptAndHash(ss, message.subarray(32));
			return { payload, transport: finish(hs) };
		}
	} catch {
		hs.step = -1;
		throw handshakeError();
	}
	throw handshakeError();
}

/**
 * Reads message 1 as responder of a network with several keys (2.6): the first of `appKeys` that
 * fits. The `appKey` goes only into the hash and not into the key of the message, so a further one
 * costs a hash and a check of 48 bytes, no DH. If none fits, it fails like any wrong key.
 */
export function readFirstMessage(c: HandshakeConfig, appKeys: string[], message: Uint8Array): { hs: HandshakeState; payload: Uint8Array; appKey: string } {
	const hs = createResponder(c);
	if (message.length < 32 + 48 + 16) throw handshakeError();
	const re = (hs.re = message.slice(0, 32));
	const es = dh(hs.s.secretKey, re);
	const start = initializeSymmetric(NOISE_PROTOCOL);
	const h0 = start.h;
	mixKey(start, es);
	for (const appKey of appKeys) {
		const ss: SymmetricState = { cs: createCipherState(start.cs.k), ck: start.ck, h: h0 };
		for (const x of [prologue(c.profile, appKey), hs.s.publicKey, re]) mixHash(ss, x);
		let rs: Uint8Array;
		try {
			rs = decryptAndHash(ss, message.subarray(32, 80));
		} catch {
			continue;
		}
		try {
			mixKey(ss, dh(hs.s.secretKey, rs));
			const payload = decryptAndHash(ss, message.subarray(80));
			return { hs: { ...hs, ss, rs, step: 1 }, payload, appKey };
		} catch {
			break;
		}
	}
	throw handshakeError();
}

/** Static key of the initiator, as the responder read it from message 1. */
export function remoteStatic(hs: HandshakeState): Uint8Array | undefined {
	return hs.rs;
}
