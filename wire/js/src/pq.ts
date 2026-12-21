/**
 * Profil pq (SPEC 4.1): drei ML-KEM-768-Austausche in den HELLO-Payloads und neue
 * Transport-Schlüssel. Dazu der Cache geprüfter statischer Schlüssel. Nur Daten und
 * Funktionen.
 */
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { randomBytes } from "node:crypto";
import { concatBytes, toHex } from "./bytes.ts";
import { wireError } from "./errors.ts";
import type { Hello } from "./hello.ts";
import { noiseHkdf, verifyStaticKey, type Identity, type PeerId } from "./identity.ts";
import { createCipherState, type HandshakeConfig, type Transport } from "./noise.ts";

/** Grenze des Caches statischer Schlüssel (SPEC 9.2). */
export const DEFAULT_KEY_CACHE_SIZE = 10_000;
const PQ_LABEL = new TextEncoder().encode("alligator-wire/2 pq");

/** Statische Schlüssel nach Peer-ID; verdrängt wird der am längsten nicht benutzte. */
export type KeyCache = {
	max: number;
	tick: number;
	keys: Map<string, { ek: Uint8Array; used: number; knowsUs: boolean }>;
};

export function createKeyCache(max = DEFAULT_KEY_CACHE_SIZE): KeyCache {
	return { max: max > 0 ? max : DEFAULT_KEY_CACHE_SIZE, tick: 0, keys: new Map() };
}

/** Gilt für Verbindungen ohne eigenen Cache in der Konfiguration. */
const defaultKeys = createKeyCache();

/** Der Cache, den Handshakes mit dieser Konfiguration benutzen. */
export function keyCacheOf(cfg: HandshakeConfig): KeyCache {
	return cfg.keys ?? defaultKeys;
}
const keyCache = keyCacheOf;

/** Entfernt den statischen Schlüssel eines Peers (Löschung, 14.4); `false`, wenn keiner da war. */
export function forgetStaticKey(c: KeyCache, p: PeerId): boolean {
	return c.keys.delete(toHex(p));
}

/** Gecachter statischer Schlüssel eines Peers oder `undefined`. */
export function cachedStaticKey(c: KeyCache, p: PeerId): Uint8Array | undefined {
	const e = c.keys.get(toHex(p));
	if (e) e.used = ++c.tick;
	return e?.ek;
}

