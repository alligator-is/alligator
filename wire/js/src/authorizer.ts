/**
 * Authorizer (SPEC 8.3–8.5, 8.11, 9.2; PLANUNG 3.3): prüft Tokens beim Vorlegen und jeden
 * Aufruf gegen die Policies aus 8.5. Nur Daten und Funktionen, keine Klassen.
 *
 * Ablauf: `addToken` (Vorprüfung, Signatur eines vertrauenswürdigen Roots, Widerruf,
 * im Profil `pq` das Siegel) legt ein Token für einen Peer ab; `authorize` setzt die Facts
 * des Aufrufs und wertet jedes Token des Peers einzeln aus. Erlaubt ist der Aufruf, sobald
 * eines zu `allow` führt. Entscheidungen werden bis zu 60 s pro (Peer, Methode)
 * zwischengespeichert, außer ein Token verwendet `arg`.
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { type BiscuitLib, loadBiscuit, tokenHolders, tokenPrecheck, tokenSymbols } from "./biscuit.ts";
import { equalBytes, toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import type { AccessFact } from "./config.ts";
import { accessCode } from "./config.ts";
import { isWireError } from "./errors.ts";
import type { Profile } from "./identity.ts";
import { createRoot, NAME_PATTERN, revocationIds, rootIdEd25519, rootIdProfile, verifySeal } from "./roots.ts";

/** Policies aus SPEC 8.5 (normativ). */
export const POLICIES = `allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`;

/**
 * Übernahme-Schutz (11.1): Für `admin.roots.*` und `admin.config.set` genügt über das Netz
 * nur ein Token, das die Methode mit `right("…")` einzeln nennt.
 */
export const STRICT_POLICIES = `allow if peer($p), holder($p), method($m), right($m);
deny if true;`;

/** Methoden unter dem Übernahme-Schutz (11.1). */
export function isTakeoverMethod(method: string): boolean {
	return method.startsWith("admin.roots.") || method === "admin.config.set";
}

/** Grenzen der Auswertung und für Tokens (SPEC 9.2). */
export type AuthorizerLimits = {
	facts: number;
	iterations: number;
	timeMs: number;
	tokenSize: number;
	tokenBlocks: number;
	tokensPerPeer: number;
};

export const DEFAULT_AUTHORIZER_LIMITS: AuthorizerLimits = { facts: 1000, iterations: 100, timeMs: 5, tokenSize: 4096, tokenBlocks: 8, tokensPerPeer: 8 };

/** Dauer, für die eine Entscheidung gilt (SPEC 8.5). */
export const DECISION_CACHE_MS = 60_000;
/** Höchstzahl gespeicherter Entscheidungen; darüber wird der Cache geleert. */
export const MAX_CACHE = 10_000;
/** Höchstens so viele Argumente werden zu `arg`-Facts. */
export const MAX_ARG_FACTS = 16;
/** Längster String, der als `arg`-Fact übernommen wird (Byte UTF-8). */
export const MAX_ARG_STRING = 1024;

/** Ein vorgelegtes Token mit Siegel und ML-DSA-Schlüssel des Roots (Profil `pq`, 8.11). */
export type TokenBundle = { token: Uint8Array; seal?: Uint8Array; rootPqKey?: Uint8Array };

type Root = { id: Uint8Array; key: unknown; pqKey?: Uint8Array };

type StoredToken = {
	ref: string;
	root: Uint8Array;
	biscuit: unknown;
	revocationIds: string[];
	usesArg: boolean;
};

export type Authorizer = {
	b: BiscuitLib;
	profile: Profile;
	node: Uint8Array;
	roots: Root[];
	local: string;
	/** Zahl der lokalen Facts; sie zählen nicht gegen `limits.facts` (9.2). */
	localFacts: number;
	limits: AuthorizerLimits;
	revoked: Set<string>;
	peers: Map<string, StoredToken[]>;
	cache: Map<string, { allow: boolean; until: number }>;
	/** `adminRemote` aus node.json: Methoden unter dem Übernahme-Schutz über das Netz (11.1). */
	adminRemote: boolean;
};

