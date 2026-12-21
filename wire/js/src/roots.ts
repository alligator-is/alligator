/**
 * Roots und Tokens (SPEC 8.1, 8.3, 8.6, 8.8, 8.11, 11.2, 11.3): Root-Schlüssel und Root-ID,
 * Tokens ausstellen, einschränken und lesen, PQ-Siegel, Textform, verschlüsselte
 * Schlüsseldatei und Widerrufseinträge. Nur Daten und Funktionen, keine Klassen.
 *
 * Signiert wird nur hier im Node-Prozess; eine Oberfläche bekommt nie einen Schlüssel.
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
import { wireError } from "./errors.ts";
import { checkEd25519Key, noiseHkdf, verifyEd25519, PEER_ID_LENGTH, PREFIX_CLASSIC, type PeerId, type Profile, parsePeerId } from "./identity.ts";

const text = (s: string) => new TextEncoder().encode(s);
const MLDSA_LABEL = text("alligator-wire/2 mldsa");
const SEAL_CONTEXT = text("alligator-wire/2 seal");
const REVOKE_AAD = text("alligator-wire/2 revoke");

/** Präfix der hybriden Root-ID (Multicodec `0x300002`, SPEC 8.11). */
export const PREFIX_ROOT_PQ = Uint8Array.of(0x82, 0x80, 0xc0, 0x01);
/** Länge eines ML-DSA-65-Siegels bzw. öffentlichen Schlüssels. */
export const SEAL_SIZE = 3309;
export const MLDSA_PUBLIC_SIZE = 1952;

/** Ein Root. `mldsa` nur im Profil `pq`. */
export type Root = {
	profile: Profile;
	seed: Uint8Array;
	ed25519Public: Uint8Array;
	mldsa?: { xi: Uint8Array; publicKey: Uint8Array; secretKey: Uint8Array };
	/** 34 Byte (`classic`, wie eine Peer-ID) oder 68 Byte (`pq`). */
	rootId: Uint8Array;
};

/** `ξ = HKDF(seed, "alligator-wire/2 mldsa", 32 Byte)` (SPEC 8.1). */
export function mldsaXi(seed: Uint8Array): Uint8Array {
	return noiseHkdf(seed, MLDSA_LABEL, 1)[0]!;
}

/** Leitet einen Root aus dem Seed ab; im Profil `pq` mit ML-DSA-65 aus `ξ`. */
export function createRoot(seed: Uint8Array, profile: Profile = "pq", xi?: Uint8Array): Root {
	if (seed.length !== 32) throw wireError("seed-length", "Seed muss 32 Byte lang sein");
	const ed25519Public = ed25519.getPublicKey(seed);
	if (profile === "classic") return { profile, seed: seed.slice(), ed25519Public, rootId: concatBytes(PREFIX_CLASSIC, ed25519Public) };
	const x = xi ?? mldsaXi(seed);
	const { publicKey, secretKey } = ml_dsa65.keygen(x);
	return { profile, seed: seed.slice(), ed25519Public, mldsa: { xi: x.slice(), publicKey, secretKey }, rootId: concatBytes(PREFIX_ROOT_PQ, ed25519Public, blake2s(publicKey)) };
}

/** Prüft eine binäre Root-ID und gibt eine Kopie zurück. */
export function parseRootId(b: Uint8Array): Uint8Array {
	if (startsWith(b, PREFIX_ROOT_PQ)) {
		if (b.length !== PEER_ID_LENGTH.pq) throw wireError("root-id-length", "Root-ID hat falsche Länge");
		checkEd25519Key(b.subarray(4, 36));
		return b.slice();
	}
	if (startsWith(b, PREFIX_CLASSIC)) return parsePeerId(b);
	throw wireError("root-id-prefix", "Root-ID hat unbekanntes Präfix");
}

/** Textform wie bei der Peer-ID: `b` + base32 klein ohne Padding. */
export function rootIdText(id: Uint8Array): string {
	return "b" + base32Encode(id);
}

export function parseRootIdText(s: string): Uint8Array {
	const l = s.toLowerCase();
	const b = l.length >= 2 && l[0] === "b" ? base32Decode(l.slice(1)) : undefined;
	if (!b) throw wireError("root-id-text", "Textform der Root-ID ungültig");
	return parseRootId(b);
}

export function rootIdProfile(id: Uint8Array): Profile {
	return startsWith(id, PREFIX_ROOT_PQ) ? "pq" : "classic";
}

/** Ed25519-Schlüssel aus der Root-ID. */
export function rootIdEd25519(id: Uint8Array): Uint8Array {
	return rootIdProfile(id) === "pq" ? id.subarray(4, 36) : id.subarray(2, 34);
}

