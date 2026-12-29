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
import { authorityEnd, type BiscuitLib, loadBiscuit, tokenEndOf, tokenGroups, tokenHolders, tokenMandateFrom, tokenPrecheck, tokenSymbols, tokenWeight } from "./biscuit.ts";
import { equalBytes, toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { monotonicNow } from "./clock.ts";
import type { AccessFact, RootScope } from "./config.ts";
import { accessCode } from "./config.ts";
import { isAlligatorError } from "./errors.ts";
import type { Profile } from "./identity.ts";
import { createRoot, isRightName, revocationIds, rootIdEd25519, rootIdProfile, rootPqKeyMatches, verifySeal } from "./roots.ts";

/** Policies from SPEC 8.5 (normative). */
export const POLICIES = `allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`;

/**
 * Takeover protection (11.1): for `admin.roots.*` and `admin.config.set` over the network only
 * a token that names the method individually with `right("…")` suffices.
 */
export const STRICT_POLICIES = `allow if peer($p), holder($p), method($m), right($m);
deny if true;`;

/**
 * Policy for groups (PLANUNG GZ4): a token proves its groups when it belongs to the peer and its
 * checks hold with the facts `peer`, `node` and `time` alone; no method, no access.datalog.
 */
export const GROUP_POLICY = "allow if peer($p), holder($p);";

/**
 * Policies for tokens of a root with a scope (8.12, PLANUNG BR5, TK1): with `direct` the rules for
 * `right` and `right_prefix`, and one rule for each of `groups`, the groups of the scope that give
 * the method of this call. The policy names neither the method nor the rights of a group: facts of
 * the authority block count like those of the authorizer, so a restricted root could write them into
 * its own token. Which groups those are is decided in code before (`scopeRules`).
 */
export function scopePolicies(direct: boolean, groups: string[]): string {
	const lines: string[] = [];
	if (direct) {
		lines.push("allow if peer($p), holder($p), method($m), right($m);");
		lines.push("allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);");
	}
	for (const g of groups) lines.push(`allow if peer($p), holder($p), group("${g}");`);
	lines.push("deny if true;");
	return lines.join("\n");
}

/** The rights of a group from access.datalog (8.4), looked up in code for roots with a scope (8.12). */
type GroupRights = { methods: Set<string>; prefixes: string[] };

function groupRights(facts: AccessFact[]): Map<string, GroupRights> {
	const out = new Map<string, GroupRights>();
	for (const f of facts) {
		const r = out.get(f.group) ?? { methods: new Set<string>(), prefixes: [] };
		if (f.kind === "group_right") r.methods.add(f.value);
		else r.prefixes.push(f.value);
		out.set(f.group, r);
	}
	return out;
}

/**
 * Which rules of a restricted root apply to a method (PLANUNG ZB1, SPEC 8.12): direct rights
 * only under a prefix of the scope (for `admin.*` only a prefix that itself begins with
 * `admin.`), group rights for every method except `admin.*` and only for the groups of the scope to
 * which access.datalog gives the method, never the takeover methods.
 */
export function scopeRules(scope: RootScope, method: string, rights: Map<string, GroupRights>): { direct: boolean; groups: string[] } {
	if (isTakeoverMethod(method)) return { direct: false, groups: [] };
	const admin = method.startsWith("admin.");
	const gives = (g: string) => {
		const r = rights.get(g);
		return r !== undefined && (r.methods.has(method) || r.prefixes.some((p) => method.startsWith(p)));
	};
	return {
		direct: scope.prefixes.some((p) => method.startsWith(p) && (!admin || p.startsWith("admin."))),
		groups: admin ? [] : scope.groups.filter(gives),
	};
}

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

/**
 * Recommended limits from SPEC 9.2: 1000 facts, 100 iterations, 5 ms, 4096 bytes and 8
 * blocks per token, 8 tokens per peer.
 */
export const DEFAULT_AUTHORIZER_LIMITS: AuthorizerLimits = { facts: 1000, iterations: 100, timeMs: 5, tokenSize: 4096, tokenBlocks: 8, tokensPerPeer: 8 };

/** Duration for which a decision is valid (SPEC 8.5). */
export const DECISION_CACHE_MS = 60_000;
/** Maximum number of cached decisions; above it the cache is cleared. */
export const MAX_CACHE = 10_000;
/** At most this many arguments become `arg` facts. */
export const MAX_ARG_FACTS = 16;
/** Longest string taken over as an `arg` fact (bytes UTF-8). */
export const MAX_ARG_STRING = 1024;

import { countsUnder, entriesFor, EVERYBODY, findPartner, type FoundPartner, type HeldMandate, isRevoked, mandateFact, rulesFor, takeMandates } from "./authorizer-partner.ts";
import { tokenRef, type TokenBundle } from "./token.ts";
export type { BundleMandate, TokenBundle } from "./token.ts";
export { MAX_BUNDLE_MANDATES, tokenRef } from "./token.ts";
export { checkedBundle, MAX_MANDATES, MAX_PARTNER_MANDATES } from "./authorizer-partner.ts";

/** A trusted root; `scope` only for a restricted root (PLANUNG BR1–BR5, ZB1), `issuer` for a partner: who has signed its mandate (8.13). */
export type TrustedRoot = { id: Uint8Array; key: unknown; pqKey?: Uint8Array; scope?: RootScope; issuer?: Uint8Array };

type StoredToken = {
	ref: string;
	root: Uint8Array;
	biscuit: unknown;
	revocationIds: string[];
	usesArg: boolean;
	/** It gets this part of the steps (`tokenWeight`). */
	weight: number;
	/** Group facts of the authority block (PLANUNG GZ3); valid only after evaluation. */
	groups: string[];
	/** What its root has signed about that ({@link authorityEnd}): no other block counts for `maxDays` (8.12). */
	rootEnd?: number;
	/** It counts only under a mandate of one of these ({@link tokenMandateFrom}). */
	mandateFrom?: Uint8Array[];
	/** Unix second from which on it holds no more ({@link tokenEndOf}). */
	end: number | undefined;
};

/** Groups of a peer per token that passed evaluation, with its root (PLANUNG GZ5). */
type GroupEntry = { root: string; groups: string[] };

/**
 * Authorizer of a node (SPEC 8.5): trusted roots, local facts from `access`, limits,
 * revoked IDs, the tokens presented per peer and the cached decisions and groups.
 */
export type Authorizer = {
	b: BiscuitLib;
	profile: Profile;
	node: Uint8Array;
	roots: TrustedRoot[];
	local: string;
	/** The same facts by group, for roots with a scope (8.12). */
	rights: Map<string, GroupRights>;
	/** Number of local facts; they do not count against `limits.facts` (9.2). */
	localFacts: number;
	limits: AuthorizerLimits;
	/** Revoked IDs (hex), each with the roots (hex) that have revoked it (PLANUNG DK23). */
	revoked: Map<string, Set<string>>;
	/** Mandates that came along with tokens (8.13). */
	mandates: HeldMandate[];
	peers: Map<string, StoredToken[]>;
	cache: Map<string, { allow: boolean; until: number }>;
	/** Groups per peer, 60 s like decisions (PLANUNG GZ5). */
	groupCache: Map<string, { entries: GroupEntry[]; until: number }>;
	/** Checks per peer that ended because of time or cost much, in a window of `BUSY_WINDOW_MS` (9.2, PLANUNG HL2, TK4). */
	busy: Map<string, BusyChecks>;
	/** How many checks ended because of time so far, of all peers. */
	slow: number;
	/** `adminRemote` from node.json: methods under takeover protection over the network (11.1). */
	adminRemote: boolean;
	/** Counts the changes of roots, scopes, group rights and revocations: a `TokenGrant` from before is to be looked at again. */
	version: number;
};

/**
 * Options of `createAuthorizer`: profile, own peer ID, trusted roots, local access facts,
 * limits (missing ones from `DEFAULT_AUTHORIZER_LIMITS`), known revocations and
 * `adminRemote`.
 */
export type AuthorizerOptions = {
	profile: Profile;
	/** Own peer ID (fact `node`). */
	node: Uint8Array;
	/** Trusted roots (binary); the own root belongs to them (8.1): `createRoot(seed, profile).rootId`. */
	roots: Uint8Array[];
	access?: AccessFact[];
	limits?: Partial<AuthorizerLimits>;
	/** Known revocations (revocation IDs). */
	revoked?: Uint8Array[];
	adminRemote?: boolean;
};

/** Result of `addToken`: `ok` or the reason for rejection. */
export type AddResult = "ok" | "duplicate" | "precheck:size" | "precheck:blocks" | "precheck:version" | "precheck:format" | "root" | "mandate" | "seal" | "revoked" | "holder" | "limit";

/**
 * Creates an authorizer. Loads `biscuit-wasm` and evaluates a probe token once,
 * so that the first real check does not fail on the time limit (9.2).
 */
export async function createAuthorizer(o: AuthorizerOptions): Promise<Authorizer> {
	const b = await loadBiscuit();
	const roots: TrustedRoot[] = o.roots.map((id) => ({ id: id.slice(), key: b.PublicKey.fromBytes(rootIdEd25519(id), b.SignatureAlgorithm.Ed25519) }));
	const az: Authorizer = {
		b,
		profile: o.profile,
		node: o.node.slice(),
		roots,
		local: accessCode(o.access ?? []),
		rights: groupRights(o.access ?? []),
		localFacts: (o.access ?? []).length,
		limits: { ...DEFAULT_AUTHORIZER_LIMITS, ...o.limits },
		revoked: new Map((o.revoked ?? []).map((id) => [toHex(id), new Set([EVERYBODY])])),
		mandates: [],
		peers: new Map(),
		cache: new Map(),
		groupCache: new Map(),
		busy: new Map(),
		slow: 0,
		adminRemote: o.adminRemote ?? false,
		version: 0,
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
	for (const m of ["probe", "probe.x", "other", "probe"]) runOnce(az, { biscuit: t, weight: 1 }, code(m), 0, 1000);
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

/** ML-DSA-65 key of a root or partner, if known (own root, configured or from the first valid token, 8.11). */
export function rootPqKeyOf(az: Authorizer, id: Uint8Array): Uint8Array | undefined {
	return [...az.roots, ...az.mandates.map((h) => h.root)].find((r) => r.pqKey && equalBytes(r.id, id))?.pqKey?.slice();
}

/** Sets the ML-DSA-65 key of a known root (e.g. from `roots/<root-id>.pq`); `false` if the root is missing or the key does not match the hash. */
export function setRootPqKey(az: Authorizer, id: Uint8Array, key: Uint8Array): boolean {
	const r = az.roots.find((x) => equalBytes(x.id, id));
	if (!r || !rootPqKeyMatches(id, key)) return false;
	r.pqKey = key.slice();
	return true;
}

/**
 * Adds a root (admin.roots.add); `false` if the ID does not match the profile or the key not the ID. A new root has
 * no scope; `setRootScope` gives it one (PLANUNG BR1). A known root stays as it is.
 */
export function addRoot(az: Authorizer, id: Uint8Array, pqKey?: Uint8Array): boolean {
	if ((az.profile === "pq" && rootIdProfile(id) !== "pq") || (pqKey && !rootPqKeyMatches(id, pqKey))) return false;
	if (az.roots.some((r) => equalBytes(r.id, id))) return true;
	let key: unknown;
	try {
		key = az.b.PublicKey.fromBytes(rootIdEd25519(id), az.b.SignatureAlgorithm.Ed25519);
	} catch {
		return false;
	}
	az.roots.push({ id: id.slice(), key, ...(pqKey ? { pqKey: pqKey.slice() } : {}) });
	dropRevoked(az); // those of a partner may count for more now
	return true;
}

/**
 * Sets the scope of a known root (PLANUNG BR1–BR8); `null` = unrestricted. Clears the decision
 * and group caches; loaded tokens stay. `false` if the root is unknown.
 */
export function setRootScope(az: Authorizer, id: Uint8Array, scope: RootScope | null): boolean {
	const r = az.roots.find((x) => equalBytes(x.id, id));
	if (!r) return false;
	if (scope) r.scope = copyScope(scope);
	else delete r.scope;
	dropRevoked(az); // its revocations may count for more now
	return true;
}

/** Scope of a root; `null` = unrestricted or unknown. */
export function rootScopeOf(az: Authorizer, id: Uint8Array): RootScope | null {
	const s = az.roots.find((x) => equalBytes(x.id, id))?.scope;
	return s ? copyScope(s) : null;
}

const copyScope = (s: RootScope): RootScope => ({ ...s, prefixes: [...s.prefixes], groups: [...s.groups] });

/** Groups of a token that count (PLANUNG BR9): with a restricted root or a partner only those in its scope. */
function scopedGroups(st: StoredToken, root: TrustedRoot): string[] {
	const { scope } = root;
	return scope ? st.groups.filter((g) => scope.groups.includes(g)) : st.groups;
}

/** Removes a root together with the tokens it signed (admin.roots.remove). */
export function removeRoot(az: Authorizer, id: Uint8Array): void {
	az.roots = az.roots.filter((r) => !equalBytes(r.id, id));
	for (const [p, list] of az.peers) {
		const keep = list.filter((x) => !equalBytes(x.root, id));
		if (keep.length) az.peers.set(p, keep);
		else az.peers.delete(p);
	}
	clearCaches(az);
}

/** Replaces the local group rights (admin.groups.*). */
export function setAccess(az: Authorizer, facts: AccessFact[]): void {
	az.local = accessCode(facts);
	az.rights = groupRights(facts);
	az.localFacts = facts.length;
	clearCaches(az);
}

/** Checks a presented token and stores it for the peer (8.2, 8.7, 8.8, 8.11), with the mandates it brings (8.13). */
export function addToken(az: Authorizer, peer: Uint8Array, t: TokenBundle, nowMs = Date.now()): AddResult {
	const p = toHex(peer);
	// One whose mandates are over takes no slot, and it may come again with a new one (8.13).
	const list = (az.peers.get(p) ?? []).filter((x) => entriesFor(az, x.root, nowMs).some((e) => countsUnder(x, e)));
	const r = verifyToken(az, peer, t, list, nowMs);
	if (typeof r === "string") return r;
	// Bound to a mandate, and there is none for it here: no slot (8.13, PLANUNG DK33).
	if (![...entriesFor(az, r.token.root, nowMs), ...r.fresh.map((h) => h.root)].some((e) => countsUnder(r.token, e))) return "mandate";
	if (r.fresh.length && takeMandates(az, r.fresh, nowMs)) clearCaches(az);
	list.push(r.token);
	az.peers.set(p, list);
	clearPeerCache(az, p);
	return "ok";
}

/** Checks a token like {@link addToken} without storing it (admin.tokens.put with the own peer ID). */
export function checkToken(az: Authorizer, peer: Uint8Array, t: TokenBundle): AddResult {
	const r = verifyToken(az, peer, t, [], Date.now());
	return typeof r === "string" ? r : "ok";
}

/** A token that passed every check, and the mandates that came along and are new. */
type Verified = { token: StoredToken; fresh: HeldMandate[] };

function verifyToken(az: Authorizer, peer: Uint8Array, t: TokenBundle, list: StoredToken[], nowMs: number): Verified | AddResult {
	try {
		tokenPrecheck(t.token, { maxSize: az.limits.tokenSize, maxBlocks: az.limits.tokenBlocks });
	} catch (e) {
		if (isAlligatorError(e)) return `precheck:${e.code.replace("token-", "")}` as AddResult;
		throw e;
	}
	const ref = toHex(tokenRef(t.token));
	if (list.some((x) => x.ref === ref)) return "duplicate";
	if (list.length >= az.limits.tokensPerPeer) return "limit";
	const open = (key: unknown): unknown => {
		try {
			return az.b.Biscuit.fromBytes(t.token, key);
		} catch {
			return undefined; // signed by another root
		}
	};
	let found: FoundPartner | undefined;
	for (const root of az.roots) {
		const biscuit = open(root.key);
		if (biscuit === undefined) continue;
		found = { root, biscuit, fresh: [] };
		break;
	}
	found ??= findPartner(az, t, open, nowMs);
	if (!found) return t.mandates ? "mandate" : "root";
	const ids = revocationIds(found.biscuit as { getRevocationIdentifiers(): unknown[] });
	// The same blocks can be written with other bytes, and so with another ref (8.7, PLANUNG TK6).
	const same = ids.map(toHex).join();
	if (list.some((x) => x.revocationIds.join() === same)) return "duplicate";
	const owner = found.root.id;
	if (ids.some((id) => isRevoked(az, toHex(id), owner))) return "revoked";
	if (az.profile === "pq") {
		const root = found.root;
		if (rootIdProfile(root.id) !== "pq" || !t.seal) return "seal";
		const key = t.rootPqKey ?? rootPqKeyOf(az, root.id);
		if (!key || !verifySeal(root.id, key, ids[0]!, t.seal)) return "seal";
		root.pqKey ??= key.slice();
	} else if (t.rootPqKey && rootPqKeyMatches(owner, t.rootPqKey)) {
		// Not needed for the token here, but for what a hybrid root revokes (8.8, PLANUNG DK40).
		found.root.pqKey ??= t.rootPqKey.slice();
	}
	// Only tokens of this peer take a slot and admit it (8.10).
	if (!tokenHolders(t.token).some((h) => equalBytes(h, peer))) return "holder";
	const token = { ref, root: owner, biscuit: found.biscuit, revocationIds: ids.map(toHex), usesArg: tokenSymbols(t.token).includes("arg"), weight: tokenWeight(t.token), groups: tokenGroups(t.token), end: tokenEndOf(t.token), rootEnd: authorityEnd(t.token), mandateFrom: tokenMandateFrom(t.token) };
	return { token, fresh: found.fresh };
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

/** Who has revoked what: a root and the ID of a block or a mandate (8.8, 8.13). */
export type RevokedBy = { rootId: Uint8Array; revocationId: Uint8Array };

/**
 * Forgets revocations whose entry was deleted after `until` (8.8): the token has
 * expired anyway by then, and the list does not grow forever.
 */
export function forgetRevoked(az: Authorizer, list: RevokedBy[]): void {
	for (const x of list) {
		const by = az.revoked.get(toHex(x.revocationId));
		if (by?.delete(toHex(x.rootId)) && by.size === 0) az.revoked.delete(toHex(x.revocationId));
	}
	if (list.length) clearCaches(az);
}

/** Adds revocations of roots (8.8): they count for what this root has signed, those of a root without a scope for everything. */
export function revokeBy(az: Authorizer, list: RevokedBy[]): void {
	for (const x of list) noteRevoked(az, toHex(x.revocationId), toHex(x.rootId));
	dropRevoked(az);
}

/** Revokes IDs as the application itself, without a signed entry: they count whoever signed the token. */
export function revoke(az: Authorizer, ids: Uint8Array[]): void {
	for (const id of ids) noteRevoked(az, toHex(id), EVERYBODY);
	dropRevoked(az);
}

function noteRevoked(az: Authorizer, id: string, by: string): void {
	const known = az.revoked.get(id);
	if (known) known.add(by);
	else az.revoked.set(id, new Set([by]));
}

/** Drops the tokens that are revoked now and clears the caches (8.5, 8.8). */
function dropRevoked(az: Authorizer): void {
	for (const [p, list] of az.peers) {
		const keep = list.filter((x) => !x.revocationIds.some((id) => isRevoked(az, id, x.root)));
		if (keep.length) az.peers.set(p, keep);
		else az.peers.delete(p);
	}
	clearCaches(az);
}

function clearPeerCache(az: Authorizer, p: string): void {
	for (const k of az.cache.keys()) if (k.startsWith(p + "/")) az.cache.delete(k);
	az.groupCache.delete(p);
}

function clearCaches(az: Authorizer): void {
	az.version++;
	az.cache.clear();
	az.groupCache.clear();
}

/**
 * A token the peer has presented, by its ref, if it holds on this node at `now` (EL24): its root and the
 * groups it gives here. Without the caches: a decision may be a minute old.
 */
export function tokenHere(az: Authorizer, peer: Uint8Array, ref: Uint8Array, now: Date): { root: Uint8Array; groups: string[] } | undefined {
	const p = toHex(peer);
	const r = toHex(ref);
	const t = az.peers.get(p)?.find((x) => x.ref === r);
	if (!t) return undefined;
	const code = groupCode(az, p, now);
	const good = counted(az, p, () => rulesFor(az, t, now.getTime()).filter((r) => run(az, p, t, code + mandateFact(r), 0) === "allow"));
	return good.length ? { root: t.root, groups: [...new Set(good.flatMap((root) => scopedGroups(t, root)))] } : undefined;
}

/** Number of tokens a peer has presented. */
export function peerTokenCount(az: Authorizer, peer: Uint8Array): number {
	return az.peers.get(toHex(peer))?.length ?? 0;
}

/**
 * Does a token of the peer admit it (8.10, PLANUNG RE2)? One that has ended does not, nor one of a partner
 * without a mandate that counts (8.13), nor one that holds for longer than its root may give (8.12).
 */
export function tokenAdmits(az: Authorizer, peer: Uint8Array, nowMs = Date.now()): boolean {
	const now = Math.floor(nowMs / 1000);
	return (az.peers.get(toHex(peer)) ?? []).some((t) => (t.end === undefined || t.end > now) && rulesFor(az, t, nowMs).length > 0);
}

/** A call from the authorizer's point of view (8.3). */
export type CallFacts = { peer: Uint8Array; method: string; kind: number; args?: Value[]; now: Date };

/** Result of `authorize`: whether the call is allowed and whether the decision came from the cache. */
export type Decision = {
	allow: boolean;
	cached: boolean;
	/** Not allowed only because a check ended for lack of time: `429` `busy` instead of `403` (8.5, PLANUNG HL1). */
	busy: boolean;
};

const utf8 = new TextEncoder();

/** Datalog literal for an argument, or `undefined` if it does not become an `arg` fact (8.3). */
export function argLiteral(v: Value): string | undefined {
	if (typeof v === "boolean") return v ? "true" : "false";
	// −2^63 is left out: not every Datalog parser reads the literal (sign separate).
	if (typeof v === "bigint") return v > -(1n << 63n) && v < 1n << 63n ? v.toString() : undefined;
	if (typeof v === "number") return Number.isSafeInteger(v) && !Object.is(v, -0) ? String(v) : undefined;
	// Empty bytes are left out: not every Datalog parser reads `hex:` without digits (PLANUNG TK2).
	if (v instanceof Uint8Array) return v.length ? `hex:${toHex(v)}` : undefined;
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
	if (c.method === "" || !isRightName(c.method)) return undefined;
	const lines = [`peer(hex:${toHex(c.peer)});`, `node(hex:${toHex(az.node)});`, `method("${c.method}");`, `kind(${c.kind});`, `time(${datalogTime(c.now)});`];
	(c.args ?? []).slice(0, MAX_ARG_FACTS).forEach((v, i) => {
		const lit = argLiteral(v);
		if (lit !== undefined) lines.push(`arg(${i}, ${lit});`);
	});
	return lines.join("\n");
}

/**
 * Result of an evaluation. `limit`: too many facts or iterations; `busy`: it took too long, which
 * says nothing about the right (8.5, PLANUNG HL1). Neither is cached: which limit hits first
 * depends on library and load.
 */
type Outcome = "allow" | "deny" | "limit" | "busy";

/** Maximum facts of a call: peer, node, method, kind, time, mandate and the `arg` facts. */
const CALL_FACTS = 6 + MAX_ARG_FACTS;

/**
 * Steps (facts looked at) per ms of the time limit. The library reads the clock only between
 * rules and checks, so a single join over many facts would run for minutes: the steps end it
 * (9.2, PLANUNG HL10). They are meant to be a little more than a computer manages in the time.
 */
export const STEPS_PER_MS = 10_000;

/** What of a token is evaluated: with the part of the steps it gets. */
type Evaluated = Pick<StoredToken, "biscuit" | "weight">;

/** This many checks of a peer per window may end because of time; then none starts until the window ends (9.2, PLANUNG HL2). */
export const BUSY_CHECKS = 8;
export const BUSY_WINDOW_MS = 1000;
/** These checks may take this part of the time (one quarter), however slow the computer is (PLANUNG HL20). */
export const BUSY_SHARE = 4;
/**
 * A decision that takes longer than this part of the time limit (a fifth) counts for that quarter too,
 * even if no check of it reached the limit: 8 tokens just below it cost almost 40 ms (PLANUNG TK4).
 */
export const COSTLY_SHARE = 5;

/** Checks of a peer that ended because of time or cost much: the start of the first, how many ended, how many ms all took. */
export type BusyChecks = { from: number; n: number; ms: number };

/** Until when the counter counts: a window long enough that its checks took at most the share. */
const busyUntil = (w: BusyChecks): number => w.from + Math.max(BUSY_WINDOW_MS, w.ms * BUSY_SHARE);

/** Too many checks, or they took too long together. */
const isSpent = (w: BusyChecks): boolean => w.n >= BUSY_CHECKS || w.ms * BUSY_SHARE >= BUSY_WINDOW_MS;

/** No further check starts, as long as the window lasts. */
export const busyLimited = (w: BusyChecks, now: number): boolean => now < busyUntil(w) && isSpent(w);

/**
 * Evaluates a token of the peer `p` (hex), inside `counted`. Ended because of time: once more, for the computer may
 * have been busy (9.2: wall-clock time); ended because of its steps: not, the token is to blame.
 * `extra`: local facts besides access.datalog. `full`: the peer had too many such checks; a decision
 * over several tokens asks once before the first, so a slow token never hides a good one.
 */
function run(az: Authorizer, p: string, t: Evaluated, code: string, extra = 0, full = isFull(az, p)): Outcome {
	if (full) return "busy";
	let o = runOnce(az, t, code, extra, az.limits.timeMs);
	if (o === "time") o = runOnce(az, t, code, extra, az.limits.timeMs);
	if (o !== "time" && o !== "steps") return o;
	az.slow++;
	return "busy";
}

/** The question whether a token of the peer `p` (hex) holds here, whatever it is for. */
const groupCode = (az: Authorizer, p: string, now: Date): string => `peer(hex:${p});\nnode(hex:${toHex(az.node)});\ntime(${datalogTime(now)});\n${GROUP_POLICY}`;

/**
 * Runs `f`, one question about the tokens of the peer `p` (hex), and counts what it cost: always if a
 * check in it ended because of time, otherwise from `COSTLY_SHARE` of the time limit on (9.2). `own` counts
 * it as well.
 */
function counted<T>(az: Authorizer, p: string, f: () => T, own?: BusyChecks): T {
	const [slow, now] = [az.slow, monotonicNow()];
	const r = f();
	const [n, ms] = [az.slow - slow, monotonicNow() - now];
	if (n === 0 && ms * COSTLY_SHARE < az.limits.timeMs) return r;
	if (own) [own.n, own.ms] = [own.n + n, own.ms + ms];
	const w = az.busy.get(p);
	if (w && now < busyUntil(w)) az.busy.set(p, { from: w.from, n: w.n + n, ms: w.ms + ms });
	else az.busy.set(p, { from: now, n, ms });
	return r;
}

function isFull(az: Authorizer, p: string): boolean {
	const w = az.busy.get(p);
	return w !== undefined && busyLimited(w, monotonicNow());
}

/** Removes the counters of `BUSY_CHECKS` that limit nothing any more (13.3). */
export function sweepBusyChecks(az: Authorizer, now = monotonicNow()): void {
	for (const [p, w] of az.busy) if (now >= busyUntil(w)) az.busy.delete(p);
}

function runOnce(az: Authorizer, t: Evaluated, code: string, extra: number, timeMs: number): "allow" | "deny" | "limit" | "time" | "steps" {
	const ab = new az.b.AuthorizerBuilder();
	// max_facts counts all facts of the world; the limit however applies to those from the token (9.2).
	const maxFacts = az.limits.facts + az.localFacts + extra + CALL_FACTS;
	ab.setLimits({ max_facts: maxFacts, max_iterations: az.limits.iterations, max_time_micro: timeMs * 1000, max_steps: Math.max(1, Math.floor((timeMs * STEPS_PER_MS) / t.weight)) });
	try {
		ab.addCode(code);
		ab.buildAuthenticated(t.biscuit).authorize();
		return "allow";
	} catch (e) {
		const err = e as { type?: string; value?: { type?: string } } | undefined;
		if (err?.type !== "run_limit") return "deny";
		return err.value?.type === "timeout" ? "time" : err.value?.type === "too_many_steps" ? "steps" : "limit";
	}
}

/** Asks for each rule that holds for a token ({@link rulesFor}) until one allows it; otherwise what says least about the right. */
function anyRule(az: Authorizer, t: StoredToken, now: Date, f: (root: TrustedRoot) => Outcome): Outcome {
	let out: Outcome = "deny";
	for (const root of rulesFor(az, t, now.getTime())) {
		const o = f(root);
		if (o === "allow") return o;
		if (o === "busy" || out === "deny") out = o;
	}
	return out;
}

/** What one token says about a call. */
function evaluate(az: Authorizer, t: StoredToken, c: CallFacts, full?: boolean): Outcome {
	return anyRule(az, t, c.now, (root) => evaluateAs(az, root, t, c, full));
}

/** What a token says about a call, by the scope of `root`: that of its root, or that of a mandate. */
function evaluateAs(az: Authorizer, root: TrustedRoot, t: StoredToken, c: CallFacts, full?: boolean): Outcome {
	const takeover = isTakeoverMethod(c.method);
	const facts = callFacts(az, c);
	if (facts === undefined || (takeover && !az.adminRemote)) return "deny";
	let policies = takeover ? STRICT_POLICIES : POLICIES;
	if (root.scope) {
		// PLANUNG ZB1, TK1: a restricted root grants direct rights only within its prefixes and group
		// rights only outside admin.* and as access.datalog says; never the takeover methods.
		const r = scopeRules(root.scope, c.method, az.rights);
		if (!r.direct && r.groups.length === 0) return "deny";
		policies = scopePolicies(r.direct, r.groups);
	}
	return run(az, toHex(c.peer), t, `${facts}\n${mandateFact(root)}${az.local}\n${policies}`, 0, full);
}

/** `evaluate` for a question of its own: asks the limit before and counts what it cost. */
function ask(az: Authorizer, t: StoredToken, c: CallFacts): Outcome {
	return counted(az, toHex(c.peer), () => evaluate(az, t, c));
}

/** Until when an answer from these tokens may be kept: not beyond the next one that ends, or the next mandate (8.5, PLANUNG RE3, DK22). */
function cacheUntil(az: Authorizer, list: StoredToken[], now: number): number {
	const mandates = list.length ? az.mandates.map((h) => h.mandate.until) : [];
	const ends = [...list.map((t) => t.end), ...mandates].filter((s) => s !== undefined && s * 1000 > now) as number[];
	return Math.min(now + DECISION_CACHE_MS, ...ends.map((s) => s * 1000));
}

/** Decides a call (8.5). Without a token nothing is allowed (local transport: caller). */
export function authorize(az: Authorizer, c: CallFacts): Decision {
	const p = toHex(c.peer);
	const key = `${p}/${c.method}`;
	const now = c.now.getTime();
	const hit = az.cache.get(key);
	if (hit && now < hit.until) return { allow: hit.allow, cached: true, busy: false };
	const list = az.peers.get(p) ?? [];
	let allow = false;
	let limited = false;
	let busy = false;
	const full = isFull(az, p);
	counted(az, p, () => {
		for (const t of list) {
			const o = evaluate(az, t, c, full);
			if (o === "allow") {
				allow = true;
				break;
			}
			if (o === "busy") busy = true;
			if (o !== "deny") limited = true;
		}
	});
	// Do not cache: tokens with `arg` (8.5) and denials due to a run limit.
	if (!list.some((t) => t.usesArg) && (allow || !limited)) {
		if (az.cache.size >= MAX_CACHE) az.cache.clear();
		az.cache.set(key, { allow, until: cacheUntil(az, list, now) });
	}
	return { allow, cached: false, busy: busy && !allow };
}

/**
 * A right of a peer that outlives its connection (`"verify"` of the DHT, 2.3): `until` (Unix time
 * in ms) is when its tokens end, at most the time asked for; `holds` says whether they still give
 * the right, to be asked again when `Authorizer.version` has changed.
 */
export type TokenGrant = { until: number; holds: (now: Date) => boolean };

/**
 * The right of a peer to call `method`, from the tokens it has presented on its connection; without
 * the cache for decisions. Undefined: it has none now. The right holds as long as one of the tokens
 * gives it, at most for `maxS` seconds. When a token ends is found by asking it about later times,
 * so any form of an expiry counts, also in an added block.
 */
export function tokenGrant(az: Authorizer, peer: Uint8Array, method: string, now: Date, maxS: number): TokenGrant | undefined {
	const at = (s: number): CallFacts => ({ peer, method, kind: 0, args: [], now: new Date(s * 1000) });
	const start = Math.floor(now.getTime() / 1000);
	const tokens = (az.peers.get(toHex(peer)) ?? []).filter((t) => ask(az, t, at(start)) === "allow");
	if (tokens.length === 0) return undefined;
	const end = (t: StoredToken): number => {
		if (ask(az, t, at(start + maxS)) === "allow") return start + maxS;
		let [good, bad] = [start, start + maxS];
		while (bad - good > 1) {
			const mid = Math.floor((good + bad) / 2);
			if (ask(az, t, at(mid)) === "allow") good = mid;
			else bad = mid;
		}
		return bad;
	};
	const holds = (d: Date) => {
		const s = Math.floor(d.getTime() / 1000);
		// a run limit reached under load takes nothing away that has been given
		return tokens.some((t) => !t.revocationIds.some((id) => isRevoked(az, id, t.root)) && ask(az, t, at(s)) !== "deny");
	};
	return { until: Math.max(...tokens.map(end)) * 1000, holds };
}

/**
 * Does a token that came along with something its holder has signed give `peer` the right to `method`
 * now (2.6)? Only tokens of `roots` count. Nothing is stored.
 */
export function bundleAllows(az: Authorizer, peer: Uint8Array, t: TokenBundle, method: string, now: Date, roots: Uint8Array[]): boolean {
	const st = verifyToken(az, peer, t, [], now.getTime());
	if (typeof st === "string" || !roots.some((r) => equalBytes(r, st.token.root))) return false;
	return ask(az, st.token, { peer, method, kind: 0, args: [], now }) === "allow";
}

/**
 * Has the peer presented a token that is valid at this moment, whatever it is for (2.6)? Without the
 * caches: a decision may be a minute old. A token only for certain methods counts if one of `calls`
 * is among them. These may be many: together the tokens may take as long as calls that follow each other,
 * each its part of it, so that a slow one does not hide a good one behind it (9.2, PLANUNG NS13).
 */
export function holdsValidToken(az: Authorizer, peer: Uint8Array, now: Date, calls: Array<Omit<CallFacts, "peer" | "now">> = []): boolean {
	const p = toHex(peer);
	const code = groupCode(az, p, now);
	const [full, list] = [isFull(az, p), az.peers.get(p) ?? []];
	// at least two: a single one may have ended because the computer was busy
	const [n, ms] = [Math.max(2, Math.floor(BUSY_CHECKS / list.length)), BUSY_WINDOW_MS / BUSY_SHARE / list.length];
	return list.some((t) => {
		const own: BusyChecks = { from: 0, n: BUSY_CHECKS - n, ms: BUSY_WINDOW_MS / BUSY_SHARE - ms };
		const holds = (f: () => Outcome) => !isSpent(own) && counted(az, p, f, own) === "allow";
		return holds(() => anyRule(az, t, now, (r) => run(az, p, t, code + mandateFact(r), 0, full))) || calls.some((c) => holds(() => evaluate(az, t, { ...c, peer, now }, full)));
	});
}

/** Groups a peer proves (PLANUNG GZ3–GZ5), and whether they came from the cache. */
export type PeerGroups = { groups: string[]; cached: boolean };

/**
 * Groups a peer proves with its tokens (PLANUNG GZ3–GZ6): only `group` facts of the authority
 * block, only from tokens that belong to the peer and whose checks hold with `peer`, `node` and
 * `time`. `roots` narrows down to tokens of these roots (`trustGroupsFrom`); missing = all
 * trusted roots. Cached for 60 s per peer; a token that reaches a run limit gives no groups,
 * and then nothing is cached.
 */
export function peerGroups(az: Authorizer, peer: Uint8Array, now: Date, roots?: Uint8Array[]): PeerGroups {
	const p = toHex(peer);
	const t = now.getTime();
	const hit = az.groupCache.get(p);
	let entries: GroupEntry[];
	let cached = false;
	if (hit && t < hit.until) {
		entries = hit.entries;
		cached = true;
	} else {
		entries = [];
		let limited = false;
		const code = groupCode(az, p, now);
		const list = az.peers.get(p) ?? [];
		const full = isFull(az, p);
		counted(az, p, () => {
			for (const st of list)
				for (const root of rulesFor(az, st, t)) {
					const groups = scopedGroups(st, root);
					if (!groups.length) continue;
					const o = run(az, p, st, code + mandateFact(root), 0, full);
					if (o === "allow") entries.push({ root: toHex(st.root), groups });
					else if (o !== "deny") limited = true;
				}
		});
		if (!limited) {
			if (az.groupCache.size >= MAX_CACHE) az.groupCache.clear();
			az.groupCache.set(p, { entries, until: cacheUntil(az, list, t) });
		}
	}
	const allowed = roots && new Set(roots.map(toHex));
	const out = new Set<string>();
	for (const e of entries) if (!allowed || allowed.has(e.root)) for (const g of e.groups) out.add(g);
	return { groups: [...out].sort(), cached };
}

/**
 * Groups of the own tokens (`held/`) for `admin.status` (PLANUNG 4e.6): each token must be valid
 * for `peer` against the roots of this authorizer and pass the group policy with `node` = own
 * node. Only a hint for the operator: whether a caller accepts them depends on its roots.
 */
export function heldGroups(az: Authorizer, peer: Uint8Array, bundles: TokenBundle[], now: Date): string[] {
	const p = toHex(peer);
	const code = groupCode(az, p, now);
	const out = new Set<string>();
	for (const b of bundles) {
		const st = verifyToken(az, peer, b, [], now.getTime());
		if (typeof st === "string") continue;
		for (const root of rulesFor(az, st.token, now.getTime())) {
			const groups = scopedGroups(st.token, root);
			if (groups.length && counted(az, p, () => run(az, p, st.token, code + mandateFact(root), 0)) === "allow") for (const g of groups) out.add(g);
		}
	}
	return [...out].sort();
}

/** Sets `trustGroupsFrom` of node.json anew (admin.config.set, PLANUNG GZ6): clears the group cache. */
export function clearGroupCache(az: Authorizer): void {
	az.groupCache.clear();
}
