/**
 * Renewing the network key (SPEC 2.6): signed renewals, the ring of keys a node knows and the
 * file `renewals.key`. Functions without network; same behaviour as go/renewals.go and
 * rust/src/renewals.rs (vectors/renewal.json, renewal-pq.json).
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { base32Encode, compareBytes, equalBytes, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, isUint, type Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { parsePeerId, peerIdEd25519, type Identity } from "./identity.ts";
import { parseRootId, rootIdProfile, signCose1, signRootCose, verifyCose1, verifyRootCose, type Root } from "./roots.ts";
import { bundleFromValue, bundleValue, type TokenBundle } from "./token.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Time between a renewal and the switch, in which the new key spreads (ms). */
export const RENEWAL_SPREAD_MS = 7 * DAY_MS;
/** The same after a theft (ms). */
export const RENEWAL_FAST_MS = HOUR_MS;
/** So long after the switch the old key still opens the handshake (ms). */
export const RENEWAL_GRACE_MS = 90 * DAY_MS;
/** Longest time between a renewal and its switch (ms). */
export const MAX_RENEWAL_WAIT_MS = 30 * DAY_MS;
/** How far the time of a renewal may lie in the future (ms), as for an address record. */
export const MAX_RENEWAL_FUTURE_MS = 5 * 60_000;
/** Keys in one renewal, the new one included. */
export const MAX_RENEWAL_KEYS = 16;
/** Excluded and readmitted peers in one renewal; beyond that the oldest are left out. */
export const MAX_RENEWAL_MARKS = 1000;
/** So long an excluded peer stays in new renewals (ms). */
export const RENEWAL_MARK_KEEP_MS = 365 * DAY_MS;
/** Renewals a node keeps; beyond that the oldest are left out. */
export const MAX_RENEWALS = 16;
/** Name of the file next to `node.json`. */
export const RENEWALS_FILE = "renewals.key";

const utf8 = new TextEncoder();
const RENEW_AAD = utf8.encode("alligator/2 renew");

/** A key in a renewal: its ID, when it was made (Unix time in ms) and from when on it applies. */
export type RenewalKey = { id: Uint8Array; seq: number; from: number };
/** An excluded (`out`) or readmitted peer or root, as a hash, and since when (Unix time in ms). */
export type RenewalMark = { who: Uint8Array; at: number; out: boolean };
/** Payload of a renewal: who signed it and when, the keys (newest first) and the marks. */
export type Renewal = { signer: Uint8Array; at: number; keys: RenewalKey[]; marks: RenewalMark[] };
/** A signed renewal with what others need to check it: the token of its signer, the ML-DSA key of a pq root. */
export type RenewalEntry = { note: Uint8Array; token?: TokenBundle; rootPqKey?: Uint8Array };
/** A renewal the node has taken over. */
export type KnownRenewal = { renewal: Renewal; entry: RenewalEntry };
/** What a node knows about the keys of its network: the `appKey` of its settings, the renewals and their keys (by ID in hex). */
export type KeyRing = { start: string; renewals: KnownRenewal[]; keys: Map<string, string> };
/** Who signs a renewal: a root, or a node with its own key and, if it needs one, its token for the right. */
export type RenewalSigner = { root: Root } | { identity: Identity; token?: TokenBundle };

const short = (label: string, data: Uint8Array) => blake2s(data, { key: utf8.encode(label) }).slice(0, 16);
/** ID of an `appKey` in a renewal: the first 16 bytes of `BLAKE2s-256(key = "alligator/2 key id", appKey)`. */
export const appKeyId = (appKey: string): Uint8Array => short("alligator/2 key id", utf8.encode(appKey));
/** What a renewal says about a peer or root: the first 16 bytes of `BLAKE2s-256(key = "alligator/2 out", id)`. */
export const renewalMark = (id: Uint8Array): Uint8Array => short("alligator/2 out", id);
/** A new random `appKey`: 16 bytes as base32, 26 characters. */
export const newAppKey = (): string => base32Encode(randomBytes(16));

// ---- Signed form ----

function payloadOf(r: Renewal): Uint8Array {
	return encodeValue([r.signer, r.at, r.keys.map((k) => [k.id, k.seq, k.from]), r.marks.map((m) => [m.who, m.at, m.out])]);
}

