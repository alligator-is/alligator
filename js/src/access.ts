/**
 * Access (SPEC 8.7, 8.10; PLANUNG 3.4): token store on disk, admission of peers
 * and the data the call layer (rpc.ts) needs for it. Only data and functions.
 *
 * - The **store** keeps presented tokens under their `token-ref` (`tokens/<ref>`, CBOR
 *   `[token-bytes, ? seal, ? root-pq-key]`), at most `max` entries; the least recently
 *   used ones are dropped. Without a directory, in memory only.
 * - The **access** belongs to the node and applies to all connections: authorizer, mode,
 *   store and the number of connections per peer (tokens apply per peer, 8.5).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Authorizer, removePeer, type TokenBundle, tokenRef } from "./authorizer.ts";
import { equalBytes, fromHex, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";

/** Upper bound of the token cache (SPEC 9.2). */
export const DEFAULT_TOKEN_STORE_SIZE = 10_000;
/** Time until admission in closed mode (SPEC 8.10, 9.2). */
export const DEFAULT_ADMISSION_MS = 10_000;

export type TokenStore = {
	dir?: string;
	max: number;
	/** Refs in order of use (oldest first); value only without a directory. */
	entries: Map<string, Uint8Array | null>;
};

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

/** Creates a store; with `dir`, existing files are read in by age. */
export function createTokenStore(dir?: string, max = DEFAULT_TOKEN_STORE_SIZE): TokenStore {
	const s: TokenStore = { dir, max, entries: new Map() };
	if (dir) {
		mkdirSync(dir, { recursive: true });
		const files = readdirSync(dir)
			.filter((f) => /^[0-9a-f]{32}$/.test(f))
			.map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
			.sort((a, b) => a.t - b.t);
		for (const { f } of files) s.entries.set(f, null);
		trim(s);
	}
	return s;
}

function trim(s: TokenStore): void {
	for (const ref of s.entries.keys()) {
		if (s.entries.size <= s.max) break;
		s.entries.delete(ref);
		if (s.dir) rmSync(join(s.dir, ref), { force: true });
	}
}

/** Token under `ref`; checks the hash (8.7). A broken entry is removed. */
export function storeGet(s: TokenStore, ref: Uint8Array): TokenBundle | undefined {
	const key = toHex(ref);
	if (!s.entries.has(key)) return undefined;
	let raw = s.entries.get(key) ?? undefined;
	try {
		if (s.dir) raw = readFileSync(join(s.dir, key));
		const b = raw && bundleFromValue(decodeValue(raw));
		if (b && equalBytes(tokenRef(b.token), ref)) {
			s.entries.delete(key);
			s.entries.set(key, s.dir ? null : raw!);
			return b;
		}
	} catch {
		// missing or broken: same as absent
	}
	s.entries.delete(key);
	if (s.dir) rmSync(join(s.dir, key), { force: true });
	return undefined;
}

/** Stores a verified token (atomically via a temporary file). */
export function storePut(s: TokenStore, b: TokenBundle): void {
	const key = toHex(tokenRef(b.token));
	const raw = encodeValue(bundleValue(b));
	if (s.dir) {
		const tmp = join(s.dir, `${key}.tmp`);
		writeFileSync(tmp, raw);
		renameSync(tmp, join(s.dir, key));
	}
	s.entries.delete(key);
	s.entries.set(key, s.dir ? null : raw);
	trim(s);
}

/**
 * All readable tokens in the store with their ref, without changing the order of use
 * (disclosure, 14.4). Broken entries are skipped.
 */
export function storeEntries(s: TokenStore): Array<{ ref: Uint8Array; bundle: TokenBundle }> {
	const out: Array<{ ref: Uint8Array; bundle: TokenBundle }> = [];
	for (const [key, mem] of s.entries) {
		try {
			const raw = s.dir ? readFileSync(join(s.dir, key)) : mem;
			const b = raw && bundleFromValue(decodeValue(raw));
			const ref = fromHex(key);
			if (b && equalBytes(tokenRef(b.token), ref)) out.push({ ref, bundle: b });
		} catch {
			// missing or broken
		}
	}
	return out;
}

/** Removes a token from the store (deletion, 14.4); `false` if it was missing. */
export function storeRemove(s: TokenStore, ref: Uint8Array): boolean {
	const key = toHex(ref);
	if (!s.entries.delete(key)) return false;
	if (s.dir) rmSync(join(s.dir, key), { force: true });
	return true;
}

export type AccessMode = "closed" | "open";

export type Access = {
	authorizer: Authorizer;
	mode: AccessMode;
	store: TokenStore;
	admissionMs: number;
	/** open connections per peer (hex) */
	conns: Map<string, number>;
	/**
	 * `trustGroupsFrom` of node.json (PLANUNG GZ6): roots whose tokens may confirm groups of
	 * peers; `null` = all trusted roots, empty list = none.
	 */
	trustGroupsFrom: Uint8Array[] | null;
};

export function createAccess(authorizer: Authorizer, o: { mode?: AccessMode; store?: TokenStore; admissionMs?: number; trustGroupsFrom?: Uint8Array[] | null } = {}): Access {
	return { authorizer, mode: o.mode ?? "closed", store: o.store ?? createTokenStore(), admissionMs: o.admissionMs ?? DEFAULT_ADMISSION_MS, conns: new Map(), trustGroupsFrom: o.trustGroupsFrom ?? null };
}

/** A connection of the peer is open. */
export function accessOpened(a: Access, peer: Uint8Array): void {
	const k = toHex(peer);
	a.conns.set(k, (a.conns.get(k) ?? 0) + 1);
}

/** A connection is closed; with the last one the peer's tokens are dropped (8.5). */
export function accessClosed(a: Access, peer: Uint8Array): void {
	const k = toHex(peer);
	const n = (a.conns.get(k) ?? 1) - 1;
	if (n > 0) a.conns.set(k, n);
	else {
		a.conns.delete(k);
		removePeer(a.authorizer, fromHex(k));
	}
}

/** `token-ref`s for the HELLO from own tokens. */
export function tokenRefsOf(bundles: TokenBundle[]): Uint8Array[] {
	return bundles.map((b) => tokenRef(b.token));
}
