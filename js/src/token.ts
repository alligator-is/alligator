/**
 * Tokens as a client handles them (SPEC 7.1, 8.7, 8.11): bundle, `token-ref` and the form of
 * `$token`. Without the authorizer and without files, so that the browser can use it (WS21).
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { base32Decode, base32Encode, lowerText, trimText } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";

/** A mandate as it comes along with a token of the partner (8.13), in profile `pq` with the ML-DSA key of its issuer. */
export type BundleMandate = { mandate: Uint8Array; issuerPqKey?: Uint8Array };

/** At most this many mandates come along with a token. */
export const MAX_BUNDLE_MANDATES = 4;

/** A presented token with seal and ML-DSA key of the root (profile `pq`, 8.11); one of a partner with its mandates (8.13). */
export type TokenBundle = { token: Uint8Array; seal?: Uint8Array; rootPqKey?: Uint8Array; mandates?: BundleMandate[] };

/** `token-ref = BLAKE2s-256(token-bytes)[0..16]` (8.7). */
export function tokenRef(token: Uint8Array): Uint8Array {
	return blake2s(token).subarray(0, 16);
}

/** `token-ref`s for the HELLO from own tokens. */
export function tokenRefsOf(bundles: TokenBundle[]): Uint8Array[] {
	return bundles.map((b) => tokenRef(b.token));
}

/** `[token-bytes, ? seal, ? root-pq-key, ? [mandates]]` as with `$token` (7.1, 8.11, 8.13); the list is no `bstr`, so its place is clear. */
export function bundleValue(b: TokenBundle): Value {
	const v: Value[] = [b.token];
	if (b.seal) v.push(b.seal);
	if (b.seal && b.rootPqKey) v.push(b.rootPqKey);
	if (b.mandates?.length) v.push(b.mandates.map((m) => (m.issuerPqKey ? [m.mandate, m.issuerPqKey] : [m.mandate])));
	return v;
}

/** Size of a seal and of an ML-DSA-65 key (8.11). */
const SEAL_SIZE = 3309;
const PQ_KEY_SIZE = 1952;
/** A mandate is at most this large, with its signatures (8.13). */
export const MAX_MANDATE_SIZE = 16 * 1024;

const isBytes = (v: Value | undefined): v is Uint8Array => v instanceof Uint8Array;
const isPart = (v: Value | undefined, size: number): boolean => v === undefined || (isBytes(v) && v.length === size);

/** Token, seal and key: the latter two have a fixed size, so nobody can hide a large file behind a token. */
const isTokenParts = (v: Value[]): v is Uint8Array[] => v.length >= 1 && v.length <= 3 && isBytes(v[0]) && isPart(v[1], SEAL_SIZE) && isPart(v[2], PQ_KEY_SIZE);
const isMandateParts = (v: Value): v is Uint8Array[] => Array.isArray(v) && v.length >= 1 && v.length <= 2 && isBytes(v[0]) && v[0].length <= MAX_MANDATE_SIZE && isPart(v[1], PQ_KEY_SIZE);

/** Reads the response of `$token`; `undefined` if it does not fit. */
export function bundleFromValue(v: Value): TokenBundle | undefined {
	if (!Array.isArray(v)) return undefined;
	const list = Array.isArray(v[v.length - 1]) ? (v[v.length - 1] as Value[]) : undefined;
	const parts = list ? v.slice(0, -1) : v;
	if (!isTokenParts(parts)) return undefined;
	if (list && (list.length < 1 || list.length > MAX_BUNDLE_MANDATES || !list.every(isMandateParts))) return undefined;
	const [token, seal, rootPqKey] = parts;
	const mandates = (list as Uint8Array[][] | undefined)?.map(([mandate, issuerPqKey]) => ({ mandate: mandate!, ...(issuerPqKey ? { issuerPqKey } : {}) }));
	return { token: token!, ...(seal ? { seal } : {}), ...(rootPqKey ? { rootPqKey } : {}), ...(mandates ? { mandates } : {}) };
}

// Text form (SPEC 11.2)

const TOKEN_TEXT_PREFIX = "alt1";

/**
 * `"alt1" ‖ base32(CBOR [token-bytes, ? seal, ? root-pq-key, ? [mandates]])`. Without `rootPqKey` (or with
 * `withKey: false`) the keys are missing; that is only allowed if the recipient already knows them (11.2).
 */
export function tokenText(t: TokenBundle, opts: { withKey?: boolean } = {}): string {
	const b = opts.withKey === false ? { ...t, rootPqKey: undefined, mandates: t.mandates?.map(({ mandate }) => ({ mandate })) } : t;
	return TOKEN_TEXT_PREFIX + base32Encode(encodeValue(bundleValue(b)));
}

/**
 * Reads the text form of a token (`alt1…`, case-insensitive, surrounding whitespace
 * allowed) into token, seal and ML-DSA key. Only the structure is checked, not the token.
 */
export function parseTokenText(s: string): TokenBundle {
	const l = lowerText(trimText(s));
	const raw = l.startsWith(TOKEN_TEXT_PREFIX) ? base32Decode(l.slice(TOKEN_TEXT_PREFIX.length)) : undefined;
	const b = raw ? bundleFromValue(decodeValue(raw)) : undefined;
	if (!b) throw alligatorError("token-text", "invalid text form of token");
	return b;
}
