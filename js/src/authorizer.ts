/**
 * Authorizer (SPEC 8.3–8.5, 8.11, 9.2; PLANUNG 3.3): checks tokens when presented and every
 * call against the policies from 8.5. Only data and functions, no classes.
 *
 * Flow: `addToken` (precheck, signature of a trusted root, revocation,
 * in profile `pq` the seal) stores a token for a peer; `authorize` sets the facts
 * of the call and evaluates each token of the peer separately. The call is allowed as soon as
 * one leads to `allow`. Decisions are cached for up to 60 s per (peer, method),
 * unless a token uses `arg`.
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { type BiscuitLib, loadBiscuit, tokenHolders, tokenPrecheck, tokenSymbols } from "./biscuit.ts";
import { equalBytes, toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import type { AccessFact } from "./config.ts";
import { accessCode } from "./config.ts";
import { isAlligatorError } from "./errors.ts";
import type { Profile } from "./identity.ts";
import { createRoot, NAME_PATTERN, revocationIds, rootIdEd25519, rootIdProfile, verifySeal } from "./roots.ts";

/** Policies from SPEC 8.5 (normative). */
export const POLICIES = `allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`;

/**
 * Policies for tokens of a root with a scope (PLANUNG 68, EL3): only the two group policies,
 * each with `allowed_group($g)`; the authorizer adds one fact per group of the scope.
 * `right` and `right_prefix` grant nothing, methods beginning with `admin.` never (checked
 * before the evaluation).
 */
export const SCOPED_POLICIES = `allow if peer($p), holder($p), method($m), group($g), allowed_group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), allowed_group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`;

/**
 * Takeover protection (11.1): for `admin.roots.*` and `admin.config.set` over the network only
 * a token that names the method individually with `right("…")` suffices.
 */
export const STRICT_POLICIES = `allow if peer($p), holder($p), method($m), right($m);
deny if true;`;

/** Methods under takeover protection (11.1). */
export function isTakeoverMethod(method: string): boolean {
	return method.startsWith("admin.roots.") || method === "admin.config.set";
}

/** Limits of evaluation and for tokens (SPEC 9.2). */
export type AuthorizerLimits = {
	facts: number;
	iterations: number;
	timeMs: number;
	tokenSize: number;
	tokenBlocks: number;
	tokensPerPeer: number;
};

export const DEFAULT_AUTHORIZER_LIMITS: AuthorizerLimits = { facts: 1000, iterations: 100, timeMs: 5, tokenSize: 4096, tokenBlocks: 8, tokensPerPeer: 8 };

/** Duration for which a decision is valid (SPEC 8.5). */
export const DECISION_CACHE_MS = 60_000;
/** Maximum number of cached decisions; above it the cache is cleared. */
export const MAX_CACHE = 10_000;
/** At most this many arguments become `arg` facts. */
export const MAX_ARG_FACTS = 16;
/** Longest string taken over as an `arg` fact (bytes UTF-8). */
export const MAX_ARG_STRING = 1024;

/** A presented token with seal and ML-DSA key of the root (profile `pq`, 8.11). */
export type TokenBundle = { token: Uint8Array; seal?: Uint8Array; rootPqKey?: Uint8Array };

/** `groups`: scope of the root (EL3); without it the root has all rights. */
type Root = { id: Uint8Array; key: unknown; pqKey?: Uint8Array; groups?: string[] };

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
	/** Number of local facts; they do not count against `limits.facts` (9.2). */
	localFacts: number;
	limits: AuthorizerLimits;
	revoked: Set<string>;
	peers: Map<string, StoredToken[]>;
	cache: Map<string, { allow: boolean; until: number }>;
	/** `adminRemote` from node.json: methods under takeover protection over the network (11.1). */
	adminRemote: boolean;
};

export type AuthorizerOptions = {
	profile: Profile;
	/** Own peer ID (fact `node`). */
	node: Uint8Array;
	/** Trusted roots (binary); the own root belongs to them (8.1): `createRoot(seed, profile).rootId`. */
	roots: Uint8Array[];
	/** Scope of roots that have one, by root ID in hex (EL3). */
	rootGroups?: Map<string, string[]>;
	access?: AccessFact[];
	limits?: Partial<AuthorizerLimits>;
	/** Known revocations (revocation IDs). */
	revoked?: Uint8Array[];
	adminRemote?: boolean;
};

