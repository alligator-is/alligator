/** HELLO_I und HELLO_R (SPEC 4, 4.1, Anhang C). Im Profil pq kommen drei ML-KEM-Felder dazu. */
import { equalBytes, fromHex } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { wireError } from "./errors.ts";
import { parsePeerId, peerIdProfile, peerIdX25519, type PeerId, type Profile } from "./identity.ts";

/** Länge von manifest-hash und token-ref. */
export const HASH_SIZE = 16;
/** Hash des leeren Manifests `80` (SPEC 7); es gibt keinen Null-Hash für „kein Manifest“. */
export const EMPTY_MANIFEST_HASH = fromHex("fc8447d55641beee0c65d385e8d8539a");
/** Zahl der token-refs, auf deren Größe ein HELLO ab Metadaten-Stufe 1 aufgefüllt wird. */
export const HELLO_TOKEN_SLOTS = 8;
/** Höchste Metadaten-Stufe (SPEC 5.3). */
export const MAX_METADATA_LEVEL = 2;
/** Höchste Stufe, die diese Implementierung umsetzt; Stufe 2 fehlt noch (SPEC 4). */
export const SUPPORTED_METADATA_LEVEL = 1;
/** Längen von ek und ct bei ML-KEM-768. */
export const KEM_KEY_SIZE = 1184;
export const KEM_CIPHERTEXT_SIZE = 1088;

/** Inhalt eines HELLO. `peerId` gibt es nur in HELLO_I. */
export type Hello = {
	features: bigint;
	peerId?: PeerId;
	/** Fehlt es, gilt der Hash des leeren Manifests (SPEC 7): Der Knoten bietet nichts an. */
	manifestHash?: Uint8Array;
	tokenRefs: Uint8Array[];
	/** Nur Profil pq (SPEC 4.1); ist `kem` gesetzt, wird im Format pq codiert. HELLO_I: kem-ek, HELLO_R: kem-ct. */
	kem?: Uint8Array;
	/** HELLO_I: kem-ct-r, HELLO_R: kem-ct-i; fehlt = null. */
	kemStatic?: Uint8Array;
	/** HELLO_I: static-ek-i, HELLO_R: static-ek-r; fehlt = null. */
	staticEk?: Uint8Array;
};

function helloError() {
	return wireError("hello", "ungültiges HELLO");
}

function valueError() {
	return wireError("value", "HELLO nicht codierbar");
}

/** Gewünschte Metadaten-Stufe aus features (Bits 0–1); 3 ist nicht definiert und ein Fehler. */
export function metadataLevel(features: bigint): number {
	const l = Number(features & 3n);
	if (l > MAX_METADATA_LEVEL) throw helloError();
	return l;
}

/** Setzt die Bits 0–1 von features auf level. */
export function withMetadataLevel(features: bigint, level: number): bigint {
	return (features & ~3n) | BigInt(level);
}

/** Angewandte Metadaten-Stufe: Maximum aus eigener und gewünschter Stufe der Gegenseite. */
export function appliedLevel(own: bigint, remote: bigint): number {
	return Math.max(metadataLevel(own), metadataLevel(remote));
}

/**
 * Codiert HELLO_I (`initiator`) oder HELLO_R. Ab Metadaten-Stufe 1 ist die Liste der
 * token-refs Pflicht, und `pad` füllt auf die Größe von 8 token-refs auf.
 */
export function encodeHello(h: Hello, initiator: boolean): Uint8Array {
	const level = metadataLevel(h.features);
	const mh = h.manifestHash ?? EMPTY_MANIFEST_HASH;
	if (mh.length !== HASH_SIZE) throw wireError("value", `HELLO: manifestHash muss ${HASH_SIZE} Byte haben (wer nichts anbietet, lässt es weg: Hash des leeren Manifests)`);
	if (h.tokenRefs.some((r) => r.length !== HASH_SIZE)) throw valueError();
	const pq = h.kem !== undefined;
	let tail: Value[] = []; // ML-KEM-Felder nach der Liste der token-refs
	if (pq) {
		if (!kemSizesOk(h, initiator)) throw valueError();
		tail = [h.kem!, h.kemStatic ?? null, h.staticEk ?? null];
	} else if (h.kemStatic || h.staticEk) throw valueError();
	const v: Value[] = [h.features];
	if (initiator) {
		if (!h.peerId || (peerIdProfile(h.peerId) === "pq") !== pq) throw valueError();
		v.push(h.peerId);
	}
	v.push(mh);
	const refs: Value[] = [...h.tokenRefs];
	if (level === 0) return encodeValue(refs.length > 0 || pq ? [...v, refs, ...tail] : v);
	if (refs.length > HELLO_TOKEN_SLOTS) throw valueError();
	const full = Array.from({ length: HELLO_TOKEN_SLOTS }, () => new Uint8Array(HASH_SIZE));
	const target = encodeValue([...v, full, ...tail, new Uint8Array(0)]).length;
	const need = target - encodeValue([...v, refs, ...tail]).length; // pad samt Kopf
	const padLen = need - 1 >= 24 ? need - 2 : need - 1;
	const b = encodeValue([...v, refs, ...tail, new Uint8Array(padLen)]);
	if (b.length !== target) throw valueError();
	return b;
}

