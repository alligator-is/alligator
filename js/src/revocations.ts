/**
 * Distributing revocations (SPEC 8.8; PLANUNG 3.5): per-root store for signed entries,
 * answers to `$revocations` and what a node needs when polling. Same
 * behaviour as go/revocations.go and rust/src/revocations.rs (vectors/revocation.json).
 *
 * - An entry is fully verified before it is stored (`verifyRevocation`). Result:
 *   `ok`, `known` (this `seq` is already present), `expired` (`until` passed; not stored,
 *   but `maxSeq` rises), `root` (root not configured), `invalid`.
 * - `maxSeq` is the highest `seq` ever seen for a root, also after deleting
 *   expired entries; it is the result of `$revocations`.
 * - `gapless` is the highest `seq` up to which the node knows every one (stored,
 *   expired or already deleted); it is the `since` of the next poll. That way it fetches
 *   a `seq` that arrived before a lower one next time (8.8: `seq` rises
 *   by exactly 1 per root).
 * - With a directory: one file per root (`revocations/<root-id hex>`, CBOR
 *   `[maxSeq, [* entry], gapless]`), written atomically. On load every entry is
 *   verified again; the storage is not trusted.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { equalBytes, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, isUint, type Value } from "./cbor.ts";
import { revocationEntryPayload, rootIdProfile, rootPqKeyMatches, verifyRevocation, type Revocation } from "./roots.ts";
import { installRpcParts } from "./rpc.ts";

/** Poll interval per root (SPEC 8.8: at least every 15 min). */
export const REVOCATION_POLL_MS = 15 * 60_000;
/** The whole answer to one poll of a root has to be there after this time (SPEC 8.8, PLANUNG TK3). */
export const REVOCATION_ANSWER_MS = 30_000;
/** So many different peers have to answer per root and interval: one alone could keep an entry back (SPEC 8.8, PLANUNG RE9). */
export const REVOCATION_PEERS = 3;
/** At most this many entries are accepted per poll; the next one goes on where this one was cut off (SPEC 8.8, 9.2). */
export const MAX_REVOCATIONS_PER_POLL = 10_000;
/** The clock may go back by this much before deleted entries are fetched again (SPEC 8.8, 9.5). */
const CLOCK_SLACK_S = 300;

/**
 * Result of storing an entry: `ok`, `known` (already present), `conflict` (this `seq` is already
 * present for another revocation: the root has lost its list, PLANUNG RE5), `expired`,
 * `root` (root not configured), `full` (a partner has too many, 8.13) or `invalid`.
 */
export type RevocationResult = "ok" | "known" | "conflict" | "expired" | "root" | "full" | "invalid";

/**
 * At most this many entries of a partner are kept (8.13): its list may not fill this node. Numbers of
 * expired ones that are remembered count as well (PLANUNG DK36).
 */
export const MAX_PARTNER_REVOCATIONS = 10_000;

/**
 * What a poll of a peer has brought: not asked again before `again` (ms, monotonic). `counts`: it has answered in
 * full. `from`: its answer was cut off after this `seq`, the next one begins there (PLANUNG RE12).
 */
export type AskedPeer = { again: number; counts: boolean; from?: number };

/**
 * Revocation state of one root: its ID and ML-DSA key, the highest `seq` seen, the gapless
 * `seq` for the next poll, the stored entries and the polling state.
 */
export type RevocationRoot = {
	rootId: Uint8Array;
	rootPqKey?: Uint8Array;
	maxSeq: number;
	/** highest seq up to which every one is known; `since` of the next poll (8.8) */
	gapless: number;
	/** known seqs above `gapless` without a stored entry (expired, deleted) */
	seen: Set<number>;
	/** seq → entry */
	entries: Map<number, { entry: Uint8Array; r: Revocation }>;
	/** the latest time by the own clock (s) at which an entry was deleted or left out as expired; 0 = never (8.8) */
	dropped: number;
	/** Who was asked last and what came of it, by peer ID in hex: by peer, for a connection is quickly a new one (PLANUNG RE9). */
	asked: Map<string, AskedPeer>;
	/** goes up when everybody is to be asked again: the answer to a poll from before says nothing about that */
	round: number;
	polling: boolean;
	/**
	 * Entries from the file of a pq root while its ML-DSA key is missing (11.4); they
	 * are verified as soon as it is known. Until then the file stays as it is.
	 */
	pending?: { entries: Uint8Array[]; maxSeq: number; gapless: number };
	/** Known only through a mandate (8.13): forgotten with the last one, see {@link setPartnerRoots}. */
	partner?: boolean;
};

/**
 * Store of revocations per root (key: root ID hex), optionally with a directory for the
 * files, the poll interval and the time for one answer in ms, and how many entries one poll takes.
 */