export type AuthorizerOptions = {
	profile: Profile;
	/** Eigene Peer-ID (Fact `node`). */
	node: Uint8Array;
	/** Vertrauenswürdige Roots (binär); der eigene Root gehört dazu (8.1): `createRoot(seed, profile).rootId`. */
	roots: Uint8Array[];
	access?: AccessFact[];
	limits?: Partial<AuthorizerLimits>;
	/** Bekannte Widerrufe (Revocation-IDs). */
	revoked?: Uint8Array[];
	adminRemote?: boolean;
};

/** Ergebnis von `addToken`: `ok` oder der Grund der Ablehnung. */
export type AddResult = "ok" | "duplicate" | "precheck:size" | "precheck:blocks" | "precheck:version" | "precheck:format" | "root" | "seal" | "revoked" | "holder" | "limit";

/**
 * Legt einen Authorizer an. Lädt `biscuit-wasm` und wertet einmal ein Probe-Token aus,
 * damit die erste echte Prüfung nicht an der Zeitgrenze scheitert (9.2).
 */
export async function createAuthorizer(o: AuthorizerOptions): Promise<Authorizer> {
	const b = await loadBiscuit();
	const roots: Root[] = o.roots.map((id) => ({ id: id.slice(), key: b.PublicKey.fromBytes(rootIdEd25519(id), b.SignatureAlgorithm.Ed25519) }));
	const az: Authorizer = {
		b,
		profile: o.profile,
		node: o.node.slice(),
		roots,
		local: accessCode(o.access ?? []),
		localFacts: (o.access ?? []).length,
		limits: { ...DEFAULT_AUTHORIZER_LIMITS, ...o.limits },
		revoked: new Set((o.revoked ?? []).map(toHex)),
		peers: new Map(),
		cache: new Map(),
		adminRemote: o.adminRemote ?? false,
	};
	warmUp(az);
	return az;
}

function warmUp(az: Authorizer): void {
	// Derselbe Pfad wie bei echten Aufrufen: Policies, lokale Facts, Ablauf und Präfix.
	// Ein einfacheres Probe-Token reicht nicht, die erste echte Prüfung brauchte dann noch 13 ms.
	const b = az.b;
	const key = b.PrivateKey.fromBytes(new Uint8Array(32).fill(1), b.SignatureAlgorithm.Ed25519);
	const builder = b.Biscuit.builder();
	builder.addCode(`holder(hex:00); right("probe"); right_prefix("probe."); group("probe"); check if time($t), $t < 2100-01-01T00:00:00Z;`);
	const t = builder.build(key);
	const code = (m: string) => `peer(hex:00);\nnode(hex:00);\nmethod("${m}");\nkind(0);\ntime(2000-01-01T00:00:00Z);\narg(0, "probe");\n${az.local}\n${POLICIES}`;
	for (const m of ["probe", "probe.x", "other", "probe"]) run(az, t, code(m), 1_000_000);
}

/**
 * Nimmt den eigenen Schlüssel als Root auf (8.1, PLANUNG K8): aus dem Seed des Knotens, im
 * Profil `pq` mit dem ML-DSA-65-Schlüssel aus `ξ`. Eigene Tokens brauchen darum keinen
 * `rootPqKey`. Gibt die Root-ID zurück.
 */
export function addOwnRoot(az: Authorizer, seed: Uint8Array): Uint8Array {
	const own = createRoot(seed, az.profile);
	if (!az.roots.some((r) => toHex(r.id) === toHex(own.rootId))) {
		az.roots.push({ id: own.rootId, key: az.b.PublicKey.fromBytes(own.ed25519Public, az.b.SignatureAlgorithm.Ed25519), ...(own.mldsa ? { pqKey: own.mldsa.publicKey } : {}) });
	}
	return own.rootId.slice();
}

/** Nimmt einen Root auf (admin.roots.add); `false`, wenn die ID nicht zum Profil passt. */
/** ML-DSA-65-Schlüssel eines Roots, falls bekannt (eigener Root, konfiguriert oder aus dem ersten gültigen Token, 8.11). */
export function rootPqKeyOf(az: Authorizer, id: Uint8Array): Uint8Array | undefined {
	return az.roots.find((r) => equalBytes(r.id, id))?.pqKey?.slice();
}