/** Result of `addToken`: `ok` or the reason for rejection. */
export type AddResult = "ok" | "duplicate" | "precheck:size" | "precheck:blocks" | "precheck:version" | "precheck:format" | "root" | "seal" | "revoked" | "holder" | "limit";

/**
 * Creates an authorizer. Loads `biscuit-wasm` and evaluates a probe token once,
 * so that the first real check does not fail on the time limit (9.2).
 */
export async function createAuthorizer(o: AuthorizerOptions): Promise<Authorizer> {
	const b = await loadBiscuit();
	const roots: Root[] = o.roots.map((id) => {
		const groups = o.rootGroups?.get(toHex(id));
		return { id: id.slice(), key: b.PublicKey.fromBytes(rootIdEd25519(id), b.SignatureAlgorithm.Ed25519), ...(groups ? { groups: [...groups] } : {}) };
	});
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
	// The same path as for real calls: policies, local facts, expiry and prefix.
	// A simpler probe token is not enough; the first real check then still took 13 ms.
	const b = az.b;
	const key = b.PrivateKey.fromBytes(new Uint8Array(32).fill(1), b.SignatureAlgorithm.Ed25519);
	const builder = b.Biscuit.builder();
	builder.addCode(`holder(hex:00); right("probe"); right_prefix("probe."); group("probe"); check if time($t), $t < 2100-01-01T00:00:00Z;`);
	const t = builder.build(key);
	const code = (m: string) => `peer(hex:00);\nnode(hex:00);\nmethod("${m}");\nkind(0);\ntime(2000-01-01T00:00:00Z);\narg(0, "probe");\n${az.local}\n${POLICIES}`;
	for (const m of ["probe", "probe.x", "other", "probe"]) run(az, t, code(m), 0, 1_000_000);
}

/**
 * Adds the own key as a root (8.1, PLANUNG K8): from the node's seed, in
 * profile `pq` with the ML-DSA-65 key from `ξ`. Own tokens therefore need no
 * `rootPqKey`. Returns the root ID.
 */
export function addOwnRoot(az: Authorizer, seed: Uint8Array): Uint8Array {
	const own = createRoot(seed, az.profile);
	if (!az.roots.some((r) => toHex(r.id) === toHex(own.rootId))) {
		az.roots.push({ id: own.rootId, key: az.b.PublicKey.fromBytes(own.ed25519Public, az.b.SignatureAlgorithm.Ed25519), ...(own.mldsa ? { pqKey: own.mldsa.publicKey } : {}) });
	}
	return own.rootId.slice();
}

/** ML-DSA-65 key of a root, if known (own root, configured or from the first valid token, 8.11). */
export function rootPqKeyOf(az: Authorizer, id: Uint8Array): Uint8Array | undefined {
	return az.roots.find((r) => equalBytes(r.id, id))?.pqKey?.slice();
}

/** Sets the ML-DSA-65 key of a known root (e.g. from `roots/<root-id>.pq`); `false` if the root is missing or the key does not match the hash. */
export function setRootPqKey(az: Authorizer, id: Uint8Array, key: Uint8Array): boolean {
	const r = az.roots.find((x) => equalBytes(x.id, id));
	if (!r || rootIdProfile(id) !== "pq" || id.length !== 68 || key.length !== 1952 || !equalBytes(blake2s(key), id.subarray(36))) return false;
	r.pqKey = key.slice();
	return true;
}

/**
 * Adds a root (admin.roots.add); `false` if the ID does not match the profile. With `groups`
 * the root gets this scope (EL3), also if it is already there; without, a known root keeps its
 * scope and a new one has all rights.
 */
export function addRoot(az: Authorizer, id: Uint8Array, pqKey?: Uint8Array, groups?: string[]): boolean {
	if (az.profile === "pq" && rootIdProfile(id) !== "pq") return false;
	const known = az.roots.find((r) => equalBytes(r.id, id));
	if (known) {
		if (groups) {
			known.groups = [...groups];
			az.cache.clear();
		}
		return true;
	}
	let key: unknown;
	try {
		key = az.b.PublicKey.fromBytes(rootIdEd25519(id), az.b.SignatureAlgorithm.Ed25519);
	} catch {
		return false;
	}
	az.roots.push({ id: id.slice(), key, ...(pqKey ? { pqKey: pqKey.slice() } : {}), ...(groups ? { groups: [...groups] } : {}) });
	az.cache.clear();
	return true;
}