/** Prüft einen statischen Schlüssel gegen den Hash in der Peer-ID und gegen FIPS 203 und speichert ihn. */
export function storeStaticKey(c: KeyCache, p: PeerId, ek: Uint8Array): void {
	verifyStaticKey(p, ek);
	try {
		ml_kem768.encapsulate(ek); // Länge und Modulus-Prüfung
	} catch {
		throw wireError("static-key-hash", "ungültiger statischer ML-KEM-Schlüssel");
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

/** Peer `p` kennt den eigenen statischen Schlüssel; static-ek-i wird nicht mehr mitgesendet. */
export function markKeyKnown(c: KeyCache, p: PeerId, known = true): void {
	const e = c.keys.get(toHex(p));
	if (e) e.knowsUs = known;
}

function knowsUs(c: KeyCache, p: PeerId): boolean {
	return c.keys.get(toHex(p))?.knowsUs ?? false;
}

/** Zufall für ML-KEM: aus `cfg.kemRandom` (nur Testvektoren, der Reihe nach) oder vom System. */
export type KemRandom = { take(n: number): Uint8Array };

export function kemRandom(cfg: HandshakeConfig): KemRandom {
	let off = 0;
	return {
		take(n) {
			if (!cfg.kemRandom) return randomBytes(n);
			const b = cfg.kemRandom.slice(off, off + n);
			off += n;
			if (b.length !== n) throw wireError("handshake", "kemRandom zu kurz");
			return b;
		},
	};
}

function encapsulate(ek: Uint8Array, rnd: KemRandom): { ss: Uint8Array; ct: Uint8Array } {
	const { cipherText, sharedSecret } = ml_kem768.encapsulate(ek, rnd.take(32)); // prüft ek (FIPS 203)
	return { ss: sharedSecret, ct: cipherText };
}

/** Der statische Schlüssel des Responders wurde abgerufen; neu verbinden. */
export const STATIC_KEY_FETCHED = "static-key-fetched";
/** Der Responder kennt den statischen Schlüssel des Initiators nicht; mit static-ek-i neu verbinden. */
export const STATIC_KEY_WANTED = "static-key-wanted";

export type PqInitiator = { dk: Uint8Array; ssR?: Uint8Array };

/** Setzt die ML-KEM-Felder in HELLO_I. `sendOwn` erzwingt static-ek-i. */
export function pqHelloI(cfg: HandshakeConfig, id: Identity, h: Hello, rnd: KemRandom, sendOwn: boolean): PqInitiator {
	const { publicKey, secretKey } = ml_kem768.keygen(rnd.take(64));
	h.kem = publicKey;
	const st: PqInitiator = { dk: secretKey };
	const keys = keyCache(cfg);
	const ekR = cachedStaticKey(keys, cfg.remote!);
	if (ekR) {
		const { ss, ct } = encapsulate(ekR, rnd);
		st.ssR = ss;
		h.kemStatic = ct;
		// Ohne ek-r ist es nur ein Abruf; static-ek-i nützt dann nichts (SPEC 4.1).
		if (sendOwn || !knowsUs(keys, cfg.remote!)) h.staticEk = id.mlkem!.publicKey;
	}
	return st;
}

/** Wertet HELLO_R aus und leitet die Transport-Schlüssel neu ab. */
export function pqFinishInitiator(cfg: HandshakeConfig, id: Identity, st: PqInitiator, r: Hello, t: Transport): void {
	const keys = keyCache(cfg);
	if (!st.ssR) {
		// Abruf: der Responder schickt seinen statischen Schlüssel und schließt.
		if (!r.staticEk) throw wireError("hello", "static-ek-r fehlt");
		storeStaticKey(keys, cfg.remote!, r.staticEk);
		throw wireError(STATIC_KEY_FETCHED, "statischer Schlüssel des Responders abgerufen, neu verbinden");
	}
	if (r.staticEk) throw wireError("hello", "unerwartetes static-ek-r");
	if (!r.kemStatic) {
		markKeyKnown(keys, cfg.remote!, false);
		throw wireError(STATIC_KEY_WANTED, "Responder braucht den statischen Schlüssel, neu verbinden");
	}
	const ssE = ml_kem768.decapsulate(r.kem!, st.dk);
	const ssI = ml_kem768.decapsulate(r.kemStatic, id.mlkem!.secretKey);
	st.dk.fill(0);
	rekey(t, true, ssE, st.ssR, ssI);
	markKeyKnown(keys, cfg.remote!);
}

/** Ergebnis des Responders; `undefined`: die Verbindung dient nur dem Abruf und wird geschlossen. */
export type PqResponse = { ssE: Uint8Array; ssR: Uint8Array; ssI: Uint8Array } | undefined;

/** Prüft die ML-KEM-Felder in HELLO_I und setzt sie in HELLO_R. */
export function pqHelloR(cfg: HandshakeConfig, id: Identity, hi: Hello, r: Hello, rnd: KemRandom): PqResponse {
	const keys = keyCache(cfg);
	if (hi.staticEk) storeStaticKey(keys, hi.peerId!, hi.staticEk);
	const e = encapsulate(hi.kem!, rnd); // prüft kem-ek
	r.kem = e.ct;
	if (!hi.kemStatic) {
		r.staticEk = id.mlkem!.publicKey; // Abruf von static-ek-r
		return undefined;
	}
	const ssR = ml_kem768.decapsulate(hi.kemStatic, id.mlkem!.secretKey);
	const ekI = hi.staticEk ?? cachedStaticKey(keys, hi.peerId!);
	if (!ekI) return undefined; // kem-ct-i = null: der Initiator baut mit static-ek-i neu auf
	const i = encapsulate(ekI, rnd);
	r.kemStatic = i.ct;
	return { ssE: e.ss, ssR, ssI: i.ss };
}

/** `(k1', k2') = HKDF(h, "alligator-wire/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)` (SPEC 4.1). */
export function rekey(t: Transport, initiator: boolean, ssE: Uint8Array, ssR: Uint8Array, ssI: Uint8Array): void {
	const [c1, c2] = initiator ? [t.send, t.recv] : [t.recv, t.send]; // c1: Initiator → Responder
	const ikm = concatBytes(PQ_LABEL, c1.k!, c2.k!, ssE, ssR, ssI);
	const [k1, k2] = noiseHkdf(t.handshakeHash, ikm, 2);
	ikm.fill(0);
	for (const x of [c1.k!, c2.k!, ssE, ssR, ssI]) x.fill(0);
	const n1 = createCipherState(k1);
	const n2 = createCipherState(k2);
	[t.send, t.recv] = initiator ? [n1, n2] : [n2, n1];
}