/** Setzt den ML-DSA-65-Schlüssel eines bekannten Roots (etwa aus `roots/<root-id>.pq`); `false`, wenn der Root fehlt oder der Schlüssel nicht zum Hash passt. */
export function setRootPqKey(az: Authorizer, id: Uint8Array, key: Uint8Array): boolean {
	const r = az.roots.find((x) => equalBytes(x.id, id));
	if (!r || rootIdProfile(id) !== "pq" || id.length !== 68 || key.length !== 1952 || !equalBytes(blake2s(key), id.subarray(36))) return false;
	r.pqKey = key.slice();
	return true;
}

export function addRoot(az: Authorizer, id: Uint8Array, pqKey?: Uint8Array): boolean {
	if (az.profile === "pq" && rootIdProfile(id) !== "pq") return false;
	if (az.roots.some((r) => equalBytes(r.id, id))) return true;
	let key: unknown;
	try {
		key = az.b.PublicKey.fromBytes(rootIdEd25519(id), az.b.SignatureAlgorithm.Ed25519);
	} catch {
		return false;
	}
	az.roots.push({ id: id.slice(), key, ...(pqKey ? { pqKey: pqKey.slice() } : {}) });
	az.cache.clear();
	return true;
}

/** Entfernt einen Root samt den Tokens, die er signiert hat (admin.roots.remove). */
export function removeRoot(az: Authorizer, id: Uint8Array): void {
	az.roots = az.roots.filter((r) => !equalBytes(r.id, id));
	for (const [p, list] of az.peers) {
		const keep = list.filter((x) => !equalBytes(x.root, id));
		if (keep.length) az.peers.set(p, keep);
		else az.peers.delete(p);
	}
	az.cache.clear();
}

/** Ersetzt die lokalen Gruppenrechte (admin.groups.*). */
export function setAccess(az: Authorizer, facts: AccessFact[]): void {
	az.local = accessCode(facts);
	az.localFacts = facts.length;
	az.cache.clear();
}

/** `token-ref = BLAKE2s-256(token-bytes)[0..16]` (8.7). */
export function tokenRef(token: Uint8Array): Uint8Array {
	return blake2s(token).subarray(0, 16);
}

/** Prüft ein vorgelegtes Token und legt es für den Peer ab (8.2, 8.7, 8.8, 8.11). */
export function addToken(az: Authorizer, peer: Uint8Array, t: TokenBundle): AddResult {
	const p = toHex(peer);
	const list = az.peers.get(p) ?? [];
	const r = verifyToken(az, peer, t, list);
	if (typeof r === "string") return r;
	list.push(r);
	az.peers.set(p, list);
	clearPeerCache(az, p);
	return "ok";
}

/** Prüft ein Token wie {@link addToken}, ohne es abzulegen (admin.tokens.put mit der eigenen Peer-ID). */
export function checkToken(az: Authorizer, peer: Uint8Array, t: TokenBundle): AddResult {
	const r = verifyToken(az, peer, t, []);
	return typeof r === "string" ? r : "ok";
}

