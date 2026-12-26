/**
 * Tokens as a client handles them (SPEC 7.1, 8.7, 8.11): bundle, `token-ref` and the form of
 * `$token`. Without the authorizer and without files, so that the browser can use it (WS21).
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { base32Decode, base32Encode, lowerText, trimText } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";

/** A presented token with seal and ML-DSA key of the root (profile `pq`, 8.11). */
export type TokenBundle = { token: Uint8Array; seal?: Uint8Array; rootPqKey?: Uint8Array };

/** `token-ref = BLAKE2s-256(token-bytes)[0..16]` (8.7). */
export function tokenRef(token: Uint8Array): Uint8Array {
	return blake2s(token).subarray(0, 16);
}

/** `token-ref`s for the HELLO from own tokens. */
export function tokenRefsOf(bundles: TokenBundle[]): Uint8Array[] {
	return bundles.map((b) => tokenRef(b.token));
}

/** `[token-bytes, ? seal, ? root-pq-key]` as with `$token` (7.1, 8.11). */
export function bundleValue(b: TokenBundle): Value {
	const v: Value[] = [b.token];
	if (b.seal) v.push(b.seal);
	if (b.seal && b.rootPqKey) v.push(b.rootPqKey);
	return v;
}

/** Reads the response of `$token`; `undefined` if it does not fit. */
export function bundleFromValue(v: Value): TokenBundle | undefined {
	if (!Array.isArray(v) || v.length < 1 || v.length > 3 || !v.every((x) => x instanceof Uint8Array)) return undefined;
	const [token, seal, rootPqKey] = v as Uint8Array[];
	return { token: token!, ...(seal ? { seal } : {}), ...(rootPqKey ? { rootPqKey } : {}) };
}

// Text form (SPEC 11.2)

const TOKEN_TEXT_PREFIX = "alt1";

/**
 * `"alt1" ‖ base32(CBOR [token-bytes, ? seal, ? root-pq-key])`. Without `rootPqKey` (or with
 * `withKey: false`) the key is missing; that is only allowed if the recipient already knows it (11.2).
 */
export function tokenText(t: TokenBundle, opts: { withKey?: boolean } = {}): string {
	const arr: Value[] = [t.token];
	if (t.seal) arr.push(t.seal);
	if (t.seal && t.rootPqKey && opts.withKey !== false) arr.push(t.rootPqKey);
	return TOKEN_TEXT_PREFIX + base32Encode(encodeValue(arr));
}

/**
 * Reads the text form of a token (`alt1…`, case-insensitive, surrounding whitespace
 * allowed) into token, seal and ML-DSA key. Only the structure is checked, not the token.
 */
export function parseTokenText(s: string): TokenBundle {
	const l = lowerText(trimText(s));
	const raw = l.startsWith(TOKEN_TEXT_PREFIX) ? base32Decode(l.slice(TOKEN_TEXT_PREFIX.length)) : undefined;
	const v = raw ? decodeValue(raw) : undefined;
	const ok = Array.isArray(v) && v.length >= 1 && v.length <= 3 && v.every((x) => x instanceof Uint8Array);
	if (!ok) throw alligatorError("token-text", "invalid text form of token");
	const [token, seal, rootPqKey] = v as Uint8Array[];
	return { token: token!, ...(seal ? { seal } : {}), ...(rootPqKey ? { rootPqKey } : {}) };
}