export type RevocationStore = {
	dir?: string;
	pollMs: number;
	answerMs: number;
	perPoll: number;
	roots: Map<string, RevocationRoot>;
	/** write learned ML-DSA keys there as `<root-id hex>.pq` (11.4) */
	keysDir?: string;
};

/** pq root without ML-DSA key: its revocations cannot be verified. */
const waitsForKey = (r: RevocationRoot) => !r.rootPqKey && rootIdProfile(r.rootId) === "pq";

/** Reads `roots/<root-id hex>.pq` for the pq roots (11.4); a file that does not match the hash is skipped. */
export function loadRootPqKeys(dir: string, roots: Uint8Array[]): Map<string, Uint8Array> {
	const out = new Map<string, Uint8Array>();
	for (const id of roots) {
		if (rootIdProfile(id) !== "pq") continue;
		try {
			const k = new Uint8Array(readFileSync(join(dir, `${toHex(id)}.pq`)));
			if (rootPqKeyMatches(id, k)) out.set(toHex(id), k);
		} catch {
			// no file
		}
	}
	return out;
}

/**
 * A root whose revocations the store keeps: its root ID and, for a pq root, the ML-DSA-65 key
 * if already known.
 */
export type RevocationRootConfig = { rootId: Uint8Array; rootPqKey?: Uint8Array };

const nowSecs = (now: Date) => Math.floor(now.getTime() / 1000);
const expired = (r: Revocation, now: Date) => r.until !== 0 && r.until < nowSecs(now);

/**
 * Takes over ML-DSA-65 keys the store does not know yet (profile `pq`), e.g. from the
 * authorizer that learned them with the first valid token (8.11), stores them in
 * `keysDir` and verifies the waiting entries from the file. Returns these revocations;
 * the caller passes them to the authorizer.
 */
export function learnRootPqKeys(s: RevocationStore, keyOf: (rootId: Uint8Array) => Uint8Array | undefined, now = new Date()): Revocation[] {
	const found: Revocation[] = [];
	for (const root of s.roots.values()) {
		if (!waitsForKey(root)) continue;
		const k = keyOf(root.rootId);
		if (!k || !rootPqKeyMatches(root.rootId, k)) continue;
		root.rootPqKey = k;
		askAgain(root); // until now no entry of it could be verified: ask at once (8.8)
		if (s.keysDir) {
			mkdirSync(s.keysDir, { recursive: true });
			const file = join(s.keysDir, `${toHex(root.rootId)}.pq`);
			writeFileSync(`${file}.tmp`, k);
			renameSync(`${file}.tmp`, file);
		}
		const p = root.pending;
		root.pending = undefined;
		if (!p) continue;
		root.maxSeq = Math.max(root.maxSeq, p.maxSeq);
		root.gapless = Math.max(root.gapless, p.gapless);
		for (const e of p.entries) {
			const r = addToRoot(root, e, now);
			if (r.result === "ok") found.push(r.revocation!);
		}
	}
	return found;
}

/** Creates the store for the configured roots; with `dir` existing files are loaded and verified. */
export function createRevocationStore(roots: RevocationRootConfig[], o: { dir?: string; pollMs?: number; answerMs?: number; perPoll?: number; now?: Date } = {}): RevocationStore {
	const s: RevocationStore = { dir: o.dir, pollMs: o.pollMs ?? REVOCATION_POLL_MS, answerMs: o.answerMs ?? REVOCATION_ANSWER_MS, perPoll: o.perPoll ?? MAX_REVOCATIONS_PER_POLL, roots: new Map() };
	for (const r of roots) s.roots.set(toHex(r.rootId), newRoot(r));
	if (!o.dir) return s;
	mkdirSync(o.dir, { recursive: true });
	const now = o.now ?? new Date();
	for (const root of s.roots.values()) loadRoot(o.dir, root, now);
	return s;
}

function newRoot(r: RevocationRootConfig): RevocationRoot {
	return { rootId: r.rootId.slice(), rootPqKey: r.rootPqKey, maxSeq: 0, gapless: 0, seen: new Set(), entries: new Map(), dropped: 0, asked: new Map(), round: 0, polling: false };
}

/** Everybody is to be asked about the root again, whatever they have said before. */
function askAgain(root: RevocationRoot): void {
	root.asked.clear();
	root.round++;
}

/** Is `peer` (hex) to be asked about the root now (8.8)? Not if it was asked lately, or if enough others have answered. */
export function pollDue(s: RevocationStore, root: RevocationRoot, peer: string, now: number): boolean {
	let answered = 0;
	for (const [p, a] of root.asked) {
		if (now >= a.again + s.pollMs) root.asked.delete(p);
		else if (a.counts && now < a.again) answered++;
	}
	return answered < REVOCATION_PEERS && now >= (root.asked.get(peer)?.again ?? now);
}