function verifyToken(az: Authorizer, peer: Uint8Array, t: TokenBundle, list: StoredToken[]): StoredToken | AddResult {
	try {
		tokenPrecheck(t.token, { maxSize: az.limits.tokenSize, maxBlocks: az.limits.tokenBlocks });
	} catch (e) {
		if (isWireError(e)) return `precheck:${e.code.replace("token-", "")}` as AddResult;
		throw e;
	}
	const ref = toHex(tokenRef(t.token));
	if (list.some((x) => x.ref === ref)) return "duplicate";
	if (list.length >= az.limits.tokensPerPeer) return "limit";
	let found: { root: Root; biscuit: unknown } | undefined;
	for (const root of az.roots) {
		try {
			found = { root, biscuit: az.b.Biscuit.fromBytes(t.token, root.key) };
			break;
		} catch {
			// nächster Root
		}
	}
	if (!found) return "root";
	const ids = revocationIds(found.biscuit as { getRevocationIdentifiers(): unknown[] });
	if (ids.some((id) => az.revoked.has(toHex(id)))) return "revoked";
	if (az.profile === "pq") {
		const root = found.root;
		if (rootIdProfile(root.id) !== "pq" || !t.seal) return "seal";
		const key = t.rootPqKey ?? root.pqKey;
		if (!key || !verifySeal(root.id, key, ids[0]!, t.seal)) return "seal";
		root.pqKey ??= key.slice();
	}
	// Nur Tokens dieses Peers belegen einen Platz und lassen ihn zu (8.10).
	if (!tokenHolders(t.token).some((h) => equalBytes(h, peer))) return "holder";
	return { ref, root: found.root.id, biscuit: found.biscuit, revocationIds: ids.map(toHex), usesArg: tokenSymbols(t.token).includes("arg") };
}

/** Entfernt alle Tokens eines Peers (Verbindung zu). */
export function removePeer(az: Authorizer, peer: Uint8Array): void {
	const p = toHex(peer);
	az.peers.delete(p);
	clearPeerCache(az, p);
}

/** Nimmt Widerrufe auf: betroffene Tokens fallen weg, der Cache wird geleert (8.5, 8.8). */
/**
 * Vergisst widerrufene IDs, deren Eintrag nach `bis` gelöscht wurde (8.8): das Token ist
 * dann ohnehin abgelaufen, und die Liste wächst nicht für immer.
 */
export function forgetRevoked(az: Authorizer, ids: Uint8Array[]): void {
	for (const id of ids) az.revoked.delete(toHex(id));
	if (ids.length) az.cache.clear();
}

export function revoke(az: Authorizer, ids: Uint8Array[]): void {
	for (const id of ids) az.revoked.add(toHex(id));
	for (const [p, list] of az.peers) {
		const keep = list.filter((x) => !x.revocationIds.some((id) => az.revoked.has(id)));
		if (keep.length) az.peers.set(p, keep);
		else az.peers.delete(p);
	}
	az.cache.clear();
}

function clearPeerCache(az: Authorizer, p: string): void {
	for (const k of az.cache.keys()) if (k.startsWith(p + "/")) az.cache.delete(k);
}

/** Zahl der Tokens, die ein Peer vorgelegt hat. */
export function peerTokenCount(az: Authorizer, peer: Uint8Array): number {
	return az.peers.get(toHex(peer))?.length ?? 0;
}

/** Ein Aufruf aus Sicht des Authorizers (8.3). */
export type CallFacts = { peer: Uint8Array; method: string; kind: number; args?: Value[]; now: Date };

export type Decision = { allow: boolean; cached: boolean };

const utf8 = new TextEncoder();