function kemSizesOk(h: Hello, initiator: boolean): boolean {
	return (
		h.kem?.length === (initiator ? KEM_KEY_SIZE : KEM_CIPHERTEXT_SIZE) &&
		(h.kemStatic === undefined || h.kemStatic.length === KEM_CIPHERTEXT_SIZE) &&
		(h.staticEk === undefined || h.staticEk.length === KEM_KEY_SIZE)
	);
}

/**
 * Liest HELLO_I (`initiator`) oder HELLO_R des Profils und prüft es nach Anhang C. Ob die
 * Peer-ID zum statischen Schlüssel passt, prüft `checkHelloI`; die ML-KEM-Schlüssel selbst
 * prüft erst der Handshake (SPEC 4.1).
 */
export function decodeHello(b: Uint8Array, initiator: boolean, profile: Profile = "classic"): Hello {
	let v: Value;
	try {
		v = decodeValue(b);
	} catch {
		throw helloError();
	}
	const fixed = (initiator ? 3 : 2) + (profile === "pq" ? 4 : 0); // pq: Liste und drei ML-KEM-Felder
	if (!Array.isArray(v) || v.length < fixed || v.length > fixed + 2) throw helloError();
	const f = v[0];
	if (!(typeof f === "number" && Number.isInteger(f) && f >= 0) && !(typeof f === "bigint" && f >= 0n)) throw helloError();
	const features = BigInt(f);
	const level = metadataLevel(features);
	let i = 1;
	let peerId: PeerId | undefined;
	if (initiator) {
		if (!(v[1] instanceof Uint8Array)) throw helloError();
		try {
			peerId = parsePeerId(v[1]);
		} catch {
			throw helloError();
		}
		if (peerIdProfile(peerId) !== profile) throw helloError();
		i = 2;
	}
	const manifestHash = v[i];
	if (!(manifestHash instanceof Uint8Array) || manifestHash.length !== HASH_SIZE) throw helloError();
	let rest = v.slice(i + 1);
	const tokenRefs: Uint8Array[] = [];
	if (Array.isArray(rest[0])) {
		for (const r of rest[0]) {
			if (!(r instanceof Uint8Array) || r.length !== HASH_SIZE) throw helloError();
			tokenRefs.push(r);
		}
		rest = rest.slice(1);
	} else if (profile === "pq") throw helloError();
	const kem: Pick<Hello, "kem" | "kemStatic" | "staticEk"> = {};
	if (profile === "pq") {
		const [k, s, e] = rest as [Value, Value, Value];
		const bytesOrNull = (x: Value) => x === null || (x instanceof Uint8Array && x.length > 0);
		if (!(k instanceof Uint8Array) || !bytesOrNull(s) || !bytesOrNull(e)) throw helloError();
		kem.kem = k;
		if (s !== null) kem.kemStatic = s as Uint8Array;
		if (e !== null) kem.staticEk = e as Uint8Array;
		if (!kemSizesOk(kem as Hello, initiator)) throw helloError();
		rest = rest.slice(3);
	}
	if (rest.length > 1 || (rest.length === 1 && !(rest[0] instanceof Uint8Array))) throw helloError();
	if (level > 0 && (rest.length !== 1 || v.length !== fixed + (profile === "pq" ? 1 : 2))) throw helloError();
	return peerId ? { features, peerId, manifestHash, tokenRefs, ...kem } : { features, manifestHash, tokenRefs, ...kem };
}

/** Prüft beim Responder, dass die Peer-ID in HELLO_I zum statischen Schlüssel `rs` passt (SPEC 4). */
export function checkHelloI(h: Hello, rs: Uint8Array): void {
	if (!h.peerId || !equalBytes(peerIdX25519(h.peerId), rs)) throw helloError();
}