/** Raise `gapless` as far as the seqs above it are known without gaps. */
function advance(root: RevocationRoot): void {
	for (;;) {
		const q = root.gapless + 1;
		if (root.seen.delete(q) || root.entries.has(q)) root.gapless = q;
		else return;
	}
}

/** Remembers a known seq without a stored entry, and when the own clock said that it has expired. */
function dropSeq(root: RevocationRoot, q: number, now: Date): void {
	if (q > root.gapless) root.seen.add(q);
	root.dropped = Math.max(root.dropped, nowSecs(now));
}

/** Was the clock ahead when an entry was deleted or left out: is that time still to come? */
const clockWasAhead = (dropped: number, now: Date) => dropped > nowSecs(now) + CLOCK_SLACK_S;

/**
 * If the own clock was ahead when entries of a root were deleted, they may still be needed: forgets
 * which are known, so that the next poll asks for all again, at once (8.8, PLANUNG TK5).
 */
export function refetchAfterClock(s: RevocationStore, now = new Date()): void {
	for (const root of s.roots.values()) {
		if (!clockWasAhead(root.dropped, now)) continue;
		root.dropped = 0;
		root.gapless = 0;
		root.seen.clear();
		// what waits for the key of a pq root says no more than the file did
		if (root.pending) root.pending.gapless = 0;
		askAgain(root);
		advance(root);
		save(s, root);
	}
}

function loadRoot(dir: string, root: RevocationRoot, now: Date): void {
	let v: Value;
	try {
		v = decodeValue(readFileSync(join(dir, toHex(root.rootId))));
	} catch {
		return; // missing or broken: start empty
	}
	// [maxSeq, [* entry], gapless, ? dropped]; without gapless (older files) catch-up starts at 0
	if (!Array.isArray(v) || v.length < 2 || v.length > 4 || !isUint(v[0]) || !Array.isArray(v[1])) return;
	const dropped = isUint(v[3]) ? v[3] : 0;
	const ahead = clockWasAhead(dropped, now);
	const gapless = !ahead && isUint(v[2]) && v[2] <= v[0] ? v[2] : 0;
	root.dropped = ahead ? 0 : dropped;
	if (waitsForKey(root)) {
		root.pending = { entries: v[1].filter((e): e is Uint8Array => e instanceof Uint8Array), maxSeq: v[0], gapless };
		return;
	}
	root.maxSeq = v[0];
	root.gapless = gapless;
	for (const e of v[1]) if (e instanceof Uint8Array) addToRoot(root, e, now);
	advance(root);
}

/**
 * Adds a root (admin.roots.add) and loads its file, if present (11.4:
 * files of removed roots stay in place). Returns the stored revocations.
 */
export function addRevocationRoot(s: RevocationStore, r: RevocationRootConfig, now = new Date()): Revocation[] {
	const key = toHex(r.rootId);
	const known = s.roots.get(key);
	if (known) known.partner = undefined; // now a root of its own
	// a known pq root still waiting for its ML-DSA key takes over the given key at once
	if (s.roots.has(key)) return r.rootPqKey ? learnRootPqKeys(s, (id) => toHex(id) === key ? r.rootPqKey : undefined, now) : [];
	const root = newRoot(r);
	s.roots.set(key, root);
	if (s.dir) loadRoot(s.dir, root, now);
	return [...root.entries.values()].map((e) => e.r);
}

/**
 * Keeps the revocations of exactly these partners besides the roots (8.13, PLANUNG DK24): takes on new ones
 * with their files and forgets those without a mandate; their files stay in place. Returns the revocations
 * that count from now on, and those that no longer do; the caller passes both to the authorizer.
 */
export function setPartnerRoots(s: RevocationStore, partners: RevocationRootConfig[], now = new Date()): { added: Revocation[]; gone: Revocation[] } {
	const wanted = new Set(partners.map((p) => toHex(p.rootId)));
	const gone: Revocation[] = [];
	for (const [key, root] of s.roots) {
		if (!root.partner || wanted.has(key)) continue;
		gone.push(...[...root.entries.values()].map((e) => e.r));
		s.roots.delete(key);
	}
	const added = partners.flatMap((p) => {
		const key = toHex(p.rootId);
		if (s.roots.has(key)) return [];
		const found = addRevocationRoot(s, p, now);
		s.roots.get(key)!.partner = true;
		return found;
	});
	return { added, gone };
}

/** Forgets a root (admin.roots.remove); its file stays in place (11.4). */
export function removeRevocationRoot(s: RevocationStore, rootId: Uint8Array): void {
	s.roots.delete(toHex(rootId));
}