/** Datalog-Literal für ein Argument oder `undefined`, wenn es kein `arg`-Fact wird (8.3). */
export function argLiteral(v: Value): string | undefined {
	if (typeof v === "boolean") return v ? "true" : "false";
	// −2^63 bleibt weg: nicht jeder Datalog-Parser liest das Literal (Vorzeichen getrennt).
	if (typeof v === "bigint") return v > -(1n << 63n) && v < 1n << 63n ? v.toString() : undefined;
	if (typeof v === "number") return Number.isSafeInteger(v) && !Object.is(v, -0) ? String(v) : undefined;
	if (v instanceof Uint8Array) return `hex:${toHex(v)}`;
	if (typeof v === "string") {
		// Keine Escapes in Datalog: Strings mit " \ oder Steuerzeichen werden kein Fact.
		if (utf8.encode(v).length > MAX_ARG_STRING || /["\\\u0000-\u001f\u007f]/.test(v)) return undefined;
		return `"${v}"`;
	}
	return undefined;
}

function datalogTime(d: Date): string {
	return new Date(Math.floor(d.getTime() / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
}

/** Facts des Aufrufs als Datalog-Text (8.3), ohne lokale Facts und Policies. */
export function callFacts(az: Authorizer, c: CallFacts): string | undefined {
	if (c.method === "" || !NAME_PATTERN.test(c.method)) return undefined;
	const lines = [`peer(hex:${toHex(c.peer)});`, `node(hex:${toHex(az.node)});`, `method("${c.method}");`, `kind(${c.kind});`, `time(${datalogTime(c.now)});`];
	(c.args ?? []).slice(0, MAX_ARG_FACTS).forEach((v, i) => {
		const lit = argLiteral(v);
		if (lit !== undefined) lines.push(`arg(${i}, ${lit});`);
	});
	return lines.join("\n");
}

/**
 * Ergebnis einer Auswertung. `limit` (eine Laufgrenze erreicht) wird nie gespeichert: ob Facts,
 * Iterationen oder Zeit zuerst greifen, hängt von Bibliothek und Last ab.
 */
type Outcome = "allow" | "deny" | "limit";

/** Facts eines Aufrufs höchstens: peer, node, method, kind, time und die `arg`-Facts. */
const CALL_FACTS = 5 + MAX_ARG_FACTS;

/** Wie runOnce; endet die Auswertung wegen der Zeit, einmal wiederholen (9.2: Wanduhr-Zeit unter Last). */
function run(az: Authorizer, biscuit: unknown, code: string, timeMicro = az.limits.timeMs * 1000): Outcome {
	const o = runOnce(az, biscuit, code, timeMicro);
	if (o !== "time") return o;
	const again = runOnce(az, biscuit, code, timeMicro);
	return again === "time" ? "limit" : again;
}

function runOnce(az: Authorizer, biscuit: unknown, code: string, timeMicro: number): Outcome | "time" {
	const ab = new az.b.AuthorizerBuilder();
	// max_steps (nur biscuit-auth) ist unbegrenzt: biscuit-go kennt die Grenze nicht, und schon
	// 300 Facts im Token oder 2000 in access.datalog überschreiten den Standardwert 1000 (9.2).
	// max_facts zählt alle Facts der Welt; die Grenze gilt aber für die aus dem Token (9.2).
	const maxFacts = az.limits.facts + az.localFacts + CALL_FACTS;
	ab.setLimits({ max_facts: maxFacts, max_iterations: az.limits.iterations, max_time_micro: timeMicro, max_steps: Number.MAX_SAFE_INTEGER });
	ab.addCode(code);
	try {
		ab.buildAuthenticated(biscuit).authorize();
		return "allow";
	} catch (e) {
		const err = e as { type?: string; value?: { type?: string } } | undefined;
		if (err?.type !== "run_limit") return "deny";
		return err.value?.type === "timeout" ? "time" : "limit";
	}
}

/** Entscheidet einen Aufruf (8.5). Ohne Token ist nichts erlaubt (lokaler Transport: Aufrufer). */
export function authorize(az: Authorizer, c: CallFacts): Decision {
	const p = toHex(c.peer);
	const key = `${p}/${c.method}`;
	const now = c.now.getTime();
	const hit = az.cache.get(key);
	if (hit && now < hit.until) return { allow: hit.allow, cached: true };
	const list = az.peers.get(p) ?? [];
	const facts = callFacts(az, c);
	let allow = false;
	let limited = false;
	const takeover = isTakeoverMethod(c.method);
	if (facts !== undefined && (!takeover || az.adminRemote)) {
		const code = `${facts}\n${az.local}\n${takeover ? STRICT_POLICIES : POLICIES}`;
		for (const t of list) {
			const o = run(az, t.biscuit, code);
			if (o === "allow") {
				allow = true;
				break;
			}
			if (o === "limit") limited = true;
		}
	}
	// Nicht speichern: Tokens mit `arg` (8.5) und Ablehnungen wegen einer Laufgrenze.
	if (!list.some((t) => t.usesArg) && (allow || !limited)) {
		if (az.cache.size >= MAX_CACHE) az.cache.clear();
		az.cache.set(key, { allow, until: now + DECISION_CACHE_MS });
	}
	return { allow, cached: false };
}
