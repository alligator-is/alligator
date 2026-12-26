/**
 * The handover of a new `appKey` between nodes (SPEC 2.6, PLANUNG GS13): `node.key.sync`, whose
 * renewals a node accepts, and who gets the keys from it. Same behaviour as go/key_share.go and
 * rust/src/key_share.rs.
 *
 * - One call compares both sides: the caller names its renewals by their ID, the callee asks for
 *   those it does not know and then sends those the caller did not name. Keys travel only next to
 *   the renewal that names them, and so does on whose word it counts here.
 * - Each side decides for itself whether the other may have the keys, at this very moment.
 */
import { MAX_APP_KEY } from "./config-check.ts";
import { audit } from "./audit.ts";
import { fromHex, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { monotonicNow } from "./clock.ts";
import { FEATURE_KEY_SYNC, FEATURE_RENEWED } from "./hello.ts";
import type { PeerId } from "./identity.ts";
import { type KeyTrust, mayHaveKeys, offeredRenewals, trustsRenewal } from "./key-trust.ts";
import { KIND } from "./manifest.ts";
import type { NodeSetup } from "./node.ts";
import { type KeyRing, type KnownRenewal, MAX_RENEWALS, type Renewal, type RenewalEntry, renewalEntryFromValue, renewalEntryValue, renewalId, renewalPathFromValue, type RenewalTrust, ringKey, type TakeResult, takeRenewal } from "./renewals.ts";
import { callError, isCallError, openStream, type RpcConn, type ServiceMethod, streamCancel, streamCloseSend, streamRecv, streamResult, streamSend } from "./rpc.ts";

/** Name of the method that compares the renewals of two nodes. */
export const KEY_SYNC = "node.key.sync";
/** Its fixed ID: a node with `FEATURE_KEY_SYNC` answers under it. */
export const KEY_SYNC_ID = 94;
/** Longest time for one comparison (ms). */
export const KEY_SYNC_MS = 30_000;
/** Calls per connection and minute; beyond that `429`. */
export const KEY_SYNC_PER_MINUTE = 10;
/** A comparison that failed is made again after this long (ms), after `403` later: the peer may show another token by then. */
export const KEY_AGAIN_MS = 600_000;
/** The same after `403` (ms). */
export const KEY_REFUSED_MS = 3_600_000;

const idList = { t: "array", items: { t: "bytes", min: 16, max: 16 }, max: MAX_RENEWALS };
const DESCRIBE = {
	desc: "compares the renewals of the network key and hands over what is missing on either side (2.6)",
	args: { t: "tuple", elems: [{ ...idList, desc: "IDs of the caller's renewals" }] },
	result: { t: "null" },
	timeoutS: KEY_SYNC_MS / 1000,
};

/** What the handover needs from the node. */
export type KeyShareOptions = {
	trust: KeyTrust;
	/** The open connections. */
	conns: () => Iterable<RpcConn>;
	/** The ring has something new: it is to be written, and whoever is excluded now has to go. */
	changed: () => void;
};

type Asked = { start: number; n: number };
/** The handover of a running node: its own comparisons per connection, and which to make again when. */
export type KeyShare = KeyShareOptions & {
	running: Map<RpcConn, { again: boolean }>;
	later: Map<RpcConn, number>;
	asked: WeakMap<RpcConn, Asked>;
};

export const createKeyShare = (o: KeyShareOptions): KeyShare => ({
	...o,
	running: new Map(),
	later: new Map(),
	asked: new WeakMap(),
});

/** The bits of the own HELLO (4): this node knows the method, and whether it has renewals. */
export const renewalFeatures = (n: NodeSetup): bigint => FEATURE_KEY_SYNC | (n.keys.ring.renewals.length > 0 ? FEATURE_RENEWED : 0n);

const says = (c: RpcConn, feature: bigint): boolean => ((c.sc.remoteHello?.features ?? 0n) & feature) !== 0n;

// ---- Handover ----

const idOf = (x: KnownRenewal) => toHex(renewalId(x.entry.note));

/** `[renewal-entry, [* appKey], renewal-path]`: a renewal, the keys it names, as far as this node has them, and on whose word it counts here. */
function itemOf(s: KeyShare, x: KnownRenewal): Value {
	const keys = x.renewal.keys.map((k) => ringKey(s.trust.setup.keys.ring, k.id)).filter((k) => k !== undefined);
	return [renewalEntryValue(x.entry), keys, x.by];
}

/** IDs from the other side as hex; undefined if it is no such list. */
function idsOf(v: Value | undefined): string[] | undefined {
	if (!Array.isArray(v) || v.length > MAX_RENEWALS || !v.every((x) => x instanceof Uint8Array && x.length === 16)) return undefined;
	return v.map((x) => toHex(x as Uint8Array));
}

/** Takes over one item into `ring`; `invalid` also if it has not the right form. */
function takeInto(ring: KeyRing, v: Value, now: number, trusted: (r: Renewal, e: RenewalEntry, path: Uint8Array[]) => boolean | RenewalTrust): TakeResult {
	const [entry, keys, by] = Array.isArray(v) && v.length === 3 ? v : [];
	const path = renewalPathFromValue(by);
	const e = entry === undefined ? undefined : renewalEntryFromValue(entry);
	if (!e || !path || !Array.isArray(keys) || keys.length > 16 || !keys.every((k) => typeof k === "string" && k !== "" && new TextEncoder().encode(k).length <= MAX_APP_KEY)) return "invalid";
	return takeRenewal(ring, e, keys as string[], now, (x, y) => trusted(x, y, path));
}

/** The next comparison over this connection by itself; the earlier one counts. */
function askLater(s: KeyShare, c: RpcConn, wait: number): void {
	s.later.set(c, Math.min(s.later.get(c) ?? Number.POSITIVE_INFINITY, monotonicNow() + wait));
}

/**
 * Takes over one item; `undefined` if it has not the right form or not a valid signature. What is
 * refused only for now is asked for again: one of the clocks is wrong, or this node does not know the
 * signer yet.
 */
function takeItem(s: KeyShare, c: RpcConn, v: Value): boolean | undefined {
	const from = c.peer!;
	const { ring, now } = s.trust.setup.keys;
	const r = takeInto(ring, v, now(), (x, y, path) => trustsRenewal(s.trust, from, x, y, path));
	const log = s.trust.setup.rpc.audit;
	if (log && r !== "ok" && r !== "known") audit(log, "token", { peer: from, detail: `renewal ${r}` });
	if (r === "time") askLater(s, c, KEY_AGAIN_MS);
	else if (r === "signer") askLater(s, c, KEY_REFUSED_MS);
	return r === "invalid" ? undefined : r === "ok";
}

/**
 * Takes over at most `max` items; true if one of them was new. After a wrong one nothing more: an
 * honest node never sends it. What came before it is still good.
 */
async function takeItems(s: KeyShare, c: RpcConn, max: number, next: () => Promise<Value | undefined>): Promise<boolean> {
	let news = false;
	try {
		for (let i = 0; ; i++) {
			const v = await next();
			if (v === undefined) return news;
			const r = i < max ? takeItem(s, c, v) : undefined;
			if (r === undefined) throw callError(CODE.badRequest, "not a renewal");
			news ||= r;
		}
	} finally {
		if (news) {
			s.changed();
			shareKeys(s, c);
		}
	}
}

function limited(s: KeyShare, c: RpcConn): boolean {
	const now = monotonicNow();
	const a = s.asked.get(c);
	if (!a || now - a.start >= 60_000) {
		s.asked.set(c, { start: now, n: 1 });
		return false;
	}
	return ++a.n > KEY_SYNC_PER_MINUTE;
}

/**
 * `node.key.sync [[* renewal-id]]` (ID 94, kind 3): without anything to hand over `null` at once.
 * Otherwise the first item names the renewals the callee wants; the caller sends them as input, if
 * the callee may have the keys, and ends it. Then the callee sends what the caller did not name,
 * or `403` if it may not have it.
 */
export function keySyncMethod(s: KeyShare, id = KEY_SYNC_ID): ServiceMethod {
	return {
		name: KEY_SYNC,
		id,
		kind: KIND.duplex,
		dialed: true,
		describe: DESCRIBE,
		stream: async ({ conn, peer, args }, input, output) => {
			if (!peer) throw callError(CODE.forbidden);
			if (limited(s, conn)) throw callError(CODE.tooMany);
			const { ring } = s.trust.setup.keys;
			const theirs = new Set(idsOf(args[0]) ?? []);
			const missing = () => offeredRenewals(s.trust).filter((x) => !theirs.has(idOf(x)));
			const mine = new Set(ring.renewals.map(idOf));
			const want = [...theirs].filter((x) => !mine.has(x));
			if (want.length === 0 && missing().length === 0) return null;
			// for a peer without a claim nothing is written, not even which renewals are missing here
			if (want.length === 0 && !mayHaveKeys(s.trust, peer)) throw callError(CODE.forbidden);
			await output(want.map(fromHex));
			const it = input[Symbol.asyncIterator]();
			await takeItems(s, conn, want.length, async () => {
				const r = await it.next();
				return r.done ? undefined : r.value;
			});
			// what has just come may exclude the caller
			const rest = missing();
			if (rest.length > 0 && !mayHaveKeys(s.trust, peer)) throw callError(CODE.forbidden);
			for (const x of rest) await output(itemOf(s, x));
			return null;
		},
	};
}

/** One comparison as the caller; false if the peer wanted something it may not have now. */
async function syncOnce(s: KeyShare, c: RpcConn): Promise<boolean> {
	// what the peer may have depends on the tokens it is just showing
	await c.helloTokens;
	const signal = AbortSignal.timeout(KEY_SYNC_MS);
	let given = true;
	const offered = offeredRenewals(s.trust);
	const args: Value[] = [offered.map((x) => renewalId(x.entry.note))];
	const st = await openStream(c, KEY_SYNC_ID, KIND.duplex, args, signal);
	try {
		const next = async () => {
			const r = await streamRecv(st, signal);
			return r.done ? undefined : r.value;
		};
		const first = await next();
		if (first !== undefined) {
			const want = idsOf(first);
			if (!want) throw callError(CODE.badRequest, "not a list of renewal IDs");
			if (want.length > 0) given = mayHaveKeys(s.trust, c.peer!);
			if (given) for (const x of offered.filter((x) => want.includes(idOf(x)))) await streamSend(st, itemOf(s, x), signal);
			streamCloseSend(st);
			await takeItems(s, c, MAX_RENEWALS, next);
		}
		await streamResult(st, signal);
		return given;
	} catch (e) {
		streamCancel(st);
		throw e;
	}
}

/**
 * Compares the renewals with the peer of a connection. If a comparison is running there already,
 * another one follows it. An older node, which does not say that it knows the method, is not asked:
 * the ID may belong to something else there. After an error it is tried again later, see
 * {@link keySweep}.
 */
export async function syncKeys(s: KeyShare, c: RpcConn): Promise<void> {
	if (!c.peer || c.closed || !says(c, FEATURE_KEY_SYNC)) return;
	const busy = s.running.get(c);
	if (busy) {
		busy.again = true;
		return;
	}
	const run = { again: true };
	s.running.set(c, run);
	s.later.delete(c);
	let wait: number | undefined;
	// also after an error: there is something new since then
	while (run.again && !c.closed) {
		run.again = false;
		try {
			wait = (await syncOnce(s, c)) ? undefined : KEY_REFUSED_MS;
		} catch (e) {
			wait = isCallError(e, CODE.forbidden) ? KEY_REFUSED_MS : KEY_AGAIN_MS;
		}
	}
	s.running.delete(c);
	if (wait !== undefined && !c.closed) askLater(s, c, wait);
}

/**
 * A new connection: whoever dialed it asks if one of the two sides has renewals. The other one asks only if
 * the first renewal has come since its HELLO: the one who dialed does not know of it. In a network that has
 * never renewed its key, nothing is sent.
 */
export function meetKeys(s: KeyShare, c: RpcConn): void {
	const own = s.trust.setup.keys.ring.renewals.length > 0;
	const { initiator, named = 0n } = c.sc;
	if (initiator ? own || says(c, FEATURE_RENEWED) : own && !(named & FEATURE_RENEWED)) void syncKeys(s, c);
}

/** Something new: every connected peer hears of it, except the one it came from. */
export function shareKeys(s: KeyShare, except?: RpcConn): void {
	for (const c of s.conns()) if (c !== except) void syncKeys(s, c);
}

/** Makes comparisons again that have failed or brought something refused for now, once their time has come; forgets closed connections. */
export function keySweep(s: KeyShare, now = monotonicNow()): void {
	for (const [c, at] of s.later) {
		if (c.closed) s.later.delete(c);
		else if (now >= at) void syncKeys(s, c);
	}
}

// ---- Without an own node ----

/**
 * A caller without a node, e.g. a command that calls another computer: takes over what the called
 * node knows about the network key and gives nothing. It believes that node, so `ring` may only be
 * used for calls to this one. True if there was something new; an error `403` if the caller shows
 * no valid token.
 */
export async function learnKeys(c: RpcConn, ring: KeyRing, now = Date.now()): Promise<boolean> {
	if (!says(c, FEATURE_KEY_SYNC) || !says(c, FEATURE_RENEWED)) return false;
	const signal = AbortSignal.timeout(KEY_SYNC_MS);
	const st = await openStream(c, KEY_SYNC_ID, KIND.duplex, [ring.renewals.map((x) => renewalId(x.entry.note))], signal);
	let news = false;
	try {
		streamCloseSend(st);
		// first what the node wants to have, then what it hands over
		for (let i = 0; ; i++) {
			const r = await streamRecv(st, signal);
			if (r.done) break;
			if (i === 0 && idsOf(r.value)) continue;
			const took = i === 0 || i > MAX_RENEWALS ? "invalid" : takeInto(ring, r.value, now, () => true);
			if (took === "invalid") throw callError(CODE.badRequest, "not a renewal");
			news ||= took === "ok";
		}
		await streamResult(st, signal);
		return news;
	} catch (e) {
		streamCancel(st);
		throw e;
	}
}