/** Newer first: by `seq`, then by ID. */
const newerFirst = (a: RenewalKey, b: RenewalKey) => b.seq - a.seq || compareBytes(b.id, a.id);

function isSigner(b: Uint8Array): boolean {
	try {
		if (rootIdProfile(b) === "pq") parseRootId(b);
		else parsePeerId(b);
		return true;
	} catch {
		return false;
	}
}

/** Reads the payload of a renewal strictly, without its signature; `undefined` if it does not match exactly. */
export function parseRenewalPayload(payload: Uint8Array): Renewal | undefined {
	let v: Value;
	try {
		v = decodeValue(payload);
	} catch {
		return undefined;
	}
	if (!Array.isArray(v) || v.length !== 4) return undefined;
	const [signer, at, ks, ms] = v;
	if (!(signer instanceof Uint8Array) || !isSigner(signer) || !isUint(at) || !Array.isArray(ks) || !Array.isArray(ms)) return undefined;
	if (ks.length < 1 || ks.length > MAX_RENEWAL_KEYS || ms.length > MAX_RENEWAL_MARKS) return undefined;
	const id16 = (x: Value | undefined): x is Uint8Array => x instanceof Uint8Array && x.length === 16;
	const keys: RenewalKey[] = [];
	for (const k of ks) {
		if (!Array.isArray(k) || k.length !== 3) return undefined;
		const [id, seq, from] = k;
		if (!id16(id) || !isUint(seq) || !isUint(from) || seq > at || from < seq || from - seq > MAX_RENEWAL_WAIT_MS) return undefined;
		const prev = keys.at(-1);
		const key = { id, seq, from };
		if ((prev && newerFirst(prev, key) >= 0) || keys.some((x) => equalBytes(x.id, id))) return undefined;
		keys.push(key);
	}
	const marks: RenewalMark[] = [];
	for (const m of ms) {
		if (!Array.isArray(m) || m.length !== 3) return undefined;
		const [who, t, out] = m;
		if (!id16(who) || !isUint(t) || t > at || typeof out !== "boolean") return undefined;
		const prev = marks.at(-1);
		if (prev && compareBytes(prev.who, who) >= 0) return undefined;
		marks.push({ who, at: t, out });
	}
	const r = { signer, at, keys, marks };
	return equalBytes(payloadOf(r), payload) ? r : undefined;
}

/**
 * Checks a renewal strictly (SPEC 2.6): deterministic encoding and the signature of its signer, a pq
 * root with both signatures and its ML-DSA key. What the signer does not need must not be there:
 * nobody would check it, and the node would keep it and pass it on. Says nothing about whether the
 * signer may renew.
 */
export function verifyRenewal(e: RenewalEntry): Renewal | undefined {
	let payload: Value | undefined;
	try {
		const v = decodeValue(e.note);
		if (!equalBytes(encodeValue(v), e.note)) return undefined;
		payload = Array.isArray(v) ? v[2] : undefined;
	} catch {
		return undefined;
	}
	const r = payload instanceof Uint8Array ? parseRenewalPayload(payload) : undefined;
	if (!r) return undefined;
	const pq = rootIdProfile(r.signer) === "pq";
	if (pq ? e.token : e.rootPqKey) return undefined;
	const ok = pq ? verifyRootCose(e.note, r.signer, RENEW_AAD, e.rootPqKey) : verifyCose1(e.note, peerIdEd25519(r.signer), RENEW_AAD);
	return ok ? r : undefined;
}

/** Signs a renewal; `deterministic` only for test vectors. */
export function signRenewal(s: RenewalSigner, r: Omit<Renewal, "signer">, opts: { deterministic?: boolean } = {}): RenewalEntry {
	const signer = "root" in s ? s.root.rootId : s.identity.peerId;
	const payload = payloadOf({ signer, ...r });
	if (!parseRenewalPayload(payload)) throw alligatorError("renewal", "invalid renewal");
	if (!("root" in s)) return { note: signCose1(s.identity.seed, RENEW_AAD, payload), ...(s.token ? { token: s.token } : {}) };
	return { note: signRootCose(s.root, RENEW_AAD, payload, opts), ...(s.root.mldsa ? { rootPqKey: s.root.mldsa.publicKey } : {}) };
}

/** `[note, token-result / null, root-pq-key / null]` (appendix C). */
export function renewalEntryValue(e: RenewalEntry): Value {
	return [e.note, e.token ? bundleValue(e.token) : null, e.rootPqKey ?? null];
}

