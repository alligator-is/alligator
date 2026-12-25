/** HELLO_I and HELLO_R (SPEC 4, 4.1, Appendix C). Profile pq adds three ML-KEM fields. */
import { equalBytes, fromHex } from "./bytes.ts";
import { decodeValue, encodeValue, isInt, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { parsePeerId, peerIdProfile, peerIdX25519, type PeerId, type Profile } from "./identity.ts";

/** Length of manifest-hash and token-ref. */
export const HASH_SIZE = 16;
/** Hash of the empty manifest `80` (SPEC 7); there is no null hash for "no manifest". */
export const EMPTY_MANIFEST_HASH = fromHex("fc8447d55641beee0c65d385e8d8539a");
/** Number of token-refs to whose size a HELLO is padded from metadata level 1 on. */
export const HELLO_TOKEN_SLOTS = 8;
/** Highest metadata level (SPEC 5.3). */
export const MAX_METADATA_LEVEL = 2;
/** Highest level this implementation supports; level 2 is still missing (SPEC 4). */
export const SUPPORTED_METADATA_LEVEL = 1;
/** Lengths of ek and ct for ML-KEM-768. */
export const KEM_KEY_SIZE = 1184;
/** Length of an ML-KEM-768 ciphertext (ct) in bytes. */
export const KEM_CIPHERTEXT_SIZE = 1088;

/** Content of a HELLO. `peerId` exists only in HELLO_I. */
export type Hello = {
	features: bigint;
	peerId?: PeerId;
	/** If missing, the hash of the empty manifest applies (SPEC 7): the node offers nothing. */
	manifestHash?: Uint8Array;
	tokenRefs: Uint8Array[];
	/** Profile pq only (SPEC 4.1); if `kem` is set, it is encoded in the pq format. HELLO_I: kem-ek, HELLO_R: kem-ct. */
	kem?: Uint8Array;
	/** HELLO_I: kem-ct-r, HELLO_R: kem-ct-i; missing = null. */
	kemStatic?: Uint8Array;
	/** HELLO_I: static-ek-i, HELLO_R: static-ek-r; missing = null. */
	staticEk?: Uint8Array;
};

function helloError() {
	return alligatorError("hello", "invalid HELLO");
}

function valueError() {
	return alligatorError("value", "HELLO not encodable");
}

/** Requested metadata level from features (bits 0–1); 3 is undefined and an error. */
export function metadataLevel(features: bigint): number {
	const l = Number(features & 3n);
	if (l > MAX_METADATA_LEVEL) throw helloError();
	return l;
}

/** Sets bits 0–1 of features to level. */
export function withMetadataLevel(features: bigint, level: number): bigint {
	return (features & ~3n) | BigInt(level);
}

/**
 * Bit 2 of `features` in HELLO_I: this connection only asks a question (e.g. the probe for the
 * public address of a port, 12.4) and closes again; it never competes with others (5.2).
 */
export const FEATURE_PROBE = 4n;

/**
 * Bit 3 of `features`: this node is a relay with guests (12.3, PLANUNG RF2). It answers
 * `node.relay.connect` (ID 64) and, if it offers it, `node.nat.observed` (ID 59) also for
 * peers that are not admitted, under exactly these IDs.
 */
export const FEATURE_GUESTS = 8n;

/** Bit 4 of `features`: this node compares renewals of the network key with `node.key.sync` (2.6), under exactly the ID 94. */
export const FEATURE_KEY_SYNC = 16n;
/** Bit 5 of `features`, only with bit 4: it has renewals already. */
export const FEATURE_RENEWED = 32n;

/** Applied metadata level: maximum of own level and the level requested by the remote side. */
export function appliedLevel(own: bigint, remote: bigint): number {
	return Math.max(metadataLevel(own), metadataLevel(remote));
}

/**
 * Encodes HELLO_I (`initiator`) or HELLO_R. From metadata level 1 on, the list of
 * token-refs is mandatory, and `pad` pads to the size of 8 token-refs.
 */
export function encodeHello(h: Hello, initiator: boolean): Uint8Array {
	const level = metadataLevel(h.features);
	const mh = h.manifestHash ?? EMPTY_MANIFEST_HASH;
	if (mh.length !== HASH_SIZE) throw alligatorError("value", `HELLO: manifestHash must have ${HASH_SIZE} bytes (whoever offers nothing omits it: hash of the empty manifest)`);
	if (h.tokenRefs.some((r) => r.length !== HASH_SIZE)) throw valueError();
	const pq = h.kem !== undefined;
	let tail: Value[] = []; // ML-KEM fields after the list of token-refs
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
	const need = target - encodeValue([...v, refs, ...tail]).length; // pad including head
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
 * Reads HELLO_I (`initiator`) or HELLO_R of the profile and checks it per Appendix C. Whether the
 * peer ID matches the static key is checked by `checkHelloI`; the ML-KEM keys themselves
 * are only checked by the handshake (SPEC 4.1).
 */
export function decodeHello(b: Uint8Array, initiator: boolean, profile: Profile = "classic"): Hello {
	let v: Value;
	try {
		v = decodeValue(b);
	} catch {
		throw helloError();
	}
	const fixed = (initiator ? 3 : 2) + (profile === "pq" ? 4 : 0); // pq: list and three ML-KEM fields
	if (!Array.isArray(v) || v.length < fixed || v.length > fixed + 2) throw helloError();
	const f = v[0];
	if (!isInt(f) || f < 0) throw helloError();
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

/** Checks at the responder that the peer ID in HELLO_I matches the static key `rs` (SPEC 4). */
export function checkHelloI(h: Hello, rs: Uint8Array): void {
	if (!h.peerId || !equalBytes(peerIdX25519(h.peerId), rs)) throw helloError();
}
