/** Manifest (SPEC 7): `[* [name, id, kind]]`, sorted bytewise by the UTF-8 of the name. */
import { blake2s } from "@noble/hashes/blake2.js";
import { equalBytes, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { HASH_SIZE } from "./hello.ts";
import type { PeerId } from "./identity.ts";

/** Kinds of a call (SPEC 6). */
export const KIND = { call: 0, input: 1, output: 2, duplex: 3, notify: 4 } as const;
/** IDs of the protocol methods (SPEC 7.1); 0–7 are reserved. */
export const METHOD = { manifest: 0, token: 1, lookup: 2, revocations: 3, describe: 4, present: 5, ping: 6, invite: 7, goaway: 0x100000 } as const;
/** Lowest ID of an application method; 0–7 belong to the protocol (SPEC 7.1). */
export const FIRST_APP_METHOD_ID = 8;
/** IDs 2^20 to 2^21 − 1 also belong to the protocol (PLANUNG EL22): never in a manifest. */
export const PROTOCOL_IDS_HIGH = { first: 2 ** 20, last: 2 ** 21 - 1 } as const;
/** Is the ID one of the protocol (0–7 or 2^20 to 2^21 − 1, SPEC 7)? */
export function isProtocolId(id: number): boolean {
	return id < FIRST_APP_METHOD_ID || (id >= PROTOCOL_IDS_HIGH.first && id <= PROTOCOL_IDS_HIGH.last);
}
/** Upper bound of the manifest cache (PLANUNG S5). */
export const DEFAULT_MANIFEST_CACHE_SIZE = 1000;

/** An entry of the manifest: method name, ID and kind (`KIND`). */
export type Method = { name: string; id: number; kind: number };

const utf8 = new TextEncoder();

function manifestError() {
	return alligatorError("manifest", "invalid manifest");
}

/** Compares names bytewise by UTF-8 (not by UTF-16 like `<` in JS). */
export function compareNames(a: string, b: string): number {
	const x = utf8.encode(a);
	const y = utf8.encode(b);
	const n = Math.min(x.length, y.length);
	for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
	return x.length - y.length;
}

/** What breaks SPEC 7 in these methods, with their names; `undefined`: nothing. */
function methodsFault(methods: Method[]): string | undefined {
	const names = new Set<string>();
	const ids = new Map<number, string>();
	for (const { name, id, kind } of methods) {
		if (typeof name !== "string" || name === "" || name.startsWith("$") || !name.isWellFormed()) return `method name ${JSON.stringify(name)}: not empty and without $ in front`;
		if (names.has(name)) return `two methods are called "${name}"; every name may be used once`;
		if (!Number.isSafeInteger(id) || isProtocolId(id)) return `method "${name}": ID ${id} is not allowed; use ${FIRST_APP_METHOD_ID} or higher`;
		const other = ids.get(id);
		if (other !== undefined) return `methods "${other}" and "${name}" have the same ID ${id}; every ID may be used once`;
		if (!Number.isInteger(kind) || kind < 0 || kind > KIND.notify) return `method "${name}": unknown kind ${kind}`;
		names.add(name);
		ids.set(id, name);
	}
	return undefined;
}

/** Checks the methods, sorts them by name and encodes them canonically; the error names the methods. */
export function encodeManifest(methods: Method[]): Uint8Array {
	const fault = methodsFault(methods);
	if (fault) throw alligatorError("manifest", `invalid manifest: ${fault}`);
	const sorted = [...methods].sort((a, b) => compareNames(a.name, b.name));
	return encodeValue(sorted.map((m) => [m.name, m.id, m.kind]));
}

/** Reads manifest bytes: canonical, strictly sorted, names and IDs unique, IDs from 8 and not 2^20 to 2^21 − 1, kind 0–4. */
export function decodeManifest(b: Uint8Array): Method[] {
	let v: Value;
	try {
		v = decodeValue(b);
	} catch {
		throw manifestError();
	}
	if (!Array.isArray(v)) throw manifestError();
	const out: Method[] = [];
	for (const e of v) {
		if (!Array.isArray(e) || e.length !== 3) throw manifestError();
		const [name, id, kind] = e;
		if (typeof name !== "string" || typeof id !== "number" || typeof kind !== "number") throw manifestError();
		const prev = out.at(-1);
		if (prev && compareNames(prev.name, name) >= 0) throw manifestError();
		out.push({ name, id, kind });
	}
	if (methodsFault(out)) throw manifestError();
	return out;
}

/** manifest-hash = BLAKE2s-256(manifest bytes)[0..16]. */
export function manifestHash(b: Uint8Array): Uint8Array {
	return blake2s(b).subarray(0, HASH_SIZE);
}

/** Checks the result of `$manifest` against the manifest-hash from the HELLO and reads it. */
export function verifyManifest(result: Value, hash: Uint8Array): Method[] {
	if (!(result instanceof Uint8Array)) throw manifestError();
	if (hash.length !== HASH_SIZE || !equalBytes(manifestHash(result), hash)) throw alligatorError("manifest-hash", "manifest-hash does not match");
	return decodeManifest(result);
}

/** Looks up a method by name in the (sorted) manifest. */
export function findMethod(methods: Method[], name: string): Method | undefined {
	let lo = 0;
	let hi = methods.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (compareNames(methods[mid]!.name, name) < 0) lo = mid + 1;
		else hi = mid;
	}
	return methods[lo]?.name === name ? methods[lo] : undefined;
}

/** Cache of checked manifests by (peer ID, manifest-hash) with upper bound and LRU (PLANUNG S5). */
export type ManifestCache = { max: number; entries: Map<string, Method[]> };

/** Creates an empty cache; `max` ≤ 0 means `DEFAULT_MANIFEST_CACHE_SIZE`. */
export function createManifestCache(max = DEFAULT_MANIFEST_CACHE_SIZE): ManifestCache {
	return { max: max > 0 ? max : DEFAULT_MANIFEST_CACHE_SIZE, entries: new Map() };
}

const cacheKey = (peer: PeerId, hash: Uint8Array) => toHex(peer) + ":" + toHex(hash);

/** The cached manifest of the peer with this hash, or `undefined`; marks it as most recently used. */
export function cacheGet(c: ManifestCache, peer: PeerId, hash: Uint8Array): Method[] | undefined {
	const k = cacheKey(peer, hash);
	const m = c.entries.get(k);
	if (m !== undefined) {
		c.entries.delete(k); // to the end = most recently used
		c.entries.set(k, m);
	}
	return m;
}

/** Stores a checked manifest; above `max` the least recently used entries are dropped. */
export function cachePut(c: ManifestCache, peer: PeerId, hash: Uint8Array, methods: Method[]): void {
	const k = cacheKey(peer, hash);
	c.entries.delete(k);
	c.entries.set(k, methods);
	while (c.entries.size > c.max) c.entries.delete(c.entries.keys().next().value!);
}