// ---------------------------------------------------------------------------
// Tokens (SPEC 8.3, 8.6)

/** Was ein Token gewährt (nur Facts im Authority-Block gewähren Rechte, SPEC 8.3). */
export type Grant = {
	holder: PeerId;
	rights?: string[];
	prefixes?: string[];
	groups?: string[];
	/** Ablauf; ohne Ablauf nur bewusst (SPEC 8.3: höchstens 90 Tage). */
	expires?: Date;
};

/** Einschränkung (SPEC 8.6): nur diese Methoden bzw. Präfixe (mit `.` am Ende) und/oder kürzerer Ablauf. */
export type Restriction = { only?: string[]; expires?: Date };

/** Ausgestelltes Token mit Siegel (Profil `pq`) und öffentlichem ML-DSA-Schlüssel des Roots. */
export type IssuedToken = { token: Uint8Array; seal?: Uint8Array; rootPqKey?: Uint8Array };

/**
 * Erlaubte Zeichen in Namen von Methoden, Präfixen und Gruppen. Der Datalog-Text wird
 * selbst gebaut (die Parameter von `biscuit-wasm` brechen bei Bytes und Datum ab), darum
 * gibt es keine Anführungszeichen, Backslashes oder Steuerzeichen.
 */
export const NAME_PATTERN = /^[A-Za-z0-9_.:/-]{0,128}$/;
const NAME = NAME_PATTERN;

function datalogString(s: string): string {
	if (!NAME.test(s)) throw wireError("token-name", `Name nicht erlaubt: ${JSON.stringify(s)}`);
	return `"${s}"`;
}

