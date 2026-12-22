/**
 * Roots and tokens (SPEC 8.1, 8.3, 8.6, 8.8, 8.11, 11.2, 11.3): root key and root ID,
 * issuing, restricting and reading tokens, PQ seal, text form, encrypted
 * key file and revocation entries. Only data and functions, no classes.
 *
 * Signing happens only here in the Node process; a UI never gets a key.
 */
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { argon2id } from "@noble/hashes/argon2.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { loadBiscuit, tokenPrecheck } from "./biscuit.ts";
import { base32Decode, base32Encode, concatBytes, equalBytes, startsWith, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { checkEd25519Key, noiseHkdf, verifyEd25519, PEER_ID_LENGTH, PREFIX_CLASSIC, type PeerId, type Profile, parsePeerId } from "./identity.ts";

const text = (s: string) => new TextEncoder().encode(s);
const MLDSA_LABEL = text("alligator/2 mldsa");
const SEAL_CONTEXT = text("alligator/2 seal");
const REVOKE_AAD = text("alligator/2 revoke");

/** Prefix of the hybrid root ID (multicodec `0x300002`, SPEC 8.11). */
export const PREFIX_ROOT_PQ = Uint8Array.of(0x82, 0x80, 0xc0, 0x01);
/** Length of an ML-DSA-65 seal or public key. */
export const SEAL_SIZE = 3309;
export const MLDSA_PUBLIC_SIZE = 1952;

/** A root. `mldsa` only in profile `pq`. */
export type Root = {
	profile: Profile;
	seed: Uint8Array;
	ed25519Public: Uint8Array;
	mldsa?: { xi: Uint8Array; publicKey: Uint8Array; secretKey: Uint8Array };
	/** 34 bytes (`classic`, like a peer ID) or 68 bytes (`pq`). */
	rootId: Uint8Array;
};

/** `ξ = HKDF(seed, "alligator/2 mldsa", 32 bytes)` (SPEC 8.1). */
export function mldsaXi(seed: Uint8Array): Uint8Array {
	return noiseHkdf(seed, MLDSA_LABEL, 1)[0]!;
}

/** Derives a root from the seed; in profile `pq` with ML-DSA-65 from `ξ`. */
export function createRoot(seed: Uint8Array, profile: Profile = "pq", xi?: Uint8Array): Root {
	if (seed.length !== 32) throw alligatorError("seed-length", "seed must be 32 bytes long");
	const ed25519Public = ed25519.getPublicKey(seed);
	if (profile === "classic") return { profile, seed: seed.slice(), ed25519Public, rootId: concatBytes(PREFIX_CLASSIC, ed25519Public) };
	const x = xi ?? mldsaXi(seed);
	const { publicKey, secretKey } = ml_dsa65.keygen(x);
	return { profile, seed: seed.slice(), ed25519Public, mldsa: { xi: x.slice(), publicKey, secretKey }, rootId: concatBytes(PREFIX_ROOT_PQ, ed25519Public, blake2s(publicKey)) };
}

/** Checks a binary root ID and returns a copy. */
export function parseRootId(b: Uint8Array): Uint8Array {
	if (startsWith(b, PREFIX_ROOT_PQ)) {
		if (b.length !== PEER_ID_LENGTH.pq) throw alligatorError("root-id-length", "root ID has wrong length");
		checkEd25519Key(b.subarray(4, 36));
		return b.slice();
	}
	if (startsWith(b, PREFIX_CLASSIC)) return parsePeerId(b);
	throw alligatorError("root-id-prefix", "root ID has unknown prefix");
}

/** Text form as for the peer ID: `b` + base32 lowercase without padding. */
export function rootIdText(id: Uint8Array): string {
	return "b" + base32Encode(id);
}

export function parseRootIdText(s: string): Uint8Array {
	const l = s.toLowerCase();
	const b = l.length >= 2 && l[0] === "b" ? base32Decode(l.slice(1)) : undefined;
	if (!b) throw alligatorError("root-id-text", "invalid text form of root ID");
	return parseRootId(b);
}

export function rootIdProfile(id: Uint8Array): Profile {
	return startsWith(id, PREFIX_ROOT_PQ) ? "pq" : "classic";
}

/** Ed25519 key from the root ID. */
export function rootIdEd25519(id: Uint8Array): Uint8Array {
	return rootIdProfile(id) === "pq" ? id.subarray(4, 36) : id.subarray(2, 34);
}

// ---------------------------------------------------------------------------
// Tokens (SPEC 8.3, 8.6)

/** What a token grants (only facts in the authority block grant rights, SPEC 8.3). */
export type Grant = {
	holder: PeerId;
	rights?: string[];
	prefixes?: string[];
	groups?: string[];
	/** Expiry; without expiry only deliberately (SPEC 8.3: at most 90 days). */
	expires?: Date;
};

/** Restriction (SPEC 8.6): only these methods or prefixes (with `.` at the end) and/or shorter expiry. */
export type Restriction = { only?: string[]; expires?: Date };

/** Issued token with seal (profile `pq`) and the root's public ML-DSA key. */
export type IssuedToken = { token: Uint8Array; seal?: Uint8Array; rootPqKey?: Uint8Array };

/**
 * Allowed characters in names of methods, prefixes and groups. The datalog text is
 * built by hand (the parameters of `biscuit-wasm` break on bytes and dates), so
 * there are no quotes, backslashes or control characters.
 */
export const NAME_PATTERN = /^[A-Za-z0-9_.:/-]{0,128}$/;
const NAME = NAME_PATTERN;

function datalogString(s: string): string {
	if (!NAME.test(s)) throw alligatorError("token-name", `name not allowed: ${JSON.stringify(s)}`);
	return `"${s}"`;
}

/** RFC 3339 in UTC without fractions, as Biscuit writes date values. */
function datalogDate(d: Date): string {
	if (Number.isNaN(d.getTime())) throw alligatorError("token-date", "invalid date");
	return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Datalog text of the authority block (SPEC 8.3). */
export function grantCode(g: Grant): string {
	const lines = [`holder(hex:${toHex(parsePeerId(g.holder))});`];
	for (const r of g.rights ?? []) lines.push(`right(${datalogString(r)});`);
	for (const p of g.prefixes ?? []) lines.push(`right_prefix(${datalogString(p)});`);
	for (const gr of g.groups ?? []) lines.push(`group(${datalogString(gr)});`);
	if (lines.length === 1) throw alligatorError("token-empty", "token without right, prefix or group");
	if (g.expires) lines.push(`check if time($t), $t < ${datalogDate(g.expires)};`);
	return lines.join("\n");
}

/** Datalog text of an attenuation block (SPEC 8.6, only `check if`). */
export function restrictionCode(r: Restriction): string {
	const lines: string[] = [];
	if (r.only?.length) {
		const alt = r.only.map((m) => (m.endsWith(".") || m === "" ? `method($m), $m.starts_with(${datalogString(m)})` : `method(${datalogString(m)})`));
		lines.push(`check if ${alt.join(" or ")};`);
	}
	if (r.expires) lines.push(`check if time($t), $t < ${datalogDate(r.expires)};`);
	if (lines.length === 0) throw alligatorError("token-empty", "restriction without content");
	return lines.join("\n");
}

async function biscuitRootKey(root: Root) {
	const b = await loadBiscuit();
	return b.PrivateKey.fromBytes(root.seed, b.SignatureAlgorithm.Ed25519);
}

async function biscuitPublicKey(ed25519Public: Uint8Array) {
	const b = await loadBiscuit();
	return b.PublicKey.fromBytes(ed25519Public, b.SignatureAlgorithm.Ed25519);
}

/** Revocation IDs of a loaded token (authority first). */
export function revocationIds(t: { getRevocationIdentifiers(): unknown[] }): Uint8Array[] {
	return t.getRevocationIdentifiers().map((id) => (typeof id === "string" ? Uint8Array.from(Buffer.from(id, "hex")) : new Uint8Array(id as Uint8Array)));
}

/** Issues a token (SPEC 8.3); in profile `pq` with seal (8.11). Checks the result with the precheck (8.2). */
export async function issueToken(root: Root, g: Grant, opts: { deterministic?: boolean } = {}): Promise<IssuedToken> {
	return issueTokenCode(root, grantCode(g), opts);
}

/** Issues a token with the given authority block code, like `issueToken` (8.2, 8.3, 8.11). */
export async function issueTokenCode(root: Root, code: string, opts: { deterministic?: boolean } = {}): Promise<IssuedToken> {
	const b = await loadBiscuit();
	const builder = b.Biscuit.builder();
	builder.addCode(code);
	const t = builder.build(await biscuitRootKey(root));
	const token: Uint8Array = t.toBytes();
	tokenPrecheck(token);
	if (!root.mldsa) return { token };
	const seal = sealToken(root, revocationIds(t)[0]!, opts);
	return { token, seal, rootPqKey: root.mldsa.publicKey };
}

/** Appends a restriction (SPEC 8.6); this needs only the root's public key. */
export async function attenuateToken(token: Uint8Array, rootId: Uint8Array, r: Restriction): Promise<Uint8Array> {
	tokenPrecheck(token);
	const b = await loadBiscuit();
	const t = b.Biscuit.fromBytes(token, await biscuitPublicKey(rootIdEd25519(rootId)));
	const block = b.Biscuit.block_builder();
	block.addCode(restrictionCode(r));
	const out: Uint8Array = t.appendBlock(block).toBytes();
	tokenPrecheck(out);
	return out;
}

/** Content of a token after precheck and signature check. */
export type TokenInfo = { blocks: Array<{ version: number; code: string; revocationId: Uint8Array }> };

export async function inspectToken(token: Uint8Array, rootId: Uint8Array): Promise<TokenInfo> {
	const versions = tokenPrecheck(token);
	const b = await loadBiscuit();
	const t = b.Biscuit.fromBytes(token, await biscuitPublicKey(rootIdEd25519(rootId)));
	const ids = revocationIds(t);
	return { blocks: versions.map((version, i) => ({ version, code: String(t.getBlockSource(i)).trim(), revocationId: ids[i]! })) };
}

/** Expiry from the authority block (`check if time($t), $t < …`), otherwise `undefined`. */
export function tokenExpiry(info: TokenInfo): Date | undefined {
	const m = /time\(\$t\), \$t < (\d{4}-\d\d-\d\dT[\d:]+Z)/.exec(info.blocks[0]?.code ?? "");
	return m ? new Date(m[1]!) : undefined;
}

// ---------------------------------------------------------------------------
// PQ seal (SPEC 8.11)

/** `seal = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator/2 seal")`. */
export function sealToken(root: Root, revocationId0: Uint8Array, opts: { deterministic?: boolean } = {}): Uint8Array {
	if (!root.mldsa) throw alligatorError("root-profile", "seals exist only in profile pq");
	return ml_dsa65.sign(concatBytes(root.rootId, revocationId0), root.mldsa.secretKey, { context: SEAL_CONTEXT, ...(opts.deterministic ? { extraEntropy: false as const } : {}) });
}

/** Checks seal and key against the root ID. */
export function verifySeal(rootId: Uint8Array, rootPqKey: Uint8Array, revocationId0: Uint8Array, seal: Uint8Array): boolean {
	if (rootIdProfile(rootId) !== "pq" || rootPqKey.length !== MLDSA_PUBLIC_SIZE || seal.length !== SEAL_SIZE) return false;
	if (!equalBytes(blake2s(rootPqKey), rootId.subarray(36))) return false;
	return ml_dsa65.verify(seal, concatBytes(rootId, revocationId0), rootPqKey, { context: SEAL_CONTEXT });
}

// ---------------------------------------------------------------------------
// Text form (SPEC 11.2)

const TOKEN_TEXT_PREFIX = "alt1";

/**
 * `"alt1" ‖ base32(CBOR [token-bytes, ? seal, ? root-pq-key])`. Without `rootPqKey` (or with
 * `withKey: false`) the key is missing; that is only allowed if the recipient already knows it (11.2).
 */
export function tokenText(t: IssuedToken, opts: { withKey?: boolean } = {}): string {
	const arr: Value[] = [t.token];
	if (t.seal) arr.push(t.seal);
	if (t.seal && t.rootPqKey && opts.withKey !== false) arr.push(t.rootPqKey);
	return TOKEN_TEXT_PREFIX + base32Encode(encodeValue(arr));
}

export function parseTokenText(s: string): IssuedToken {
	const l = s.trim().toLowerCase();
	const raw = l.startsWith(TOKEN_TEXT_PREFIX) ? base32Decode(l.slice(TOKEN_TEXT_PREFIX.length)) : undefined;
	const v = raw ? decodeValue(raw) : undefined;
	const ok = Array.isArray(v) && v.length >= 1 && v.length <= 3 && v.every((x) => x instanceof Uint8Array);
	if (!ok) throw alligatorError("token-text", "invalid text form of token");
	const [token, seal, rootPqKey] = v as Uint8Array[];
	return { token: token!, ...(seal ? { seal } : {}), ...(rootPqKey ? { rootPqKey } : {}) };
}

// ---------------------------------------------------------------------------
// Key file (SPEC 11.3)

export type KdfParams = { mKiB: number; t: number; p: number };
/** Default: 64 MiB, 3 passes, parallelism 1. */
export const DEFAULT_KDF: KdfParams = { mKiB: 65536, t: 3, p: 1 };

/**
 * Encrypts the seed (and in profile `pq` `ξ`) with a passphrase:
 * `{"v": 1, "kdf": ["argon2id", salt, m, t, p], "nonce": …, "ct": XChaCha20-Poly1305(CBOR [seed, ? ξ])}`.
 */
export function encryptRootFile(root: Root, passphrase: string, kdf: KdfParams = DEFAULT_KDF): Uint8Array {
	const salt = randomBytes(16);
	const nonce = randomBytes(24);
	const key = argon2id(text(passphrase), salt, { m: kdf.mKiB, t: kdf.t, p: kdf.p, dkLen: 32 });
	const secret: Value[] = root.mldsa ? [root.seed, root.mldsa.xi] : [root.seed];
	const ct = xchacha20poly1305(key, nonce).encrypt(encodeValue(secret));
	return encodeValue(new Map<string, Value>([["v", 1], ["kdf", ["argon2id", salt, kdf.mKiB, kdf.t, kdf.p]], ["nonce", nonce], ["ct", ct]]));
}

/** Maximum values when reading, so that a foreign file cannot demand unlimited memory. */
const MAX_KDF: KdfParams = { mKiB: 4 * 1024 * 1024, t: 16, p: 8 };

export function decryptRootFile(file: Uint8Array, passphrase: string): Root {
	const bad = (why: string) => alligatorError("root-file", `invalid key file: ${why}`);
	const v = decodeValue(file);
	const get = (k: string): Value | undefined => (v instanceof Map ? v.get(k) : v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array) ? v[k] : undefined);
	const kdf = get("kdf");
	const nonce = get("nonce");
	const ct = get("ct");
	if (get("v") !== 1 || !Array.isArray(kdf) || !(nonce instanceof Uint8Array) || !(ct instanceof Uint8Array)) throw bad("structure");
	const [alg, salt, m, t, p] = kdf;
	if (alg !== "argon2id" || !(salt instanceof Uint8Array) || salt.length !== 16 || nonce.length !== 24) throw bad("KDF");
	if (typeof m !== "number" || typeof t !== "number" || typeof p !== "number" || m > MAX_KDF.mKiB || t > MAX_KDF.t || p > MAX_KDF.p) throw bad("KDF parameters");
	const key = argon2id(text(passphrase), salt, { m, t, p, dkLen: 32 });
	let plain: Uint8Array;
	try {
		plain = xchacha20poly1305(key, nonce).decrypt(ct);
	} catch {
		throw alligatorError("root-passphrase", "wrong passphrase or file modified");
	}
	const secret = decodeValue(plain);
	if (!Array.isArray(secret) || !(secret[0] instanceof Uint8Array)) throw bad("content");
	const xi = secret[1];
	if (xi !== undefined && !(xi instanceof Uint8Array && xi.length === 32)) throw bad("ξ");
	return createRoot(secret[0], xi ? "pq" : "classic", xi);
}

// ---------------------------------------------------------------------------
// Revocation (SPEC 8.8)

export type Revocation = { rootId: Uint8Array; seq: number; revocationId: Uint8Array; until: number };

/** COSE algorithms: EdDSA and ML-DSA-65 (draft-ietf-cose-dilithium). */
const ALG_EDDSA = -8;
const ALG_MLDSA65 = -49;
const header = (alg: number) => encodeValue(new Map<number, Value>([[1, alg]]));

function revocationPayload(r: Revocation): Uint8Array {
	if (r.revocationId.length !== 64) throw alligatorError("revocation-id", "revocation ID must be 64 bytes long");
	return encodeValue([r.rootId, r.seq, r.revocationId, r.until]);
}

/**
 * Signs a revocation: profile `classic` as `COSE_Sign1` with Ed25519, profile `pq` as
 * `COSE_Sign` with two signatures (Ed25519 and ML-DSA-65); `external_aad = "alligator/2 revoke"`.
 */
export function signRevocation(root: Root, seq: number, revocationId: Uint8Array, until: number, opts: { deterministic?: boolean } = {}): Uint8Array {
	const payload = revocationPayload({ rootId: root.rootId, seq, revocationId, until });
	if (!root.mldsa) {
		const prot = header(ALG_EDDSA);
		const sig = ed25519.sign(encodeValue(["Signature1", prot, REVOKE_AAD, payload]), root.seed);
		return encodeValue([prot, new Map(), payload, sig]);
	}
	const body = new Uint8Array();
	const tbs = (prot: Uint8Array) => encodeValue(["Signature", body, prot, REVOKE_AAD, payload]);
	const pEd = header(ALG_EDDSA);
	const pPq = header(ALG_MLDSA65);
	const sigEd = ed25519.sign(tbs(pEd), root.seed);
	// deterministic only for vectors; otherwise with randomness (hedged, FIPS 204)
	const sigPq = ml_dsa65.sign(tbs(pPq), root.mldsa.secretKey, opts.deterministic ? { extraEntropy: false } : {});
	return encodeValue([body, new Map(), payload, [[pEd, new Map(), sigEd], [pPq, new Map(), sigPq]]]);
}

/**
 * Checks a revocation against the root ID (in profile `pq` with the root's ML-DSA key).
 * Strictly per 8.8: headers exactly as prescribed (unprotected empty, in `COSE_Sign` also the
 * protected header of the whole), payload exactly the canonical encoding of
 * `[root-id, seq: uint, revocation-id (64 bytes), until: uint]`.
 */
export function verifyRevocation(entry: Uint8Array, rootId: Uint8Array, rootPqKey?: Uint8Array): Revocation {
	const bad = () => alligatorError("revocation", "invalid revocation");
	let v: Value;
	try {
		v = decodeValue(entry);
	} catch {
		throw bad();
	}
	const emptyMap = (x: Value | undefined) => (x instanceof Map ? x.size === 0 : typeof x === "object" && x !== null && !Array.isArray(x) && !(x instanceof Uint8Array) && Object.keys(x).length === 0);
	if (!Array.isArray(v) || v.length !== 4 || !emptyMap(v[1]) || !(v[2] instanceof Uint8Array)) throw bad();
	const payload = v[2];
	const r = parseRevocationPayload(payload);
	if (!r || !equalBytes(r.rootId, rootId)) throw bad();
	const ed = rootIdEd25519(rootId);
	if (rootIdProfile(rootId) === "classic") {
		const [prot, , , sig] = v;
		if (!(prot instanceof Uint8Array) || !equalBytes(prot, header(ALG_EDDSA)) || !(sig instanceof Uint8Array)) throw bad();
		if (!verifyEd25519(sig, encodeValue(["Signature1", prot, REVOKE_AAD, payload]), ed)) throw bad();
	} else {
		const [body, , , sigs] = v;
		if (!rootPqKey || !equalBytes(blake2s(rootPqKey), rootId.subarray(36))) throw bad();
		if (!(body instanceof Uint8Array) || body.length !== 0 || !Array.isArray(sigs) || sigs.length !== 2) throw bad();
		const tbs = (prot: Uint8Array) => encodeValue(["Signature", body, prot, REVOKE_AAD, payload]);
		const sig = (s: Value | undefined, alg: number) => (Array.isArray(s) && s.length === 3 && s[0] instanceof Uint8Array && equalBytes(s[0], header(alg)) && emptyMap(s[1]) && s[2] instanceof Uint8Array ? s : undefined);
		const sEd = sig(sigs[0], ALG_EDDSA);
		const sPq = sig(sigs[1], ALG_MLDSA65);
		const okEd = !!sEd && verifyEd25519(sEd[2] as Uint8Array, tbs(sEd[0] as Uint8Array), ed);
		const okPq = !!sPq && ml_dsa65.verify(sPq[2] as Uint8Array, tbs(sPq[0] as Uint8Array), rootPqKey);
		if (!okEd || !okPq) throw bad();
	}
	return r;
}

/** Reads the payload of a revocation without checking the signature; `undefined` if it does not match exactly. */
export function parseRevocationPayload(payload: Uint8Array): Revocation | undefined {
	let p: Value;
	try {
		p = decodeValue(payload);
	} catch {
		return undefined;
	}
	if (!Array.isArray(p) || p.length !== 4) return undefined;
	const [rid, seq, revocationId, until] = p;
	const uint = (x: Value | undefined): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
	if (!(rid instanceof Uint8Array) || !uint(seq) || !(revocationId instanceof Uint8Array) || revocationId.length !== 64 || !uint(until)) return undefined;
	// decodeValue reads integers as floats (e.g. 1.0) as numbers; the encoding must match exactly.
	if (!equalBytes(encodeValue([rid, seq, revocationId, until]), payload)) return undefined;
	return { rootId: rid, seq, revocationId, until };
}

/** Payload of a revocation from an entry, without checking the signature (for mapping to the root). */
export function revocationEntryPayload(entry: Uint8Array): Revocation | undefined {
	try {
		const v = decodeValue(entry);
		return Array.isArray(v) && v[2] instanceof Uint8Array ? parseRevocationPayload(v[2]) : undefined;
	} catch {
		return undefined;
	}
}