/** Scope of a root (EL3), or `undefined` for a root with all rights or an unknown one. */
export function rootGroupsOf(az: Authorizer, id: Uint8Array): string[] | undefined {
	const g = az.roots.find((r) => equalBytes(r.id, id))?.groups;
	return g ? [...g] : undefined;
}

/** Removes a root together with the tokens it signed (admin.roots.remove). */
export function removeRoot(az: Authorizer, id: Uint8Array): void {
	az.roots = az.roots.filter((r) => !equalBytes(r.id, id));
	for (const [p, list] of az.peers) {
		const keep = list.filter((x) => !equalBytes(x.root, id));
		if (keep.length) az.peers.set(p, keep);
		else az.peers.delete(p);
	}
	az.cache.clear();
}

/** Replaces the local group rights (admin.groups.*). */
export function setAccess(az: Authorizer, facts: AccessFact[]): void {
	az.local = accessCode(facts);
	az.localFacts = facts.length;
	az.cache.clear();
}

/** `token-ref = BLAKE2s-256(token-bytes)[0..16]` (8.7). */
export function tokenRef(token: Uint8Array): Uint8Array {
	return blake2s(token).subarray(0, 16);
}

/** Checks a presented token and stores it for the peer (8.2, 8.7, 8.8, 8.11). */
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

/** Checks a token like {@link addToken} without storing it (admin.tokens.put with the own peer ID). */
export function checkToken(az: Authorizer, peer: Uint8Array, t: TokenBundle): AddResult {
	const r = verifyToken(az, peer, t, []);
	return typeof r === "string" ? r : "ok";
}