/** RFC 3339 in UTC ohne Bruchteile, wie Biscuit Datumswerte schreibt. */
function datalogDate(d: Date): string {
	if (Number.isNaN(d.getTime())) throw wireError("token-date", "Datum ungültig");
	return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Datalog-Text des Authority-Blocks (SPEC 8.3). */
export function grantCode(g: Grant): string {
	const lines = [`holder(hex:${toHex(parsePeerId(g.holder))});`];
	for (const r of g.rights ?? []) lines.push(`right(${datalogString(r)});`);
	for (const p of g.prefixes ?? []) lines.push(`right_prefix(${datalogString(p)});`);
	for (const gr of g.groups ?? []) lines.push(`group(${datalogString(gr)});`);
	if (lines.length === 1) throw wireError("token-empty", "Token ohne Recht, Präfix oder Gruppe");
	if (g.expires) lines.push(`check if time($t), $t < ${datalogDate(g.expires)};`);
	return lines.join("\n");
}

/** Datalog-Text eines Attenuation-Blocks (SPEC 8.6, nur `check if`). */
export function restrictionCode(r: Restriction): string {
	const lines: string[] = [];
	if (r.only?.length) {
		const alt = r.only.map((m) => (m.endsWith(".") || m === "" ? `method($m), $m.starts_with(${datalogString(m)})` : `method(${datalogString(m)})`));
		lines.push(`check if ${alt.join(" or ")};`);
	}
	if (r.expires) lines.push(`check if time($t), $t < ${datalogDate(r.expires)};`);
	if (lines.length === 0) throw wireError("token-empty", "Einschränkung ohne Inhalt");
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

/** Revocation-IDs eines geladenen Tokens (Authority zuerst). */
export function revocationIds(t: { getRevocationIdentifiers(): unknown[] }): Uint8Array[] {
	return t.getRevocationIdentifiers().map((id) => (typeof id === "string" ? Uint8Array.from(Buffer.from(id, "hex")) : new Uint8Array(id as Uint8Array)));
}

/** Stellt ein Token aus (SPEC 8.3); im Profil `pq` mit Siegel (8.11). Prüft das Ergebnis mit der Vorprüfung (8.2). */
export async function issueToken(root: Root, g: Grant, opts: { deterministic?: boolean } = {}): Promise<IssuedToken> {
	const b = await loadBiscuit();
	const builder = b.Biscuit.builder();
	builder.addCode(grantCode(g));
	const t = builder.build(await biscuitRootKey(root));
	const token: Uint8Array = t.toBytes();
	tokenPrecheck(token);
	if (!root.mldsa) return { token };
	const seal = sealToken(root, revocationIds(t)[0]!, opts);
	return { token, seal, rootPqKey: root.mldsa.publicKey };
}

/** Hängt eine Einschränkung an (SPEC 8.6); dafür braucht es nur den öffentlichen Schlüssel des Roots. */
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

/** Inhalt eines Tokens nach Vorprüfung und Signaturprüfung. */
export type TokenInfo = { blocks: Array<{ version: number; code: string; revocationId: Uint8Array }> };

export async function inspectToken(token: Uint8Array, rootId: Uint8Array): Promise<TokenInfo> {
	const versions = tokenPrecheck(token);
	const b = await loadBiscuit();
	const t = b.Biscuit.fromBytes(token, await biscuitPublicKey(rootIdEd25519(rootId)));
	const ids = revocationIds(t);
	return { blocks: versions.map((version, i) => ({ version, code: String(t.getBlockSource(i)).trim(), revocationId: ids[i]! })) };
}

/** Ablauf aus dem Authority-Block (`check if time($t), $t < …`), sonst `undefined`. */
export function tokenExpiry(info: TokenInfo): Date | undefined {
	const m = /time\(\$t\), \$t < (\d{4}-\d\d-\d\dT[\d:]+Z)/.exec(info.blocks[0]?.code ?? "");
	return m ? new Date(m[1]!) : undefined;
}

// ---------------------------------------------------------------------------
// PQ-Siegel (SPEC 8.11)

/** `siegel = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator-wire/2 seal")`. */
export function sealToken(root: Root, revocationId0: Uint8Array, opts: { deterministic?: boolean } = {}): Uint8Array {
	if (!root.mldsa) throw wireError("root-profile", "Siegel gibt es nur im Profil pq");
	return ml_dsa65.sign(concatBytes(root.rootId, revocationId0), root.mldsa.secretKey, { context: SEAL_CONTEXT, ...(opts.deterministic ? { extraEntropy: false as const } : {}) });
}

/** Prüft Siegel und Schlüssel gegen die Root-ID. */
export function verifySeal(rootId: Uint8Array, rootPqKey: Uint8Array, revocationId0: Uint8Array, seal: Uint8Array): boolean {
	if (rootIdProfile(rootId) !== "pq" || rootPqKey.length !== MLDSA_PUBLIC_SIZE || seal.length !== SEAL_SIZE) return false;
	if (!equalBytes(blake2s(rootPqKey), rootId.subarray(36))) return false;
	return ml_dsa65.verify(seal, concatBytes(rootId, revocationId0), rootPqKey, { context: SEAL_CONTEXT });
}

// ---------------------------------------------------------------------------
// Textform (SPEC 11.2)

const TOKEN_TEXT_PREFIX = "alt1";

/**
 * `"alt1" ‖ base32(CBOR [token-bytes, ? siegel, ? root-pq-key])`. Ohne `rootPqKey` (oder mit
 * `withKey: false`) fehlt der Schlüssel; das darf nur, wenn der Empfänger ihn schon kennt (11.2).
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
	if (!ok) throw wireError("token-text", "Textform des Tokens ungültig");
	const [token, seal, rootPqKey] = v as Uint8Array[];
	return { token: token!, ...(seal ? { seal } : {}), ...(rootPqKey ? { rootPqKey } : {}) };
}

// ---------------------------------------------------------------------------
// Schlüsseldatei (SPEC 11.3)

export type KdfParams = { mKiB: number; t: number; p: number };
/** Standard: 64 MiB, 3 Durchläufe, Parallelität 1. */
export const DEFAULT_KDF: KdfParams = { mKiB: 65536, t: 3, p: 1 };

/**
 * Verschlüsselt den Seed (und im Profil `pq` `ξ`) mit einer Passphrase:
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

/** Höchstwerte beim Lesen, damit eine fremde Datei keinen unbegrenzten Speicher verlangt. */
const MAX_KDF: KdfParams = { mKiB: 4 * 1024 * 1024, t: 16, p: 8 };

export function decryptRootFile(file: Uint8Array, passphrase: string): Root {
	const bad = (why: string) => wireError("root-file", `Schlüsseldatei ungültig: ${why}`);
	const v = decodeValue(file);
	const get = (k: string): Value | undefined => (v instanceof Map ? v.get(k) : v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array) ? v[k] : undefined);
	const kdf = get("kdf");
	const nonce = get("nonce");
	const ct = get("ct");
	if (get("v") !== 1 || !Array.isArray(kdf) || !(nonce instanceof Uint8Array) || !(ct instanceof Uint8Array)) throw bad("Aufbau");
	const [alg, salt, m, t, p] = kdf;
	if (alg !== "argon2id" || !(salt instanceof Uint8Array) || salt.length !== 16 || nonce.length !== 24) throw bad("KDF");
	if (typeof m !== "number" || typeof t !== "number" || typeof p !== "number" || m > MAX_KDF.mKiB || t > MAX_KDF.t || p > MAX_KDF.p) throw bad("KDF-Parameter");
	const key = argon2id(text(passphrase), salt, { m, t, p, dkLen: 32 });
	let plain: Uint8Array;
	try {
		plain = xchacha20poly1305(key, nonce).decrypt(ct);
	} catch {
		throw wireError("root-passphrase", "Passphrase falsch oder Datei verändert");
	}
	const secret = decodeValue(plain);
	if (!Array.isArray(secret) || !(secret[0] instanceof Uint8Array)) throw bad("Inhalt");
	const xi = secret[1];
	if (xi !== undefined && !(xi instanceof Uint8Array && xi.length === 32)) throw bad("ξ");
	return createRoot(secret[0], xi ? "pq" : "classic", xi);
}

// ---------------------------------------------------------------------------
// Widerruf (SPEC 8.8)

export type Revocation = { rootId: Uint8Array; seq: number; revocationId: Uint8Array; bis: number };

/** COSE-Algorithmen: EdDSA und ML-DSA-65 (draft-ietf-cose-dilithium). */
const ALG_EDDSA = -8;
const ALG_MLDSA65 = -49;
const header = (alg: number) => encodeValue(new Map<number, Value>([[1, alg]]));

function revocationPayload(r: Revocation): Uint8Array {
	if (r.revocationId.length !== 64) throw wireError("revocation-id", "Revocation-ID muss 64 Byte lang sein");
	return encodeValue([r.rootId, r.seq, r.revocationId, r.bis]);
}

/**
 * Signiert einen Widerruf: Profil `classic` als `COSE_Sign1` mit Ed25519, Profil `pq` als
 * `COSE_Sign` mit zwei Signaturen (Ed25519 und ML-DSA-65); `external_aad = "alligator-wire/2 revoke"`.
 */
export function signRevocation(root: Root, seq: number, revocationId: Uint8Array, bis: number, opts: { deterministic?: boolean } = {}): Uint8Array {
	const payload = revocationPayload({ rootId: root.rootId, seq, revocationId, bis });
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
	// deterministisch nur für Vektoren; sonst mit Zufall (hedged, FIPS 204)
	const sigPq = ml_dsa65.sign(tbs(pPq), root.mldsa.secretKey, opts.deterministic ? { extraEntropy: false } : {});
	return encodeValue([body, new Map(), payload, [[pEd, new Map(), sigEd], [pPq, new Map(), sigPq]]]);
}

/**
 * Prüft einen Widerruf gegen die Root-ID (im Profil `pq` mit dem ML-DSA-Schlüssel des Roots).
 * Streng nach 8.8: Header genau wie vorgeschrieben (unprotected leer, im `COSE_Sign` auch der
 * protected Header des Ganzen), Payload genau die kanonische Codierung von
 * `[root-id, seq: uint, revocation-id (64 Byte), bis: uint]`.
 */
export function verifyRevocation(entry: Uint8Array, rootId: Uint8Array, rootPqKey?: Uint8Array): Revocation {
	const bad = () => wireError("revocation", "Widerruf ungültig");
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

/** Liest die Payload eines Widerrufs ohne Prüfung der Signatur; `undefined`, wenn sie nicht genau passt. */
export function parseRevocationPayload(payload: Uint8Array): Revocation | undefined {
	let p: Value;
	try {
		p = decodeValue(payload);
	} catch {
		return undefined;
	}
	if (!Array.isArray(p) || p.length !== 4) return undefined;
	const [rid, seq, revocationId, bis] = p;
	const uint = (x: Value | undefined): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
	if (!(rid instanceof Uint8Array) || !uint(seq) || !(revocationId instanceof Uint8Array) || revocationId.length !== 64 || !uint(bis)) return undefined;
	// Ganze Zahlen als Float (z. B. 1.0) liest decodeValue als Zahl; die Codierung muss genau stimmen.
	if (!equalBytes(encodeValue([rid, seq, revocationId, bis]), payload)) return undefined;
	return { rootId: rid, seq, revocationId, bis };
}

/** Payload eines Widerrufs aus einem Eintrag, ohne Prüfung der Signatur (für die Zuordnung zum Root). */
export function revocationEntryPayload(entry: Uint8Array): Revocation | undefined {
	try {
		const v = decodeValue(entry);
		return Array.isArray(v) && v[2] instanceof Uint8Array ? parseRevocationPayload(v[2]) : undefined;
	} catch {
		return undefined;
	}
}