/** Reads `[note, token-result / null, root-pq-key / null]`; `undefined` if it does not fit. */
export function renewalEntryFromValue(v: Value): RenewalEntry | undefined {
	if (!Array.isArray(v) || v.length !== 3) return undefined;
	const [note, tok, key] = v;
	if (!(note instanceof Uint8Array) || !(key === null || key instanceof Uint8Array)) return undefined;
	const token = tok === null ? undefined : bundleFromValue(tok!);
	if (tok !== null && !token) return undefined;
	return { note, ...(token ? { token } : {}), ...(key ? { rootPqKey: key } : {}) };
}

// ---- Ring ----

/** The ring of a node without renewals: only the `appKey` of its settings. */
export const createKeyRing = (start: string): KeyRing => ({ start, renewals: [], keys: new Map() });

/** The key with this ID, if the node has it. */
export function ringKey(r: KeyRing, id: Uint8Array): string | undefined {
	return r.keys.get(toHex(id)) ?? (equalBytes(appKeyId(r.start), id) ? r.start : undefined);
}

/** All keys named in the renewals, newest first; for one ID the highest `(seq, from)` counts. Without renewals the start key. */
export function ringKeys(r: KeyRing): RenewalKey[] {
	if (r.renewals.length === 0) return [{ id: appKeyId(r.start), seq: 0, from: 0 }];
	return mergedKeys(r.renewals.map((x) => x.renewal));
}

const higherKey = (a: RenewalKey, b: RenewalKey) => a.seq - b.seq || a.from - b.from;
const higherMark = (a: RenewalMark, b: RenewalMark) => a.at - b.at || Number(a.out) - Number(b.out);

function mergedKeys(rs: Renewal[]): RenewalKey[] {
	const all = new Map<string, RenewalKey>();
	for (const k of rs.flatMap((r) => r.keys)) {
		const h = toHex(k.id);
		const old = all.get(h);
		if (!old || higherKey(k, old) > 0) all.set(h, k);
	}
	return [...all.values()].sort(newerFirst);
}

/** The marks of all renewals: for one peer the latest counts, at the same time the exclusion. */
export function ringMarks(r: KeyRing): RenewalMark[] {
	return mergedMarks(r.renewals.map((x) => x.renewal));
}

function mergedMarks(rs: Renewal[]): RenewalMark[] {
	const all = new Map<string, RenewalMark>();
	for (const m of rs.flatMap((r) => r.marks)) {
		const h = toHex(m.who);
		const old = all.get(h);
		if (!old || higherMark(m, old) > 0) all.set(h, m);
	}
	return [...all.values()].sort((a, b) => compareBytes(a.who, b.who));
}

/** Is this peer or root excluded? */
export function isExcluded(r: KeyRing, id: Uint8Array): boolean {
	if (r.renewals.length === 0) return false;
	// as ringMarks, but only for this one: it runs with every new connection
	const who = renewalMark(id);
	let last: RenewalMark | undefined;
	for (const x of r.renewals) for (const m of x.renewal.marks) if (equalBytes(m.who, who) && (!last || higherMark(m, last) > 0)) last = m;
	return last?.out ?? false;
}

/** The keys that still open the handshake: until 90 days after a newer one has taken over. */
function liveKeys(keys: RenewalKey[], now: number): RenewalKey[] {
	let taken = Number.POSITIVE_INFINITY;
	return keys.filter((k) => {
		const live = now < taken + RENEWAL_GRACE_MS;
		taken = Math.min(taken, k.from);
		return live;
	});
}

/**
 * The keys of a node at a moment: `active` is used to dial, to announce and to search, `accept`
 * open the handshake (newest first, `active` and `next` included), `next` takes over at `from`.
 */
export type KeysNow = { active: string; accept: string[]; next?: { key: string; from: number } };

/** Which keys apply at `now` (Unix time in ms)? */
export function ringAt(r: KeyRing, now: number): KeysNow {
	const live = liveKeys(ringKeys(r), now)
		.map((k) => ({ ...k, key: ringKey(r, k.id) }))
		.filter((k): k is RenewalKey & { key: string } => k.key !== undefined);
	if (live.length === 0) return { active: r.start, accept: [r.start] };
	const i = live.findIndex((k) => k.from <= now);
	const active = live[i < 0 ? 0 : i]!;
	let next: (typeof live)[number] | undefined;
	// of several to come the earliest is next, at the same time the newest
	for (const k of live.slice(0, Math.max(i, 0))) if (!next || k.from < next.from) next = k;
	return { active: active.key, accept: live.map((k) => k.key), ...(next ? { next: { key: next.key, from: next.from } } : {}) };
}

