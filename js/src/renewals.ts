/**
 * Renewing the network key (SPEC 2.6): signed renewals, the ring of keys a node knows and the
 * file `renewals.key`. Functions without network; same behaviour as go/renewals.go and
 * rust/src/renewals.rs (vectors/renewal.json, renewal-pq.json).
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { base32Encode, compareBytes, concatBytes, equalBytes, fromHex, toHex } from "./bytes.ts";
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
/** Renewals a node keeps; beyond that the one on whose word most of them are here gives up one. */
export const MAX_RENEWALS = 16;
/** Exclusions a node keeps from renewals that are gone, all together; beyond that everybody may keep equally many. */
export const MAX_LEFT_MARKS = 16_000;
/** Through so many peers one after the other a renewal is taken on their word. */
export const MAX_RENEWAL_PATH = 16;
/** Name of the file next to `node.json`. */
export const RENEWALS_FILE = "renewals.key";

const utf8 = new TextEncoder();
const RENEW_AAD = utf8.encode("alligator/2 renew");
/** What the signature covers besides the note: the token next to it as well, otherwise somebody could pass the note on with a limited one. */
const renewAad = (token: TokenBundle | undefined): Uint8Array => (token ? concatBytes(RENEW_AAD, encodeValue(bundleValue(token))) : RENEW_AAD);

/** A key in a renewal: its ID, when it was made (Unix time in ms) and from when on it applies. */
export type RenewalKey = { id: Uint8Array; seq: number; from: number };
/**
 * An excluded (`out`) or readmitted peer or root, as a hash, and since when (Unix time in ms). `own`: the
 * signer has said so itself, perhaps before somebody else did; otherwise it has copied it. Readmissions are always its own.
 */
export type RenewalMark = { who: Uint8Array; at: number; out: boolean; own: boolean };
/** Payload of a renewal: who signed it and when, the keys (newest first) and the marks. */
export type Renewal = { signer: Uint8Array; at: number; keys: RenewalKey[]; marks: RenewalMark[] };
/** A signed renewal with what others need to check it: the token of its signer, the ML-DSA key of a pq root. */
export type RenewalEntry = { note: Uint8Array; token?: TokenBundle; rootPqKey?: Uint8Array };
/**
 * A renewal the node has taken over. `by`: the node does not know its signer itself, it relies on
 * these peers that handed it over one after the other (as in {@link renewalMark}, the last one first).
 */
export type KnownRenewal = { renewal: Renewal; entry: RenewalEntry; by: Uint8Array[] };
/**
 * Why a renewal counts: because of its signer, or on the word of the peers `by`. What the peers or
 * roots `firm` have signed stays, whoever excludes them: the node itself, or the roots its settings name.
 */
export type RenewalTrust = { by?: Uint8Array[]; firm?: Uint8Array[] };
/**
 * Exclusions from renewals the ring no longer has: they stay, whatever becomes of the one who said
 * them. `by`: on whose word they were here, the last peer that handed the renewal over or else its
 * signer, as in {@link renewalMark}. Not always the signer: a thief can invent as many as it wants.
 */
export type LeftMarks = { by: Uint8Array; marks: Array<{ who: Uint8Array; at: number; own: boolean }> };
/** A key the node has got from others, and since when by its own clock (Unix time in ms). */
export type HeldKey = { key: string; since: number };
/**
 * What a node knows about the keys of its network: the `appKey` of its settings, the renewals, their keys
 * (by ID in hex) and what is left of others. `last`: the key in use, if no renewal names it any more and
 * none of the named ones applies yet or still.
 */
export type KeyRing = { start: string; renewals: KnownRenewal[]; keys: Map<string, HeldKey>; left: LeftMarks[]; last?: RenewalKey };
/** Who signs a renewal: a root, or a node with its own key and, if it needs one, its token for the right. */
export type RenewalSigner = { root: Root } | { identity: Identity; token?: TokenBundle };

const short = (label: string, data: Uint8Array) => blake2s(data, { key: utf8.encode(label) }).slice(0, 16);
/** ID of an `appKey` in a renewal: the first 16 bytes of `BLAKE2s-256(key = "alligator/2 key id", appKey)`. */
export const appKeyId = (appKey: string): Uint8Array => short("alligator/2 key id", utf8.encode(appKey));
/** What a renewal says about a peer or root: the first 16 bytes of `BLAKE2s-256(key = "alligator/2 out", id)`. */
export const renewalMark = (id: Uint8Array): Uint8Array => short("alligator/2 out", id);
/** ID of a renewal in `node.key.sync`: the first 16 bytes of `BLAKE2s-256(key = "alligator/2 renewal id", note)`. */
export const renewalId = (note: Uint8Array): Uint8Array => short("alligator/2 renewal id", note);
/** A new random `appKey`: 16 bytes as base32, 26 characters. */
export const newAppKey = (): string => base32Encode(randomBytes(16));

// ---- Signed form ----

