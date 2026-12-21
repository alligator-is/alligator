/**
 * Noise IK (SPEC 4): `Noise_IK_25519_ChaChaPoly_BLAKE2s`, eigene Umsetzung nur für dieses
 * Muster. Zustände sind einfache Objekte, alle Schritte sind Funktionen (Noise-Spezifikation,
 * Abschnitte 5.1–5.3).
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { concatBytes } from "./bytes.ts";
import { wireError } from "./errors.ts";
import { noiseHkdf, peerIdX25519, x25519Private, type PeerId, type Profile } from "./identity.ts";
import type { KeyCache } from "./pq.ts";

export const NOISE_PROTOCOL = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
const MAX_NONCE = 0xffffffffffffffffn;
const EMPTY = new Uint8Array(0);

/** CipherState (Noise 5.1). */
export type CipherState = { k: Uint8Array | undefined; n: bigint };

/** SymmetricState (Noise 5.2). */
export type SymmetricState = { cs: CipherState; ck: Uint8Array; h: Uint8Array };

export type KeyPair = { secretKey: Uint8Array; publicKey: Uint8Array };

/** HandshakeState für IK (Noise 5.3). */
export type HandshakeState = {
	ss: SymmetricState;
	initiator: boolean;
	s: KeyPair;
	e: KeyPair | undefined;
	rs: Uint8Array | undefined;
	re: Uint8Array | undefined;
	/** Nächste Nachricht: 0 oder 1; 2 = fertig. */
	step: number;
	/** Nur für Testvektoren: fester privater Ephemeral-Key. */
	fixedEphemeral: Uint8Array | undefined;
};

/** Schlüssel nach dem Handshake. */
export type Transport = { send: CipherState; recv: CipherState; handshakeHash: Uint8Array };

export type HandshakeConfig = {
	profile: Profile;
	appKey: string;
	/** Seed der eigenen Identität; daraus der statische X25519-Schlüssel. */
	seed: Uint8Array;
	/** Nur Initiator: Peer-ID des Ziels. */
	remote?: PeerId;
	/** Nur für Testvektoren. */
	ephemeral?: Uint8Array;
	/** Nur Profil pq: Cache statischer ML-KEM-Schlüssel; fehlt = gemeinsamer Cache des Prozesses. */
	keys?: KeyCache;
	/**
	 * Nur für Testvektoren: Zufall für ML-KEM (64 Byte KeyGen, je 32 Byte Encaps, in der
	 * Reihenfolge des Ablaufs).
	 */
	kemRandom?: Uint8Array;
};

/** Jedes Scheitern des Handshakes; die Gründe werden nicht unterschieden (SPEC 4). */
function handshakeError() {
	return wireError("handshake", "Handshake gescheitert");
}

/** `"alligator-wire/2" ‖ 0x00 ‖ UTF-8(profil) ‖ 0x00 ‖ UTF-8(appKey)`. */
export function prologue(profile: Profile, appKey: string): Uint8Array {
	const enc = new TextEncoder();
	return concatBytes(enc.encode("alligator-wire/2"), Uint8Array.of(0), enc.encode(profile), Uint8Array.of(0), enc.encode(appKey));
}

// --- CipherState ---

function nonceBytes(n: bigint): Uint8Array {
	const b = new Uint8Array(12);
	new DataView(b.buffer).setBigUint64(4, n, true);
	return b;
}

export function createCipherState(k?: Uint8Array): CipherState {
	return { k, n: 0n };
}

export function encryptWithAd(cs: CipherState, ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
	if (!cs.k) return plaintext.slice();
	if (cs.n >= MAX_NONCE) throw wireError("nonce", "Nonce erschöpft");
	const out = chacha20poly1305(cs.k, nonceBytes(cs.n), ad).encrypt(plaintext);
	cs.n++;
	return out;
}