/** Leaves out renewals that say nothing the newer ones do not say as well, and keys that no longer open anything. */
function settle(r: KeyRing, now: number): void {
	const sorted = [...r.renewals].sort((a, b) => b.renewal.at - a.renewal.at || compareBytes(b.entry.note, a.entry.note));
	const live = new Set(liveKeys(mergedKeys(sorted.map((x) => x.renewal)), now).map((k) => toHex(k.id)));
	const keys = new Map<string, RenewalKey>();
	const marks = new Map<string, RenewalMark>();
	const kept: KnownRenewal[] = [];
	for (const x of sorted) {
		let adds = false;
		for (const k of x.renewal.keys) {
			const h = toHex(k.id);
			const old = keys.get(h);
			if (!live.has(h) || (old && higherKey(k, old) <= 0)) continue;
			keys.set(h, k);
			adds = true;
		}
		for (const m of x.renewal.marks) {
			const h = toHex(m.who);
			const old = marks.get(h);
			if (old && higherMark(m, old) <= 0) continue;
			marks.set(h, m);
			adds = true;
		}
		if (adds && kept.length < MAX_RENEWALS) kept.push(x);
	}
	r.renewals = kept;
	for (const h of [...r.keys.keys()]) if (!live.has(h)) r.keys.delete(h);
}

/**
 * Result of {@link takeRenewal}: `ok` (something new), `known`, or why not: `invalid` (form or
 * signature), `time` (from the future), `signer` (may not renew here), `network` (names no key this
 * node has), `key` (the new key itself is missing).
 */
export type TakeResult = "ok" | "known" | "invalid" | "time" | "signer" | "network" | "key";

/**
 * Takes over a renewal with the keys that came with it. `trusted` decides whether its signer may
 * renew. The result does not depend on the order in which renewals arrive.
 */
export function takeRenewal(r: KeyRing, e: RenewalEntry, keys: string[], now: number, trusted: (x: Renewal, e: RenewalEntry) => boolean): TakeResult {
	const x = verifyRenewal(e);
	if (!x) return "invalid";
	if (x.at > now + MAX_RENEWAL_FUTURE_MS) return "time";
	if (!trusted(x, e)) return "signer";
	if (!x.keys.some((k) => ringKey(r, k.id) !== undefined)) return "network";
	const fresh = new Map<string, string>();
	for (const key of keys) {
		const id = appKeyId(key);
		if (ringKey(r, id) === undefined && x.keys.some((k) => equalBytes(k.id, id))) fresh.set(toHex(id), key);
	}
	const newest = x.keys[0]!.id;
	if (ringKey(r, newest) === undefined && !fresh.has(toHex(newest))) return "key";
	const had = new Set(r.renewals.map((k) => toHex(k.entry.note)));
	if (!had.has(toHex(e.note))) r.renewals.push({ renewal: x, entry: e });
	for (const [id, key] of fresh) r.keys.set(id, key);
	settle(r, now);
	const learned = [...fresh.keys()].some((id) => r.keys.has(id));
	return learned || r.renewals.some((k) => !had.has(toHex(k.entry.note))) ? "ok" : "known";
}

/** What a new renewal changes: `fast` after a theft, peer IDs or root IDs to exclude and to readmit. */
export type RenewalChange = { fast?: boolean; out?: Uint8Array[]; back?: Uint8Array[] };

/** Time of the next renewal: now, but later than everything the ring already names. */
function nextAt(r: KeyRing, now: number): number {
	return Math.max(now, ...r.renewals.map((x) => x.renewal.at + 1));
}

function keptMarks(r: KeyRing, now: number, more: RenewalMark[]): RenewalMark[] {
	const named = new Set(more.map((m) => toHex(m.who)));
	const old = ringMarks(r).filter((m) => m.at > now - RENEWAL_MARK_KEEP_MS && !named.has(toHex(m.who)));
	const all = [...more, ...old].sort((a, b) => b.at - a.at || compareBytes(a.who, b.who)).slice(0, MAX_RENEWAL_MARKS);
	return all.sort((a, b) => compareBytes(a.who, b.who));
}