function payloadOf(r: Renewal): Uint8Array {
	return encodeValue([r.signer, r.at, r.keys.map((k) => [k.id, k.seq, k.from]), r.marks.map((m) => [m.who, m.at, m.out ? (m.own ? 2 : 1) : 0])]);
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
		const [who, t, how] = m;
		if (!id16(who) || !isUint(t) || t > at || !isUint(how) || how > 2) return undefined;
		const [out, own] = [how > 0, how !== 1];
		const prev = marks.at(-1);
		if (prev && compareBytes(prev.who, who) >= 0) return undefined;
		marks.push({ who, at: t, out, own });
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
	const ok = pq ? verifyRootCose(e.note, r.signer, RENEW_AAD, e.rootPqKey) : verifyCose1(e.note, peerIdEd25519(r.signer), renewAad(e.token));
	return ok ? r : undefined;
}

/** The root ID or peer ID that a renewal of this signer names. */
export const signerId = (s: RenewalSigner): Uint8Array => ("root" in s ? s.root.rootId : s.identity.peerId);

/** Signs a renewal; `deterministic` only for test vectors. */
export function signRenewal(s: RenewalSigner, r: Omit<Renewal, "signer">, opts: { deterministic?: boolean } = {}): RenewalEntry {
	const signer = signerId(s);
	const payload = payloadOf({ signer, ...r });
	if (!parseRenewalPayload(payload)) throw alligatorError("renewal", "invalid renewal");
	if (!("root" in s)) return { note: signCose1(s.identity.seed, renewAad(s.token), payload), ...(s.token ? { token: s.token } : {}) };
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

/** Reads a `renewal-path`: at most 16 marks; `undefined` if it is none. */
export function renewalPathFromValue(v: Value | undefined): Uint8Array[] | undefined {
	if (!Array.isArray(v) || v.length > MAX_RENEWAL_PATH || !v.every((p) => p instanceof Uint8Array && p.length === 16)) return undefined;
	return v as Uint8Array[];
}

// ---- Ring ----

/** The ring of a node without renewals: only the `appKey` of its settings. */
export const createKeyRing = (start: string): KeyRing => ({ start, renewals: [], keys: new Map(), left: [] });

/** The key with this ID, if the node has it. */
export function ringKey(r: KeyRing, id: Uint8Array): string | undefined {
	return r.keys.get(toHex(id))?.key ?? (equalBytes(appKeyId(r.start), id) ? r.start : undefined);
}

/** All keys named in the renewals, newest first; for one ID the highest `(seq, from)` counts. Without renewals the start key. */
export function ringKeys(r: KeyRing): RenewalKey[] {
	if (r.renewals.length === 0) return [{ id: appKeyId(r.start), seq: 0, from: 0 }];
	return mergedKeys(r.renewals.map((x) => x.renewal));
}

const higherKey = (a: RenewalKey, b: RenewalKey) => a.seq - b.seq || a.from - b.from;

function mergedKeys(rs: Renewal[]): RenewalKey[] {
	const all = new Map<string, RenewalKey>();
	for (const k of rs.flatMap((r) => r.keys)) {
		const h = toHex(k.id);
		const old = all.get(h);
		if (!old || higherKey(k, old) > 0) all.set(h, k);
	}
	return [...all.values()].sort(newerFirst);
}

/** Marks from before this time (ms) no longer count: the newest renewal would have left them out. */
const marksSince = (rs: Renewal[]): number => Math.max(0, ...rs.map((x) => x.at)) - RENEWAL_MARK_KEEP_MS;

/** Peers or roots as hex of their mark, and since when. */
type Since = Map<string, number>;

const raise = (all: Since, who: string, at: number) => all.set(who, Math.max(all.get(who) ?? 0, at));

/** Everybody whom one of these renewals excludes, or readmits, and since when at the latest. */
function saidBy(rs: Renewal[], out: boolean, all: Since = new Map()): Since {
	for (const m of rs.flatMap((x) => x.marks)) if (m.out === out) raise(all, toHex(m.who), m.at);
	return all;
}

/** Every exclusion the ring has heard of, whoever has said it and whether that one still counts. */
function exclusions(r: KeyRing): Since {
	const all = saidBy(r.renewals.map((x) => x.renewal), true);
	for (const m of r.left.flatMap((l) => l.marks)) raise(all, toHex(m.who), m.at);
	const since = marksSince(r.renewals.map((x) => x.renewal));
	return new Map([...all].filter(([, at]) => at > since));
}

/** Who is excluded now: no later readmission, and at the same time the exclusion counts. */
const stillOut = (out: Since, back: Since): Since => new Map([...out].filter(([who, at]) => at >= (back.get(who) ?? 0)));

/** Who is excluded and who readmitted: for one peer the latest counts, at the same time the exclusion. */
export function ringMarks(r: KeyRing): Array<Omit<RenewalMark, "own">> {
	const since = marksSince(r.renewals.map((x) => x.renewal));
	const back = saidBy(r.renewals.map((x) => x.renewal), false);
	const out = stillOut(exclusions(r), back);
	const all = [...[...back].filter(([who, at]) => at > since && !out.has(who)).map(([who, at]) => ({ who, at, out: false })), ...[...out].map(([who, at]) => ({ who, at, out: true }))];
	return all.map((m) => ({ ...m, who: fromHex(m.who) })).sort((a, b) => compareBytes(a.who, b.who));
}

/** Is this peer or root excluded? */
export const isExcluded = (r: KeyRing, id: Uint8Array): boolean => r.renewals.length > 0 && isMarkedOut(r, renewalMark(id));

/** The same for a peer or root of which only the {@link renewalMark} is known. */
export function isMarkedOut(r: KeyRing, who: Uint8Array): boolean {
	// as ringMarks, but only for this one: it runs with every new connection
	const last = { out: -1, back: -1 };
	const look = (m: { who: Uint8Array; at: number }, side: "out" | "back") => {
		if (m.at >= last[side] && equalBytes(m.who, who)) last[side] = m.at;
	};
	for (const x of r.renewals) for (const m of x.renewal.marks) look(m, m.out ? "out" : "back");
	for (const l of r.left) for (const m of l.marks) look(m, "out");
	return last.out >= 0 && last.out >= last.back && last.out > marksSince(r.renewals.map((x) => x.renewal));
}

/**
 * On whose word is this peer or root excluded? The marks (hex) of everybody on whom a renewal rests that
 * says so; empty if it is not excluded.
 */
export function excludedBy(r: KeyRing, id: Uint8Array): string[] {
	if (!isExcluded(r, id)) return [];
	const who = renewalMark(id);
	return [
		...r.renewals.filter((x) => x.renewal.marks.some((m) => m.out && equalBytes(m.who, who))).flatMap(restsOn),
		...r.left.filter((l) => l.marks.some((m) => equalBytes(m.who, who))).map((l) => toHex(l.by)),
	];
}

/**
 * Did somebody make the newest key that still applies without knowing an exclusion the ring has? Then the excluded peer
 * may have got it, and only one more renewal helps (PLANUNG GS5): two have renewed at the same time.
 * A full renewal cannot name everybody: there it is only a reason if a new one would name the peer, and
 * if its signer did not know of it: no renewal of the ring says so, or only one whose own key it does
 * not name either.
 */
export function missesExclusion(r: KeyRing, now: number): boolean {
	const newest = liveKeys(r, now)[0]?.id;
	if (!newest) return false;
	const marks = ringMarks(r).filter((m) => m.out && m.at > now - RENEWAL_MARK_KEEP_MS);
	const out = marks.map((m) => toHex(m.who));
	const all = r.renewals.map(({ renewal: x }) => ({ x, key: toHex(x.keys[0]!.id), out: saidBy([x], true) }));
	const named = new Set(fitting(r, now, MAX_RENEWAL_KEYS).map((k) => toHex(k.id)));
	return all.some(({ x, out: said }) => {
		if (!x.keys.some((k) => equalBytes(k.id, newest))) return false;
		const lacks = out.filter((who) => !said.has(who));
		if (x.marks.length < MAX_RENEWAL_MARKS) return lacks.length > 0;
		const would = new Set(inTurn(r, marks).slice(0, MAX_RENEWAL_MARKS).map((m) => toHex(m.who)));
		const unknown = all.filter((y) => named.has(y.key) && !x.keys.some((k) => toHex(k.id) === y.key));
		return lacks.some((who) => would.has(who) && (unknown.some((y) => y.out.has(who)) || !all.some((y) => y.out.has(who))));
	});
}

/** The keys this node has out of these and `last`, newest first. A key that it lacks replaces no other one here. */
function heldKeys(r: KeyRing, named: RenewalKey[], last = r.last): RenewalKey[] {
	const all = last && !named.some((k) => equalBytes(k.id, last.id)) ? [...named, last].sort(newerFirst) : named;
	return all.filter((k) => ringKey(r, k.id) !== undefined);
}

/**
 * Those of {@link heldKeys} that still open the handshake: until 90 days after a newer one has taken over.
 * That one does so at `from`, but here not before this node has it: whoever renews with a clock that is
 * slow, or names a key as if it were old, does not end the keys before it at once.
 */
function liveKeys(r: KeyRing, now: number, named = ringKeys(r), last = r.last): RenewalKey[] {
	let taken = Number.POSITIVE_INFINITY;
	return heldKeys(r, named, last).filter((k) => {
		const live = now < taken + RENEWAL_GRACE_MS;
		taken = Math.min(taken, Math.max(k.from, r.keys.get(toHex(k.id))?.since ?? 0));
		return live;
	});
}

/**
 * The key in use: the newest one that a renewal names and that applies. If there is none, `last`; only
 * without that one a key that is still to come.
 */
function keyInUse(live: RenewalKey[], now: number, last: RenewalKey | undefined): RenewalKey | undefined {
	return live.find((k) => k.from <= now && k !== last) ?? last ?? live[0];
}

/**
 * The keys of a node at a moment: `active` is used to dial, to announce and to search, `accept`
 * open the handshake (newest first, `active` and `next` included), `next` takes over at `from`.
 */
export type KeysNow = { active: string; accept: string[]; next?: { key: string; from: number } };

/** Which keys apply at `now` (Unix time in ms)? */
export function ringAt(r: KeyRing, now: number): KeysNow {
	const live = liveKeys(r, now);
	const active = keyInUse(live, now, r.last);
	if (!active) return { active: r.start, accept: [r.start] };
	let next: RenewalKey | undefined;
	// of several to come the earliest is next, at the same time the newest
	for (const k of live) if (k.from > now && !equalBytes(k.id, active.id) && (active === r.last || newerFirst(k, active) < 0) && (!next || k.from < next.from)) next = k;
	const key = (k: RenewalKey) => ringKey(r, k.id)!;
	return { active: key(active), accept: live.map(key), ...(next ? { next: { key: key(next), from: next.from } } : {}) };
}

/** Since when the key in use applies here, when the next one takes over, and how long an older one still opens the handshake (ms). */
export function keyTimes(r: KeyRing, now: number): { since: number; next: number | null; old: number | null } {
	const live = liveKeys(r, now);
	const used = keyInUse(live, now, r.last);
	if (!used) return { since: 0, next: null, old: null };
	const since = Math.max(used.from, r.keys.get(toHex(used.id))?.since ?? 0);
	return { since, next: ringAt(r, now).next?.from ?? null, old: live.some((k) => newerFirst(used, k) < 0) ? since + RENEWAL_GRACE_MS : null };
}

const usedKey = (r: KeyRing, now: number): RenewalKey | undefined => keyInUse(liveKeys(r, now), now, r.last);

const marksOf = (ids: Uint8Array[]): string[] => ids.map((id) => toHex(renewalMark(id)));

/** On whose word a renewal counts, as marks in hex: those who handed it over, the last one first, and then its signer. */
const restsOn = (x: KnownRenewal): string[] => [...x.by, renewalMark(x.renewal.signer)].map(toHex);

/** What a renewal excludes, by the one on whose word it is here. */
const outOf = (x: KnownRenewal): LeftMarks => ({ by: x.by[0] ?? renewalMark(x.renewal.signer), marks: x.renewal.marks.filter((m) => m.out) });

/**
 * Whose word counts: whoever is excluded has no say any more, also not for what came before, whatever
 * time it names. Otherwise a thief could readmit itself in advance, or keep a key that only it knows
 * in use. Somebody excluded counts again if one who counts has readmitted them later. It begins with
 * those who were never excluded: two thieves who readmit each other do not count.
 */
function counting(rs: KnownRenewal[], out: Since, firm: Uint8Array[]): Set<KnownRenewal> {
	const stay = new Set(marksOf(firm));
	const need = new Map(rs.map((x) => [x, restsOn(x).filter((who) => out.has(who) && !stay.has(who))]));
	const good = new Set<KnownRenewal>();
	const back: Since = new Map();
	for (let n = -1; n !== good.size; ) {
		n = good.size;
		for (const x of rs) {
			if (good.has(x) || !need.get(x)!.every((who) => (back.get(who) ?? 0) > out.get(who)!)) continue;
			good.add(x);
			saidBy([x.renewal], false, back);
		}
	}
	return good;
}

/** What a row of renewals has said so far, newest first. */
type Said = { keys: Map<string, RenewalKey>; out: Since; back: Since };

/** Adds `x` to what was said; true if that was something new. Keys that no longer open anything and marks from before `since` do not count. */
function saysMore(said: Said, x: Renewal, live: Set<string>, since: number): boolean {
	let more = false;
	for (const k of x.keys) {
		const h = toHex(k.id);
		const old = said.keys.get(h);
		if (!live.has(h) || (old && higherKey(k, old) <= 0)) continue;
		said.keys.set(h, k);
		more = true;
	}
	for (const m of x.marks) {
		const h = toHex(m.who);
		const [out, back] = [said.out.get(h) ?? 0, said.back.get(h) ?? 0];
		if (m.at <= since || (m.out ? m.at <= out || m.at < back : m.at <= Math.max(out, back))) continue;
		(m.out ? said.out : said.back).set(h, m.at);
		more = true;
	}
	return more;
}

/**
 * Puts the ring in order: it leaves out renewals that say nothing the newer ones of the same signer do
 * not say as well, and keys that no longer open anything. What only another one repeats stays: that
 * one may be excluded later. Of more than 16 the peer on whose word the most are here gives one up, of
 * these again the next one on the path, down to the signer; first those that only repeat others, then
 * the oldest. Otherwise a thief could push out what others have said, also with invented signers. The
 * exclusions of all that go, also of those in `gone`, stay in `left`, except those of `firm`. `used` is
 * the key that was in use before: it stays as `last` if no renewal gives the node another one, so it
 * never goes back to a key that was replaced long ago and that nobody else accepts any more.
 */
function settle(r: KeyRing, now: number, firm: Uint8Array[], gone: KnownRenewal[] = [], used = usedKey(r, now)): void {
	const sorted = [...r.renewals].sort((a, b) => b.renewal.at - a.renewal.at || compareBytes(b.entry.note, a.entry.note));
	const live = new Set(liveKeys(r, now, r.renewals.length > 0 ? mergedKeys(sorted.map((x) => x.renewal)) : undefined, used).map((k) => toHex(k.id)));
	const since = marksSince(sorted.map((x) => x.renewal));
	const nothing = (): Said => ({ keys: new Map(), out: new Map(), back: new Map() });
	const all = nothing();
	const each = new Map<string, Said>();
	let kept: Array<{ x: KnownRenewal; path: string[]; repeats: boolean }> = [];
	for (const x of sorted) {
		const signer = toHex(x.renewal.signer);
		const own = each.get(signer) ?? nothing();
		each.set(signer, own);
		const more = saysMore(own, x.renewal, live, since);
		const repeats = !saysMore(all, x.renewal, live, since);
		if (more) kept.push({ x, path: restsOn(x), repeats });
	}
	while (kept.length > MAX_RENEWALS) {
		let from = kept;
		for (let i = 1; from.some((k) => k.path.length >= i); i++) {
			const group = from.map((k) => k.path.slice(0, i).join());
			const size = group.map((g) => group.filter((x) => x === g).length);
			from = from.filter((_, n) => size[n] === Math.max(...size));
		}
		const last = from.filter((k) => k.repeats).at(-1) ?? from.at(-1);
		kept = kept.filter((k) => k !== last);
	}
	r.renewals = kept.map((k) => k.x);
	const names = new Set(ringKeys(r).map((k) => toHex(k.id)));
	const applies = liveKeys(r, now, undefined, used).some((k) => k.from <= now && names.has(toHex(k.id)));
	if (applies || !used) delete r.last;
	else r.last = used;
	const last = r.last && toHex(r.last.id);
	for (const h of [...r.keys.keys()]) if (h !== last && !(live.has(h) && names.has(h))) r.keys.delete(h);
	const goes = [...gone, ...sorted.filter((x) => !r.renewals.includes(x))].sort((a, b) => a.renewal.at - b.renewal.at || compareBytes(a.entry.note, b.entry.note));
	leave(r, goes.map(outOf), new Set(marksOf(firm)));
}

/** Whom somebody excludes, or others on whose word it is here: since when, and whether its signer has said so itself. */
type Words = Map<string, { at: number; own: boolean }>;

function word(all: Words, who: string, m: { at: number; own: boolean }): void {
	const old = all.get(who);
	if (!old || m.at > old.at || (m.at === old.at && m.own)) all.set(who, { at: m.at, own: m.own });
}

/** Exclusions by the one on whose word they are here (hex of the mark). */
function wordsIn(ls: LeftMarks[]): Map<string, Words> {
	const all = new Map<string, Words>();
	for (const { by, marks } of ls) {
		const said: Words = all.get(toHex(by)) ?? new Map();
		for (const m of marks) word(said, toHex(m.who), m);
		all.set(toHex(by), said);
	}
	return all;
}

/** Newest first. */
const latest = <T extends { who: Uint8Array; at: number }>(ms: T[]): T[] => [...ms].sort((a, b) => b.at - a.at || compareBytes(a.who, b.who));

/** The own words of the signers first. */
const ownFirst = <T extends { own: boolean }>(ms: T[]): T[] => [...ms.filter((m) => m.own), ...ms.filter((m) => !m.own)];

/**
 * Adds exclusions to what is left, one after the other, without those that a renewal of the ring says as
 * well on the word of the same one, and without `except`. For each one at most 1000 stay: the own words of the
 * signers, then those added last, then the latest. If all together are too many, everybody may keep
 * equally many: so whoever has said little loses nothing.
 */
function leave(r: KeyRing, more: LeftMarks[], except: Set<string>): void {
	const since = marksSince(r.renewals.map((x) => x.renewal));
	const says = wordsIn(r.renewals.map(outOf));
	const known = (by: string, m: { who: Uint8Array; at: number; own: boolean }) => {
		const x = says.get(by)?.get(toHex(m.who));
		return x !== undefined && (x.at > m.at || (x.at === m.at && (x.own || !m.own)));
	};
	const all = new Map<string, LeftMarks>();
	for (const { by, marks } of [...r.left, ...more]) {
		const h = toHex(by);
		const fresh: Words = new Map();
		for (const m of marks) if (m.at > since && !except.has(toHex(m.who)) && !known(h, m)) word(fresh, toHex(m.who), m);
		const old = (all.get(h)?.marks ?? []).filter((m) => {
			const again = fresh.has(toHex(m.who));
			if (again) word(fresh, toHex(m.who), m);
			return !again;
		});
		const row = [...latest([...fresh].map(([who, m]) => ({ who: fromHex(who), ...m }))), ...latest(old)];
		all.set(h, { by, marks: ownFirst(row).slice(0, MAX_RENEWAL_MARKS) });
	}
	const left = [...all.values()].filter((l) => l.marks.length > 0).sort((a, b) => compareBytes(a.by, b.by));
	let most = MAX_RENEWAL_MARKS;
	while (left.reduce((n, l) => n + Math.min(l.marks.length, most), 0) > MAX_LEFT_MARKS) most--;
	r.left = left.map((l) => ({ by: l.by, marks: l.marks.slice(0, most).sort((a, b) => compareBytes(a.who, b.who)) }));
}

/**
 * Result of {@link takeRenewal}: `ok` (the ring says something else than before), `known`, or why not:
 * `invalid` (form or signature), `time` (from the future), `signer` (may not renew here), `network`
 * (names no key this node has), `key` (the new key itself is missing).
 */
export type TakeResult = "ok" | "known" | "invalid" | "time" | "signer" | "network" | "key";

/**
 * Takes over a renewal with the keys that came with it. `trusted` decides whether it counts here, and
 * because of whom. As long as nobody who has signed one is excluded, the result does not depend on the
 * order in which renewals arrive.
 */
export function takeRenewal(r: KeyRing, e: RenewalEntry, keys: string[], now: number, trusted: (x: Renewal, e: RenewalEntry) => boolean | RenewalTrust): TakeResult {
	const x = verifyRenewal(e);
	if (!x) return "invalid";
	if (x.at > now + MAX_RENEWAL_FUTURE_MS) return "time";
	const trust = trusted(x, e);
	if (!trust) return "signer";
	const { by = [], firm = [] } = trust === true ? {} : trust;
	if (!x.keys.some((k) => ringKey(r, k.id) !== undefined)) return "network";
	const fresh = new Map<string, string>();
	for (const key of keys) {
		const id = appKeyId(key);
		if (ringKey(r, id) === undefined && x.keys.some((k) => equalBytes(k.id, id))) fresh.set(toHex(id), key);
	}
	const newest = x.keys[0]!.id;
	if (ringKey(r, newest) === undefined && !fresh.has(toHex(newest))) return "key";
	const had = new Set(r.renewals.map((k) => toHex(k.entry.note)));
	const before = exclusions(r);
	const used = usedKey(r, now);
	let gone: KnownRenewal[] = [];
	if (!had.has(toHex(e.note))) {
		const known = { renewal: x, entry: e, by };
		r.renewals.push(known);
		const good = counting(r.renewals, exclusions(r), firm);
		// the new one stays in any case: its signer counted when it came, and a ring never loses all its keys
		gone = r.renewals.filter((y) => y !== known && !good.has(y));
		r.renewals = r.renewals.filter((y) => !gone.includes(y));
	}
	for (const [id, key] of fresh) r.keys.set(id, { key, since: now });
	settle(r, now, firm, gone, used);
	const learned = [...fresh.keys()].some((id) => r.keys.has(id));
	const excludes = [...exclusions(r)].some(([who, at]) => at > (before.get(who) ?? 0));
	const has = new Set(r.renewals.map((k) => toHex(k.entry.note)));
	return learned || excludes || has.size !== had.size || [...has].some((n) => !had.has(n)) ? "ok" : "known";
}

/**
 * Adds what `ring` knows to another ring of the same network, e.g. from its file, and goes on with
 * that; true if there was something new. Whoever may write the file is trusted, as at the start: if
 * two exclude each other, the file has the last word. What else those have excluded who no longer
 * count, stays.
 */
export function mergeKeyRing(ring: KeyRing, from: KeyRing, now: number, firm: Uint8Array[] = []): boolean {
	if (from.renewals.length === 0) return false;
	const copy = (r: KeyRing): KeyRing => {
		const c = { ...r, keys: new Map(r.keys) };
		settle(c, now, firm);
		return c;
	};
	const [old, next] = [copy(ring), copy(from)];
	const stay = new Set(marksOf(firm));
	const keys = [old.start, ...[...old.keys.values()].map((k) => k.key)];
	const rest = [...old.left];
	for (const x of [...old.renewals].reverse()) {
		const counts = restsOn(x).every((who) => stay.has(who) || !isMarkedOut(next, fromHex(who)));
		const took = counts && takeRenewal(next, x.entry, keys, now, () => ({ by: x.by, firm }));
		if (took !== "ok" && took !== "known") rest.push(outOf(x));
	}
	leave(next, rest, new Set([...stay, ...from.renewals.flatMap(restsOn)]));
	// what this node has had and used it knows better than the file
	const used = usedKey(old, now);
	const h = used && toHex(used.id);
	if (h && !next.keys.has(h) && old.keys.has(h)) next.keys.set(h, old.keys.get(h)!);
	for (const [id, k] of old.keys) if (next.keys.has(id)) next.keys.set(id, k);
	settle(next, now, firm, [], used);
	delete ring.last; // `next` may have none
	Object.assign(ring, next);
	return !equalBytes(encodeKeyRing(old), encodeKeyRing(next));
}

/** What a new renewal changes: `fast` after a theft, peer IDs or root IDs to exclude and to readmit. `firm` as in {@link RenewalTrust}. */
export type RenewalChange = { fast?: boolean; out?: Uint8Array[]; back?: Uint8Array[]; firm?: Uint8Array[] };

/** The keys that fit into a renewal, newest first. The one in use is always among them: whoever only gets this renewal would switch at once otherwise. */
function fitting(r: KeyRing, now: number, max: number): RenewalKey[] {
	const keys = liveKeys(r, now);
	const used = keyInUse(keys, now, r.last);
	return !used || keys.indexOf(used) < max ? keys.slice(0, max) : [...keys.slice(0, max - 1), used];
}

/**
 * May the key be renewed now on request? Not while so many new keys are still to come that they no
 * longer fit into a renewal together with the one in use. Who is to be excluded does not wait for that.
 */
export function roomForRenewal(r: KeyRing, now: number): boolean {
	return ringKeys(r).filter((k) => k.from > now).length <= MAX_RENEWAL_KEYS - 2;
}

/** Time of the next renewal: now, but later than everything the ring already names. */
export function nextAt(r: KeyRing, now: number): number {
	return Math.max(now, ...r.renewals.map((x) => x.renewal.at + 1), ...r.left.flatMap((l) => l.marks.map((m) => m.at + 1)), ...(r.last ? [r.last.seq + 1] : []));
}

/** The time of the last renewal, if it is from the future: no other one is possible until then. */
export function fromFuture(r: KeyRing, now: number): number | undefined {
	const at = nextAt(r, now);
	return at > now + MAX_RENEWAL_FUTURE_MS ? at - 1 : undefined;
}

/**
 * The time for a new renewal. If the ring names one more than 5 minutes ahead, nobody would take a later
 * one now, this node neither: its clock is slow, or somebody has renewed with one that was fast.
 */
function newAt(r: KeyRing, now: number): number {
	const at = nextAt(r, now);
	if (fromFuture(r, now) !== undefined) throw alligatorError("renewal", "the last renewal is from the future: a clock is wrong");
	return at;
}

/**
 * The marks a renewal of `signer` has besides `more`, its changes: every exclusion the ring has heard
 * of, but a readmission only if it was its own. A copy would outlive the word of the one it is from:
 * if a thief has readmitted itself in advance, the copy of an honest node would undo the exclusion that
 * follows. Whoever is excluded in the same renewal no longer counts: whom they had readmitted is out again.
 * What the signer has excluded itself stays its own word, unless it has readmitted them since.
 */
function passedOn(r: KeyRing, now: number, signer: Uint8Array, more: RenewalMark[] = [], firm: Uint8Array[] = []): RenewalMark[] {
	const since = now - RENEWAL_MARK_KEEP_MS;
	const out = exclusions(r);
	for (const m of more) if (m.out) raise(out, toHex(m.who), m.at);
	const good = more.some((m) => m.out) ? [...counting(r.renewals, out, [signer, ...firm])] : r.renewals;
	const back = saidBy(good.map((x) => x.renewal), false);
	const own = saidBy(good.filter((x) => equalBytes(x.renewal.signer, signer)).map((x) => x.renewal), false);
	const named = new Set(more.map((m) => toHex(m.who)));
	const words = wordsIn([...r.renewals.map(outOf), ...r.left]).get(toHex(renewalMark(signer)));
	const isOwn = (who: string) => words?.get(who)?.own === true && words.get(who)!.at >= (own.get(who) ?? 0);
	const still = [...stillOut(out, back)].filter(([who, at]) => at > since && !named.has(who)).map(([who, at]) => ({ who: fromHex(who), at, out: true, own: isOwn(who) }));
	const mine = [...own].filter(([who, at]) => at > since && !named.has(who) && at > (out.get(who) ?? 0)).map(([who, at]) => ({ who: fromHex(who), at, out: false, own: true }));
	return [...more, ...inTurn(r, still), ...latest(mine)].slice(0, MAX_RENEWAL_MARKS).sort((a, b) => compareBytes(a.who, b.who));
}

/**
 * Exclusions in the order in which they go into a renewal if there are too many: the first one that is
 * here because of each peer, then the second one of each, and so on; for each peer first the own words of the
 * signers, then what they have copied, always the latest first. So a thief who excludes 1000 invented ones
 * does not push out those of the others, also if nobody here knows any more who has said them first.
 */
function inTurn<T extends { who: Uint8Array; at: number }>(r: KeyRing, ms: T[]): T[] {
	const wanted = new Set(ms.map((m) => toHex(m.who)));
	const turn = new Map<string, number>();
	for (const said of wordsIn([...r.renewals.map(outOf), ...r.left]).values()) {
		const row = ownFirst(latest([...said].filter(([who]) => wanted.has(who)).map(([who, m]) => ({ who: fromHex(who), ...m }))));
		row.forEach((m, i) => turn.set(toHex(m.who), Math.min(turn.get(toHex(m.who)) ?? i, i)));
	}
	const at = (m: T) => turn.get(toHex(m.who)) ?? Number.MAX_SAFE_INTEGER;
	return latest(ms).sort((a, b) => at(a) - at(b));
}

/** Whoever signs counts again itself: otherwise the new renewal would say that its own signer is excluded. */
function ownMarks(r: KeyRing, signer: RenewalSigner, at: number, c: RenewalChange = {}): RenewalMark[] {
	const marks = new Map<string, RenewalMark>();
	const add = (id: Uint8Array, out: boolean) => marks.set(toHex(id), { who: renewalMark(id), at, out, own: true });
	if (isExcluded(r, signerId(signer))) add(signerId(signer), false);
	for (const id of c.back ?? []) add(id, false);
	for (const id of c.out ?? []) add(id, true);
	return [...marks.values()];
}

/**
 * Makes a renewal with a new key, which takes over after 7 days, `fast` after 1 hour, and names all
 * keys and exclusions the ring still knows, and the own readmissions. Changes nothing itself: the caller takes it over with
 * {@link takeRenewal}. `key` only for test vectors.
 */
export function makeRenewal(r: KeyRing, signer: RenewalSigner, now: number, c: RenewalChange = {}, key = newAppKey()): { entry: RenewalEntry; key: string } {
	const at = newAt(r, now);
	const marks = ownMarks(r, signer, at, c);
	if (marks.length > MAX_RENEWAL_MARKS) throw alligatorError("renewal", `at most ${MAX_RENEWAL_MARKS} exclusions and readmissions at once`);
	const keys = [{ id: appKeyId(key), seq: at, from: at + (c.fast ? RENEWAL_FAST_MS : RENEWAL_SPREAD_MS) }, ...fitting(r, now, MAX_RENEWAL_KEYS - 1)];
	return { entry: signRenewal(signer, { at, keys, marks: passedOn(r, now, signerId(signer), marks, c.firm) }), key };
}

/** Signs what the ring already says once more, without a new key: when the token of the last signer runs out. */
export function resignRenewal(r: KeyRing, signer: RenewalSigner, now: number): RenewalEntry {
	const at = newAt(r, now);
	return signRenewal(signer, { at, keys: fitting(r, now, MAX_RENEWAL_KEYS), marks: passedOn(r, now, signerId(signer), ownMarks(r, signer, at)) });
}

/**
 * Do these renewals of the ring say everything {@link resignRenewal} of this signer would say now?
 * Without a signer: do they say all keys and exclusions that the renewals of the ring say?
 */
export function sayAll(r: KeyRing, by: Renewal[], now: number, signer?: RenewalSigner): boolean {
	const keys = mergedKeys(by);
	const [out, back] = [saidBy(by, true), saidBy(by, false)];
	const said = saidBy(r.renewals.map((x) => x.renewal), true);
	const marks = signer ? passedOn(r, now, signerId(signer)) : ringMarks(r).filter((m) => m.out).map((m) => ({ ...m, at: said.get(toHex(m.who)) ?? 0 }));
	return (
		fitting(r, now, MAX_RENEWAL_KEYS).every((k) => keys.some((x) => equalBytes(x.id, k.id) && higherKey(x, k) === 0)) &&
		marks.every((m) => ((m.out ? out : back).get(toHex(m.who)) ?? 0) >= m.at)
	);
}

// ---- File ----

/** `[2, start: key-id, [* [renewal-entry, renewal-path]], [* [appKey, since]], [* [by, [* [who, at, own]]]], last: [key-id, seq, from] / null]` (appendix C). */
export function encodeKeyRing(r: KeyRing): Uint8Array {
	const keys = heldKeys(r, ringKeys(r)).map((k) => [ringKey(r, k.id)!, r.keys.get(toHex(k.id))?.since ?? 0]);
	const left = r.left.map((l) => [l.by, l.marks.map((m) => [m.who, m.at, m.own])]);
	return encodeValue([2, appKeyId(r.start), r.renewals.map((x) => [renewalEntryValue(x.entry), x.by]), keys, left, r.last ? [r.last.id, r.last.seq, r.last.from] : null]);
}

function leftFromValue(v: Value | undefined): LeftMarks[] | undefined {
	const id16 = (x: Value | undefined): x is Uint8Array => x instanceof Uint8Array && x.length === 16;
	if (!Array.isArray(v) || v.length > MAX_LEFT_MARKS) return undefined;
	const left: LeftMarks[] = [];
	for (const x of v) {
		const [by, ms] = Array.isArray(x) && x.length === 2 ? x : [];
		if (!id16(by) || !Array.isArray(ms) || ms.length > MAX_RENEWAL_MARKS) return undefined;
		const marks: LeftMarks["marks"] = [];
		for (const m of ms) {
			const [who, at, own] = Array.isArray(m) && m.length === 3 ? m : [];
			if (!id16(who) || !isUint(at) || typeof own !== "boolean") return undefined;
			marks.push({ who, at, own });
		}
		left.push({ by, marks });
	}
	return left;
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
	if (!Array.isArray(v) || v.length !== 6 || v[0] !== 2 || !(v[1] instanceof Uint8Array) || !Array.isArray(v[2]) || !Array.isArray(v[3])) throw bad();
	const r = createKeyRing(start);
	for (const x of v[2]) {
		const [raw, path] = Array.isArray(x) && x.length === 2 ? x : [];
		const entry = raw === undefined ? undefined : renewalEntryFromValue(raw);
		const by = renewalPathFromValue(path);
		const renewal = entry && verifyRenewal(entry);
		if (!renewal || !by || r.renewals.length >= MAX_RENEWALS) throw bad();
		r.renewals.push({ renewal, entry, by });
	}
	for (const k of v[3]) {
		const [key, since] = Array.isArray(k) && k.length === 2 ? k : [];
		if (typeof key !== "string" || !isUint(since)) throw bad();
		r.keys.set(toHex(appKeyId(key)), { key, since });
	}
	const left = leftFromValue(v[4]);
	if (!left) throw bad();
	r.left = left;
	if (v[5] !== null) {
		const [id, seq, from] = Array.isArray(v[5]) && v[5].length === 3 ? v[5] : [];
		if (!(id instanceof Uint8Array) || !isUint(seq) || !isUint(from) || !r.keys.has(toHex(id))) throw bad();
		r.last = { id, seq, from };
	}
	if (r.renewals.length === 0) return createKeyRing(start);
	const id = appKeyId(start);
	const keys = ringKeys(r);
	if (!equalBytes(v[1], id) && ![...keys, ...(r.last ? [r.last] : [])].some((k) => equalBytes(k.id, id))) return createKeyRing(start);
	if (heldKeys(r, keys).length === 0) throw bad();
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
export const saveKeyRing = (file: string, r: KeyRing): void => writePrivate(file, encodeKeyRing(r));

/** Writes a file as {@link saveKeyRing} does. */
export function writePrivate(file: string, b: Uint8Array): void {
	// a name of its own: the node, the command and the app may write at the same time
	const tmp = `${file}.${toHex(randomBytes(4))}.tmp`;
	try {
		writeFileSync(tmp, b, { mode: 0o600, flush: true, flag: "wx" });
		renameSync(tmp, file);
	} catch (e) {
		rmSync(tmp, { force: true });
		throw e;
	}
}