export function decryptWithAd(cs: CipherState, ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
	if (!cs.k) return ciphertext.slice();
	if (cs.n >= MAX_NONCE) throw wireError("nonce", "Nonce erschöpft");
	const out = chacha20poly1305(cs.k, nonceBytes(cs.n), ad).decrypt(ciphertext);
	cs.n++;
	return out;
}

// --- SymmetricState ---

function initializeSymmetric(name: string): SymmetricState {
	const b = new TextEncoder().encode(name);
	const h = b.length <= 32 ? concatBytes(b, new Uint8Array(32 - b.length)) : blake2s(b);
	return { cs: createCipherState(), ck: h.slice(), h };
}

function mixKey(ss: SymmetricState, ikm: Uint8Array): void {
	const [ck, k] = noiseHkdf(ss.ck, ikm, 2) as [Uint8Array, Uint8Array];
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

/** DH mit Abbruch bei einem Ergebnis aus lauter Nullen (SPEC 4). */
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

/** Rohe Schlüssel statt Seed und Peer-ID; für Tests mit fremden Vektoren (cacophony). */
export type RawHandshakeConfig = {
	initiator: boolean;
	prologue: Uint8Array;
	staticSecret: Uint8Array;
	/** Nur Initiator: statischer X25519-Schlüssel des Ziels. */
	remoteStatic?: Uint8Array;
	ephemeral?: Uint8Array;
};

export function createHandshakeRaw(r: RawHandshakeConfig): HandshakeState {
	const ss = initializeSymmetric(NOISE_PROTOCOL);
	mixHash(ss, r.prologue);
	const s = keyPair(r.staticSecret);
	if (r.initiator && r.remoteStatic?.length !== 32) throw wireError("handshake-config", "Initiator braucht den statischen Schlüssel des Ziels");
	// Vor-Nachricht `<- s`: der statische Schlüssel des Responders.
	mixHash(ss, r.initiator ? r.remoteStatic! : s.publicKey);
	return { ss, initiator: r.initiator, s, e: undefined, rs: r.remoteStatic, re: undefined, step: 0, fixedEphemeral: r.ephemeral };
}

function createHandshake(c: HandshakeConfig, initiator: boolean, remoteStatic: Uint8Array | undefined): HandshakeState {
	if (c.seed.length !== 32) throw wireError("seed-length", "Seed muss 32 Byte lang sein");
	return createHandshakeRaw({ initiator, prologue: prologue(c.profile, c.appKey), staticSecret: x25519Private(c.seed), remoteStatic, ephemeral: c.ephemeral });
}

/** Beginnt einen Handshake als Initiator; das Ziel ist durch seine Peer-ID bestimmt. */
export function createInitiator(c: HandshakeConfig): HandshakeState {
	if (!c.remote) throw wireError("handshake-config", "Initiator braucht die Peer-ID des Ziels");
	return createHandshake(c, true, peerIdX25519(c.remote));
}

export function createResponder(c: HandshakeConfig): HandshakeState {
	return createHandshake(c, false, undefined);
}

function generateEphemeral(hs: HandshakeState): KeyPair {
	return keyPair(hs.fixedEphemeral ?? x25519.utils.randomSecretKey());
}

function finish(hs: HandshakeState): Transport {
	const [c1, c2] = split(hs.ss);
	hs.step = 2;
	return hs.initiator ? { send: c1, recv: c2, handshakeHash: hs.ss.h } : { send: c2, recv: c1, handshakeHash: hs.ss.h };
}

/**
 * Schreibt die nächste Handshake-Nachricht. Nach Nachricht 2 (Responder) ist `transport` gesetzt.
 */
export function writeHandshake(hs: HandshakeState, payload: Uint8Array): { message: Uint8Array; transport?: Transport } {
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

/** Liest die nächste Handshake-Nachricht. Nach Nachricht 2 (Initiator) ist `transport` gesetzt. */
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

/** Statischer Schlüssel des Initiators, wie ihn der Responder aus Nachricht 1 gelesen hat. */
export function remoteStatic(hs: HandshakeState): Uint8Array | undefined {
	return hs.rs;
}