function verifyToken(az: Authorizer, peer: Uint8Array, t: TokenBundle, list: StoredToken[]): StoredToken | AddResult {
	try {
		tokenPrecheck(t.token, { maxSize: az.limits.tokenSize, maxBlocks: az.limits.tokenBlocks });
	} catch (e) {
		if (isAlligatorError(e)) return `precheck:${e.code.replace("token-", "")}` as AddResult;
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
			// next root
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
	// Only tokens of this peer take a slot and admit it (8.10).
	if (!tokenHolders(t.token).some((h) => equalBytes(h, peer))) return "holder";
	return { ref, root: found.root.id, biscuit: found.biscuit, revocationIds: ids.map(toHex), usesArg: tokenSymbols(t.token).includes("arg") };
}

/**
 * Checks an own token of a root this node does not trust (PLANUNG EL16): precheck, Ed25519
 * signature with the key from `rootId`, in profile pq the root's ML-DSA key from the bundle
 * against the hash in the root ID and the seal, holder = `peer`. The authorizer learns no root.
 */
export function checkForeignToken(az: Authorizer, rootId: Uint8Array, peer: Uint8Array, t: TokenBundle): AddResult {
	try {
		tokenPrecheck(t.token, { maxSize: az.limits.tokenSize, maxBlocks: az.limits.tokenBlocks });
	} catch (e) {
		if (isAlligatorError(e)) return `precheck:${e.code.replace("token-", "")}` as AddResult;
		throw e;
	}
	if (az.profile === "pq" && rootIdProfile(rootId) !== "pq") return "root";
	let biscuit: unknown;
	try {
		biscuit = az.b.Biscuit.fromBytes(t.token, az.b.PublicKey.fromBytes(rootIdEd25519(rootId), az.b.SignatureAlgorithm.Ed25519));
	} catch {
		return "root";
	}
	if (az.profile === "pq") {
		const ids = revocationIds(biscuit as { getRevocationIdentifiers(): unknown[] });
		if (!t.seal || !t.rootPqKey || !verifySeal(rootId, t.rootPqKey, ids[0]!, t.seal)) return "seal";
	}
	if (!tokenHolders(t.token).some((h) => equalBytes(h, peer))) return "holder";
	return "ok";
}

/** Removes all tokens of a peer (connection closed). */
export function removePeer(az: Authorizer, peer: Uint8Array): void {
	const p = toHex(peer);
	az.peers.delete(p);
	clearPeerCache(az, p);
}

/** Adds revocations: affected tokens are dropped, the cache is cleared (8.5, 8.8). */
/**
 * Forgets revoked IDs whose entry was deleted after `until` (8.8): the token has
 * expired anyway by then, and the list does not grow forever.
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

/** Root ID of a valid token the peer has presented, by its ref (EL24). */
export function peerTokenRoot(az: Authorizer, peer: Uint8Array, ref: Uint8Array): Uint8Array | undefined {
	const r = toHex(ref);
	return az.peers.get(toHex(peer))?.find((x) => x.ref === r)?.root;
}

/** Number of tokens a peer has presented. */
export function peerTokenCount(az: Authorizer, peer: Uint8Array): number {
	return az.peers.get(toHex(peer))?.length ?? 0;
}

/** A call from the authorizer's point of view (8.3). */
export type CallFacts = { peer: Uint8Array; method: string; kind: number; args?: Value[]; now: Date };

export type Decision = { allow: boolean; cached: boolean };

const utf8 = new TextEncoder();

/** Datalog literal for an argument, or `undefined` if it does not become an `arg` fact (8.3). */
export function argLiteral(v: Value): string | undefined {
	if (typeof v === "boolean") return v ? "true" : "false";
	// −2^63 is left out: not every Datalog parser reads the literal (sign separate).
	if (typeof v === "bigint") return v > -(1n << 63n) && v < 1n << 63n ? v.toString() : undefined;
	if (typeof v === "number") return Number.isSafeInteger(v) && !Object.is(v, -0) ? String(v) : undefined;
	if (v instanceof Uint8Array) return `hex:${toHex(v)}`;
	if (typeof v === "string") {
		// No escapes in Datalog: strings with " \ or control characters do not become a fact.
		if (utf8.encode(v).length > MAX_ARG_STRING || /["\\\u0000-\u001f\u007f]/.test(v)) return undefined;
		return `"${v}"`;
	}
	return undefined;
}

function datalogTime(d: Date): string {
	return new Date(Math.floor(d.getTime() / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
}

/** Facts of the call as Datalog text (8.3), without local facts and policies. */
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
 * Result of an evaluation. `limit` (a run limit reached) is never cached: whether facts,
 * iterations or time hit first depends on library and load.
 */
type Outcome = "allow" | "deny" | "limit";

/** Maximum facts of a call: peer, node, method, kind, time and the `arg` facts. */
const CALL_FACTS = 5 + MAX_ARG_FACTS;

/**
 * Like runOnce; if evaluation ends due to time, retry once (9.2: wall-clock time under load).
 * `extra`: local facts besides access.datalog (`allowed_group`, EL3).
 */
function run(az: Authorizer, biscuit: unknown, code: string, extra = 0, timeMicro = az.limits.timeMs * 1000): Outcome {
	const o = runOnce(az, biscuit, code, extra, timeMicro);
	if (o !== "time") return o;
	const again = runOnce(az, biscuit, code, extra, timeMicro);
	return again === "time" ? "limit" : again;
}

function runOnce(az: Authorizer, biscuit: unknown, code: string, extra: number, timeMicro: number): Outcome | "time" {
	const ab = new az.b.AuthorizerBuilder();
	// max_steps (biscuit-auth only) is unlimited: biscuit-go does not know the limit, and already
	// 300 facts in the token or 2000 in access.datalog exceed the default value 1000 (9.2).
	// max_facts counts all facts of the world; the limit however applies to those from the token (9.2).
	const maxFacts = az.limits.facts + az.localFacts + extra + CALL_FACTS;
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

/** Decides a call (8.5). Without a token nothing is allowed (local transport: caller). */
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
			const groups = az.roots.find((r) => equalBytes(r.id, t.root))?.groups;
			// A root with a scope never grants admin.* (EL3), so not the takeover methods either.
			if (groups && c.method.startsWith("admin.")) continue;
			const o = groups
				? run(az, t.biscuit, `${facts}\n${az.local}\n${groups.map((g) => `allowed_group("${g}");`).join("\n")}\n${SCOPED_POLICIES}`, groups.length)
				: run(az, t.biscuit, code);
			if (o === "allow") {
				allow = true;
				break;
			}
			if (o === "limit") limited = true;
		}
	}
	// Do not cache: tokens with `arg` (8.5) and denials due to a run limit.
	if (!list.some((t) => t.usesArg) && (allow || !limited)) {
		if (az.cache.size >= MAX_CACHE) az.cache.clear();
		az.cache.set(key, { allow, until: now + DECISION_CACHE_MS });
	}
	return { allow, cached: false };
}
