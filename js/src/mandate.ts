/**
 * Mandate for a partner (SPEC 8.13, PLANUNG DK2 to DK19): a root lets the tokens of another root
 * count within a scope and until a day. Here its form, issuing and checking; same behaviour as
 * go/mandate.go and rust/src/mandate.rs (vectors/mandate.json).
 */
import { sha512 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { base32Decode, base32Encode, concatBytes, equalBytes, lowerText, trimText } from "./bytes.ts";
import { decodeValue, encodeValue, isUint, type Value } from "./cbor.ts";
import { MAX_SCOPE_ENTRIES } from "./config.ts";
import { alligatorError } from "./errors.ts";
import { cosePayload, NAME_PATTERN, parseRootId, type Root, rootIdProfile, signRootCose, verifyRootCose } from "./roots.ts";
import { type BundleMandate, MAX_MANDATE_SIZE } from "./token.ts";

const MANDATE_AAD = new TextEncoder().encode("alligator/2 mandate");
const VERSION = 1;
const NONCE_SIZE = 16;
const DAY_S = 86_400;

export { MAX_MANDATE_SIZE };
/** Most days between `from` and `until`. */
export const MAX_MANDATE_DAYS = 365;
/** Most days in `maxDays`: how long a token of the partner may hold. */
export const MAX_PARTNER_TOKEN_DAYS = 30;
/** `from` may be this much in the future: the clock of the issuer may be ahead. */
export const MANDATE_CLOCK_S = 5 * 60;

/** What tokens of the partner may do: always with `maxDays`, unlike the scope of a root in `roots` (8.12). */
export type MandateScope = { prefixes: string[]; groups: string[]; maxDays: number };

/** Content of a mandate; `from` and `until` are Unix times in seconds. */
export type Mandate = { issuer: Uint8Array; partner: Uint8Array; scope: MandateScope; from: number; until: number; nonce: Uint8Array };

/** A mandate with its ID: SHA-512 of the payload. A revocation names it (8.8). */
export type ReadMandate = { mandate: Mandate; id: Uint8Array };

const invalid = () => alligatorError("mandate", "invalid mandate");

function mandatePayload(m: Mandate): Uint8Array {
	return encodeValue([VERSION, m.issuer, m.partner, [m.scope.prefixes, m.scope.groups, m.scope.maxDays], m.from, m.until, m.nonce]);
}

/** Distinct names that are not empty (8.3), at most `MAX_SCOPE_ENTRIES`. */
function isNameList(v: Value | undefined): v is string[] {
	return Array.isArray(v) && v.length <= MAX_SCOPE_ENTRIES && v.every((x) => typeof x === "string" && x !== "" && NAME_PATTERN.test(x)) && new Set(v).size === v.length;
}

/** A partner never gets methods of the administration, whatever the issuer signed (PLANUNG DK5, DK14). */
const isPartnerPrefix = (p: string): boolean => p !== "admin" && !p.startsWith("admin.");

const isDays = (v: Value | undefined, max: number): v is number => isUint(v) && v >= 1 && v <= max;

function scopeOf(v: Value | undefined): MandateScope | undefined {
	if (!Array.isArray(v) || v.length !== 3) return undefined;
	const [prefixes, groups, maxDays] = v;
	if (!isNameList(prefixes) || !prefixes.every(isPartnerPrefix) || !isNameList(groups) || !isDays(maxDays, MAX_PARTNER_TOKEN_DAYS)) return undefined;
	return prefixes.length + groups.length > 0 ? { prefixes, groups, maxDays } : undefined;
}

/** A root ID in its binary form, otherwise `undefined`. */
function rootIdOf(v: Value | undefined): Uint8Array | undefined {
	try {
		return v instanceof Uint8Array ? parseRootId(v) : undefined;
	} catch {
		return undefined;
	}
}

/** Reads the payload of a mandate strictly as in 8.13; `undefined` if it does not match exactly. */
export function parseMandatePayload(payload: Uint8Array): Mandate | undefined {
	let v: Value;
	try {
		v = decodeValue(payload);
	} catch {
		return undefined;
	}
	if (!Array.isArray(v) || v.length !== 7 || v[0] !== VERSION) return undefined;
	const [, , , , from, until, nonce] = v;
	const [issuer, partner, scope] = [rootIdOf(v[1]), rootIdOf(v[2]), scopeOf(v[3])];
	if (!issuer || !partner || !scope || equalBytes(issuer, partner) || rootIdProfile(issuer) !== rootIdProfile(partner)) return undefined;
	if (!isUint(from) || !isUint(until) || from >= until || until - from > MAX_MANDATE_DAYS * DAY_S) return undefined;
	if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_SIZE) return undefined;
	const m = { issuer, partner, scope, from, until, nonce };
	// decodeValue reads integers as floats (e.g. 1.0) as numbers; the encoding must match exactly.
	return equalBytes(mandatePayload(m), payload) ? m : undefined;
}