/**
 * Makes a renewal with a new key, which takes over after 7 days, `fast` after 1 hour, and names all
 * keys and exclusions the ring still knows. Changes nothing itself: the caller takes it over with
 * {@link takeRenewal}. `key` only for test vectors.
 */
export function makeRenewal(r: KeyRing, signer: RenewalSigner, now: number, c: RenewalChange = {}, key = newAppKey()): { entry: RenewalEntry; key: string } {
	const at = nextAt(r, now);
	const marks = new Map<string, RenewalMark>();
	for (const id of c.back ?? []) marks.set(toHex(id), { who: renewalMark(id), at, out: false });
	for (const id of c.out ?? []) marks.set(toHex(id), { who: renewalMark(id), at, out: true });
	const keys = [{ id: appKeyId(key), seq: at, from: at + (c.fast ? RENEWAL_FAST_MS : RENEWAL_SPREAD_MS) }, ...liveKeys(ringKeys(r), now)].slice(0, MAX_RENEWAL_KEYS);
	return { entry: signRenewal(signer, { at, keys, marks: keptMarks(r, now, [...marks.values()]) }), key };
}

/** Signs what the ring already says once more, without a new key: when the token of the last signer runs out. */
export function resignRenewal(r: KeyRing, signer: RenewalSigner, now: number): RenewalEntry {
	return signRenewal(signer, { at: nextAt(r, now), keys: liveKeys(ringKeys(r), now).slice(0, MAX_RENEWAL_KEYS), marks: keptMarks(r, now, []) });
}

// ---- File ----

/** `[1, start: key-id, [* renewal-entry], [* appKey]]` (appendix C). */
export function encodeKeyRing(r: KeyRing): Uint8Array {
	const keys = ringKeys(r).flatMap((k) => ringKey(r, k.id) ?? []);
	return encodeValue([1, appKeyId(r.start), r.renewals.map((x) => renewalEntryValue(x.entry)), keys]);
}

/**
 * Reads the content of `renewals.key` for the `appKey` of the settings; throws on a broken file.
 * If that `appKey` was replaced by hand by one that no renewal names, it belongs to another
 * network: then nothing in the file counts.
 */
export function decodeKeyRing(b: Uint8Array, start: string): KeyRing {
	const bad = () => alligatorError("renewals", "invalid renewals.key");
	let v: Value;
	try {
		v = decodeValue(b);
	} catch {
		throw bad();
	}
	if (!Array.isArray(v) || v.length !== 4 || v[0] !== 1 || !(v[1] instanceof Uint8Array) || !Array.isArray(v[2]) || !Array.isArray(v[3])) throw bad();
	const r = createKeyRing(start);
	for (const x of v[2]) {
		const entry = renewalEntryFromValue(x);
		const renewal = entry && verifyRenewal(entry);
		if (!renewal || r.renewals.length >= MAX_RENEWALS) throw bad();
		r.renewals.push({ renewal, entry });
	}
	for (const k of v[3]) {
		if (typeof k !== "string") throw bad();
		r.keys.set(toHex(appKeyId(k)), k);
	}
	const id = appKeyId(start);
	if (r.renewals.length === 0) return createKeyRing(start);
	const names = ringKeys(r);
	if (!equalBytes(v[1], id) && !names.some((k) => equalBytes(k.id, id))) return createKeyRing(start);
	if (ringKey(r, names[0]!.id) === undefined) throw bad();
	return r;
}

/** Reads `renewals.key`; a missing file is a ring without renewals, a broken one throws. */
export function loadKeyRing(file: string, start: string): KeyRing {
	let b: Uint8Array;
	try {
		b = new Uint8Array(readFileSync(file));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return createKeyRing(start);
		throw e;
	}
	return decodeKeyRing(b, start);
}

/**
 * Writes `renewals.key` via a temporary file and renaming, readable only for the user. It is on the
 * disk before it takes the place of the old one: with a broken file the node would not start.
 */
export function saveKeyRing(file: string, r: KeyRing): void {
	// one left over from before could be readable for others, also while it is written again
	rmSync(`${file}.tmp`, { force: true });
	writeFileSync(`${file}.tmp`, encodeKeyRing(r), { mode: 0o600, flush: true });
	renameSync(`${file}.tmp`, file);
}