function addToRoot(root: RevocationRoot, entry: Uint8Array, now: Date): { result: RevocationResult; revocation?: Revocation } {
	// Before the signature: what is there already costs nothing, and a long list of a partner no more than what is kept of it.
	const p = revocationEntryPayload(entry);
	if (!p) return { result: "invalid" };
	const old = root.entries.get(p.seq);
	if (old && equalBytes(old.entry, entry)) return { result: "known", revocation: old.r };
	if (root.partner && !old && root.entries.size + root.seen.size >= MAX_PARTNER_REVOCATIONS) return { result: "full", revocation: p }; // it comes again once there is room
	let r: Revocation;
	try {
		r = verifyRevocation(entry, root.rootId, root.rootPqKey);
	} catch {
		return { result: "invalid" };
	}
	if (old) return { result: equalBytes(old.r.revocationId, r.revocationId) ? "known" : "conflict", revocation: r };
	root.maxSeq = Math.max(root.maxSeq, r.seq);
	if (expired(r, now)) {
		dropSeq(root, r.seq, now);
		advance(root);
		return { result: "expired", revocation: r };
	}
	root.entries.set(r.seq, { entry: entry.slice(), r });
	advance(root);
	return { result: "ok", revocation: r };
}

function save(s: RevocationStore, root: RevocationRoot): void {
	if (!s.dir || waitsForKey(root)) return; // without a key the file stays as it is (11.4)
	const entries = [...root.entries.keys()].sort((a, b) => a - b).map((k) => root.entries.get(k)!.entry);
	const file = join(s.dir, toHex(root.rootId));
	writeFileSync(`${file}.tmp`, encodeValue([root.maxSeq, entries, root.gapless, ...(root.dropped ? [root.dropped] : [])]));
	renameSync(`${file}.tmp`, file);
}

/** Verifies and stores an entry. On `ok` the revocation ID belongs in the authorizer. */
export function addRevocation(s: RevocationStore, entry: Uint8Array, now = new Date()): { result: RevocationResult; revocation?: Revocation } {
	const p = revocationEntryPayload(entry);
	if (!p) return { result: "invalid" };
	const root = s.roots.get(toHex(p.rootId));
	// unknown, or pq root without ML-DSA key: not verifiable (11.4)
	if (!root || waitsForKey(root)) return { result: "root" };
	const before = [root.maxSeq, root.gapless];
	const res = addToRoot(root, entry, now);
	if (res.result === "ok" || root.maxSeq !== before[0] || root.gapless !== before[1]) save(s, root);
	return res;
}

/** All stored revocations (for the authorizer at startup). */
export function storedRevocations(s: RevocationStore): Revocation[] {
	return [...s.roots.values()].flatMap((root) => [...root.entries.values()].map((e) => e.r));
}

/** The IDs of all stored revocations. */
export function revokedIds(s: RevocationStore): Uint8Array[] {
	return storedRevocations(s).map((r) => r.revocationId);
}

/**
 * Answer to `$revocations(root-id, since)`: entries with `seq > since`, ascending, and
 * `maxSeq`. Unknown root: no entries and `maxSeq` null, so the poller asks
 * another peer.
 */
export function revocationsSince(s: RevocationStore, rootId: Uint8Array, since: number): { entries: Uint8Array[]; maxSeq: number | null } {
	const root = s.roots.get(toHex(rootId));
	if (!root || !equalBytes(root.rootId, rootId)) return { entries: [], maxSeq: null };
	const seqs = [...root.entries.keys()].filter((q) => q > since).sort((a, b) => a - b);
	return { entries: seqs.map((q) => root.entries.get(q)!.entry), maxSeq: root.maxSeq };
}

/** Highest seq of a root known without gaps: `since` of the next poll (8.8); unknown: null. */
export function revocationsGapless(s: RevocationStore, rootId: Uint8Array): number | null {
	const root = s.roots.get(toHex(rootId));
	return root && equalBytes(root.rootId, rootId) ? root.gapless : null;
}

/** Deletes expired entries (`until` passed, not 0; SPEC 8.8, 13.3). Returns the count. */
export function pruneRevocations(s: RevocationStore, now = new Date()): number {
	let n = 0;
	for (const root of s.roots.values()) {
		const before = root.entries.size;
		for (const [q, e] of root.entries)
			if (expired(e.r, now)) {
				root.entries.delete(q);
				dropSeq(root, q, now);
			}
		if (root.entries.size !== before) {
			n += before - root.entries.size;
			save(s, root);
		}
	}
	return n;
}

// the call layer reaches the store only through here (WS21)
installRpcParts({ revocations: { addRevocation, learnRootPqKeys, pollDue, pruneRevocations, refetchAfterClock, revocationsSince, setPartnerRoots, storedRevocations } });