/**
 * Reads a mandate without checking its signatures: a node looks at the issuer, the time and the
 * revocations first (8.13). `undefined` if size or form do not match.
 */
export function readMandate(bytes: Uint8Array): ReadMandate | undefined {
	if (bytes.length > MAX_MANDATE_SIZE) return undefined;
	const payload = cosePayload(bytes);
	const mandate = payload && parseMandatePayload(payload);
	return mandate && { mandate, id: sha512(payload) };
}

/** Checks a mandate with its signatures, in profile `pq` with the ML-DSA-65 key of the issuer; throws `mandate`. */
export function verifyMandate(bytes: Uint8Array, issuerPqKey?: Uint8Array): ReadMandate {
	const r = readMandate(bytes);
	if (!r || !verifyRootCose(bytes, r.mandate.issuer, MANDATE_AAD, issuerPqKey)) throw invalid();
	return r;
}

/** What a root signs: without itself; a `nonce` only for vectors, otherwise random. */
export type MandateGrant = Omit<Mandate, "issuer" | "nonce"> & { nonce?: Uint8Array };

/** Issues a mandate, signed as a revocation is (8.8); throws `mandate` for what no node would accept. */
export function signMandate(root: Root, g: MandateGrant, opts: { deterministic?: boolean } = {}): Uint8Array {
	const payload = mandatePayload({ ...g, issuer: root.rootId, nonce: g.nonce ?? randomBytes(NONCE_SIZE) });
	if (!parseMandatePayload(payload)) throw invalid();
	return signRootCose(root, MANDATE_AAD, payload, opts);
}

const PARTNER_PREFIX = new TextEncoder().encode("alligator/2 partner");

/**
 * The ID an issuer revokes to end everything it has given a partner (8.13, PLANUNG DK34): SHA-512 of
 * `"alligator/2 partner" ‖ root ID of the partner`. All mandates of this issuer for the partner stop counting, also
 * those it no longer knows of, and those it signs later.
 */
export function partnerRevocationId(partner: Uint8Array): Uint8Array {
	return sha512(concatBytes(PARTNER_PREFIX, partner));
}

/** Whether a mandate holds at this time (Unix seconds), revocations apart. */
export function mandateHolds(m: Mandate, now: number): boolean {
	return m.from <= now + MANDATE_CLOCK_S && now < m.until;
}

const TEXT_PREFIX = "alm1";

/** Text form of a mandate, as the partner gets it (11.2): `"alm1" ‖ base32(CBOR [mandate, ? issuer-pq-key])`. */
export function mandateText(b: BundleMandate): string {
	return TEXT_PREFIX + base32Encode(encodeValue(b.issuerPqKey ? [b.mandate, b.issuerPqKey] : [b.mandate]));
}

/** Reads the text form (case-insensitive, surrounding whitespace allowed). Only the structure is checked, not the mandate. */
export function parseMandateText(s: string): BundleMandate {
	const l = lowerText(trimText(s));
	const raw = l.startsWith(TEXT_PREFIX) ? base32Decode(l.slice(TEXT_PREFIX.length)) : undefined;
	const v = raw && decodeValue(raw);
	if (!Array.isArray(v) || v.length < 1 || v.length > 2 || !v.every((x) => x instanceof Uint8Array)) throw alligatorError("mandate-text", "invalid text form of mandate");
	const [mandate, issuerPqKey] = v as Uint8Array[];
	return { mandate: mandate!, ...(issuerPqKey ? { issuerPqKey } : {}) };
}
