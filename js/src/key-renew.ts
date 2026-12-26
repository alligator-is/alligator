/**
 * A node renews the `appKey` of its network itself (SPEC 2.6, PLANUNG GS2, GS5): on request, when an
 * own device is lost, for those who are to be excluded, and when two nodes have renewed at the same
 * time and one of them did not know an exclusion. Same behaviour as go/key_renew.go and
 * rust/src/key_renew.rs.
 */
import { dirname } from "node:path";
import { ADMIN_DESCRIBE } from "./admin.ts";
import { audit } from "./audit.ts";
import { equalBytes } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { fromGroup, loadInviteDevices, readInviteDevices } from "./invite-devices.ts";
import { loadInviteRecords } from "./invites.ts";
import { countsAt, firmIds, isShutOut, type KeyRole, keyRole, type KeyTrust } from "./key-trust.ts";
import { dropKeyTodo, putKeyTodo, saveKeyTodo } from "./key-todo.ts";
import { heldDir, loadHeldFrom } from "./node.ts";
import { fromFuture, isExcluded, keyTimes, makeRenewal, MAX_RENEWAL_MARKS, missesExclusion, RENEWAL_FAST_MS, RENEWAL_GRACE_MS, RENEWAL_MARK_KEEP_MS, renewalMark, resignRenewal, ringKeys, ringMarks, roomForRenewal, sayAll, takeRenewal } from "./renewals.ts";
import { callError, type ServiceMethod } from "./rpc.ts";
import { tokenRef } from "./token.ts";

/** IDs of the two admin methods if the caller picks no others. */
export const ADMIN_KEY_IDS = { status: 95, renew: 96 } as const;
/** By itself a node renews at most this often (ms); who is to be excluded waits until then, except lost devices. */
export const KEY_RENEW_EVERY_MS = 7 * 86_400_000;
/** Several nodes may have the same reason to renew: each waits a random part of this time (ms). */
export const KEY_RENEW_SPREAD_MS = 3_600_000;
/** The same for a lost device: the node where it was reported does it at once, the others only if that one did not. */
export const KEY_RENEW_LOST_MS = 600_000;
/** A renewal whose token runs out within this time (ms) is signed once more. */
export const KEY_RESIGN_MS = 7 * 86_400_000;

export type KeyRenew = {
	trust: KeyTrust;
	/** The ring has something new from this node: write it, cut off who is excluded, tell the peers. */
	changed: () => void;
	/** Part of the waiting times, 0 to 1: drawn once per start. */
	part: number;
	/** Since when an exclusion is missing in the newest key. */
	missing?: number;
};

export const createKeyRenew = (o: Pick<KeyRenew, "trust" | "changed"> & { part?: number }): KeyRenew => ({ part: Math.random(), ...o });

/** What an admin asks for; `later`: no new key within 7 days after the last one, who is to be excluded waits. */
export type KeyRenewRequest = { fast?: boolean; later?: boolean; out?: PeerId[]; back?: PeerId[] };

const REFUSED: Record<Exclude<KeyRole, "leads">, string> = {
	follows: "the node that invited this one renews the key",
	right: "no token gives this node the right to renew the key",
	alone: "invitations are off, no other node would follow",
};

const bad = (message: string) => callError(CODE.badRequest, message);

/** Peer ID and invitation root of an own device, otherwise only the peer ID: both are excluded. */
function idsOf(k: KeyRenew, peer: PeerId): Uint8Array[] {
	const d = loadInviteDevices(dirname(k.trust.setup.path)).devices.find((x) => equalBytes(x.peer, peer));
	return d ? [d.peer, d.rootId] : [peer];
}

/** This node and its devices that are not lost. */
function ownPeers(k: KeyRenew): PeerId[] {
	const n = k.trust.setup;
	return [n.identity.peerId, ...loadInviteDevices(dirname(n.path)).devices.filter((d) => !d.lost).map((d) => d.peer)];
}

const isIn = (list: Uint8Array[], x: Uint8Array): boolean => list.some((y) => equalBytes(y, x));

/**
 * Renews the key now and excludes everybody who was waiting for it. The own devices come back if
 * somebody has excluded them, e.g. a thief with one of them. Returns from when the new key applies.
 */
function renew(k: KeyRenew, c: KeyRenewRequest): number {
	const n = k.trust.setup;
	const { ring } = n.keys;
	const now = n.keys.now();
	const { role, signer } = keyRole(k.trust);
	if (!signer) throw bad(REFUSED[role as Exclude<KeyRole, "leads">]);
	if (fromFuture(ring, now) !== undefined) throw bad("the last renewal is from the future: a clock is wrong");
	// without the list a lost device would keep its root, and an own one could stay excluded
	if (!readInviteDevices(dirname(n.path))) throw callError(CODE.internal, "invites/devices cannot be read");
	const own = ownPeers(k);
	// who is named is readmitted in any case: others may have heard of an exclusion that this node has not
	const back = [...(c.back ?? []).flatMap((p) => idsOf(k, p)), ...own.flatMap((p) => idsOf(k, p)).filter((id) => isExcluded(ring, id))];
	const waiting = n.keyTodo.peers.filter((x) => x.state !== "done").map((x) => x.peer);
	const peers = [...(c.out ?? []), ...waiting].filter((p, i, all) => !isIn(all.slice(0, i), p) && !isIn(c.back ?? [], p) && !isIn(own, p));
	const out = peers.flatMap((p) => idsOf(k, p));
	// one place is for the node itself, if somebody has excluded it
	if (out.length + back.length >= MAX_RENEWAL_MARKS) throw bad(`at most ${MAX_RENEWAL_MARKS - 1} exclusions and readmissions at once`);
	const firm = firmIds(k.trust);
	const { entry, key } = makeRenewal(ring, signer, now, { fast: c.fast ?? false, out, back, firm });
	const took = takeRenewal(ring, entry, [key], now, () => ({ firm }));
	if (took !== "ok") throw callError(CODE.internal, `own renewal: ${took}`);
	for (const p of peers) putKeyTodo(n.keyTodo, { peer: p, since: now, state: "done" });
	for (const p of c.back ?? []) dropKeyTodo(n.keyTodo, p);
	delete k.missing;
	if (n.rpc.audit) audit(n.rpc.audit, "invite", { detail: `key renewed, ${peers.length} out` });
	// first the ring: if the node ends between the two, nobody is written down as excluded who is not
	k.changed();
	saveKeyTodo(dirname(n.path), n.keyTodo);
	return ringKeys(ring)[0]!.from;
}

/**
 * Whom this node knows as other devices of somebody who is to be excluded, and who stays: an exclusion
 * names a peer, not a person. The caller hears of them and may exclude them too.
 */
function alsoKnown(k: KeyRenew, out: PeerId[]): PeerId[] {
	const n = k.trust.setup;
	const groups = n.held.flatMap((b) => loadHeldFrom(heldDir(n.path), tokenRef(b.token)) ?? []).map(fromGroup);
	const also = groups.filter((g) => out.some((p) => isIn(g, p))).flat();
	return also.filter((p, i) => !isIn(also.slice(0, i), p) && !isIn(out, p) && !isIn(ownPeers(k), p) && !isExcluded(n.keys.ring, p));
}

/** `admin.key.renew`: checks the request; with `later` it may only note who is to be excluded. Not too many in a row. */
export function requestRenewal(k: KeyRenew, c: KeyRenewRequest): { from: number | null; also: PeerId[] } {
	const n = k.trust.setup;
	const { role } = keyRole(k.trust);
	if (role !== "leads") throw bad(REFUSED[role]);
	if (isShutOut(k.trust)) throw bad("this node is excluded itself: somebody else has to readmit it");
	const own = ownPeers(k);
	for (const p of c.out ?? []) if (isIn(own, p)) throw bad(equalBytes(p, n.identity.peerId) ? "this node cannot exclude itself" : "an own device: report it lost instead");
	const now = n.keys.now();
	const room = roomForRenewal(n.keys.ring, now);
	const back = (c.back ?? []).filter((p) => isExcluded(n.keys.ring, p));
	// Before anything is noted. Who is to be excluded now does not wait: a thief could use up the room.
	const urgent = !c.later && (c.out ?? []).length > 0;
	if (!room && !urgent && (!c.later || back.length > 0)) throw callError(CODE.tooMany, "renewed too often: wait until the next key applies");
	const also = alsoKnown(k, c.out ?? []);
	if (!c.later) return { from: renew(k, c), also };
	const before = n.keyTodo.peers.map((x) => ({ ...x }));
	const [newest] = n.keys.ring.renewals;
	for (const p of c.out ?? []) putKeyTodo(n.keyTodo, { peer: p, since: now, state: "wait" });
	for (const p of c.back ?? []) if (n.keyTodo.peers.some((x) => x.state !== "done" && equalBytes(x.peer, p))) dropKeyTodo(n.keyTodo, p);
	try {
		saveKeyTodo(dirname(n.path), n.keyTodo);
	} catch (e) {
		// the caller hears that it failed: then nobody is excluded later either
		n.keyTodo.peers = before;
		throw e;
	}
	if (back.length === 0 && !(room && now >= nextRenewal(k))) return { from: null, also };
	try {
		return { from: renew(k, { ...c, back }), also };
	} catch (e) {
		// the same if it could not renew; once it has a new key, the request counts
		if (n.keys.ring.renewals[0] === newest) {
			n.keyTodo.peers = before;
			saveKeyTodo(dirname(n.path), n.keyTodo);
		}
		throw e;
	}
}

/** From when on this node renews by itself again. */
function nextRenewal(k: KeyRenew): number {
	const { ring } = k.trust.setup.keys;
	return Math.max(ringKeys(ring)[0]!.seq, ring.last?.seq ?? 0) + KEY_RENEW_EVERY_MS;
}

/**
 * An own device is lost: where it was `reported`, the key is renewed at once and takes over after
 * an hour. The other own devices wait whether that one could do it. True if there is a new key.
 */
export function deviceLost(k: KeyRenew, peer: PeerId, reported: boolean): boolean {
	const n = k.trust.setup;
	if (keyRole(k.trust).role !== "leads" || isShutOut(k.trust)) return false;
	putKeyTodo(n.keyTodo, { peer, since: n.keys.now(), state: "soon" });
	if (!reported) {
		saveKeyTodo(dirname(n.path), n.keyTodo);
		return false;
	}
	try {
		return renew(k, { fast: true }) > 0;
	} catch (e) {
		// made up for by keyDuty, also after a new start
		if (n.keyTodo.peers.some((x) => x.state === "soon")) saveKeyTodo(dirname(n.path), n.keyTodo);
		throw e;
	}
}

/**
 * Takes out who has been excluded meanwhile by somebody else, or invited again, and whose exclusion is
 * long over. A lost device that is no longer excluded is to be excluded again: only a node that did not
 * know of the loss can have readmitted it.
 */
function settleTodo(k: KeyRenew): void {
	const n = k.trust.setup;
	const old = n.keyTodo.peers.filter((x) => x.state === "done" && x.since <= n.keys.now() - RENEWAL_MARK_KEEP_MS);
	if (old.length > 0) {
		for (const x of old) dropKeyTodo(n.keyTodo, x.peer);
		saveKeyTodo(dirname(n.path), n.keyTodo);
	}
	const dir = dirname(n.path);
	let changed = false;
	const lost = loadInviteDevices(dir).devices.filter((d) => d.lost && !(isExcluded(n.keys.ring, d.peer) && isExcluded(n.keys.ring, d.rootId)));
	for (const x of n.keyTodo.peers) {
		if (x.state !== "done" || !lost.some((d) => equalBytes(d.peer, x.peer))) continue;
		x.state = "soon";
		x.since = n.keys.now();
		changed = true;
	}
	// Done, but the ring says nothing about it: renewals.key was not written any more, or it is gone. Not
	// at the very end, when the ring has already dropped it.
	const told = n.keyTodo.peers.some((x) => x.state === "done") ? ringMarks(n.keys.ring).map((m) => m.who) : [];
	for (const x of n.keyTodo.peers) {
		if (x.state !== "done" || x.since <= n.keys.now() - RENEWAL_MARK_KEEP_MS + 86_400_000 || isIn(told, renewalMark(x.peer))) continue;
		x.state = "wait";
		changed = true;
	}
	const waiting = n.keyTodo.peers.filter((x) => x.state !== "done");
	const records = waiting.length > 0 ? loadInviteRecords(dir) : [];
	for (const x of waiting) {
		if (isExcluded(n.keys.ring, x.peer) && !lost.some((d) => equalBytes(d.peer, x.peer))) x.state = "done";
		// invited again: only an invitation made after that counts, an older one the peer may have known all along
		else if (records.some((r) => r.created * 1000 > x.since && r.redeemed.some((y) => equalBytes(y.peer, x.peer) && y.time * 1000 > x.since))) dropKeyTodo(n.keyTodo, x.peer);
		else continue;
		changed = true;
	}
	if (changed) saveKeyTodo(dir, n.keyTodo);
}

/** Looks whether there is a reason to renew, or to sign once more; called again and again while the node runs. */
export function keyDuty(k: KeyRenew): void {
	const n = k.trust.setup;
	const { ring } = n.keys;
	// as long as nobody knows who is lost, no renewal seems to count: it would sign with every look
	if (!readInviteDevices(dirname(n.path))) return;
	settleTodo(k);
	// as long as the last renewal is from the future, none can follow it: the status says so
	if (fromFuture(ring, n.keys.now()) !== undefined) return;
	const waiting = n.keyTodo.peers.filter((x) => x.state !== "done");
	const missing = missesExclusion(ring, n.keys.now());
	if (!missing) delete k.missing;
	if (waiting.length === 0 && ring.renewals.length === 0) return;
	const { role, signer } = keyRole(k.trust);
	if (role !== "leads" || isShutOut(k.trust)) return;
	const now = n.keys.now();
	const soon = waiting.filter((x) => x.state === "soon");
	if (soon.some((x) => now >= x.since + k.part * KEY_RENEW_LOST_MS)) return void renew(k, { fast: true });
	if (missing) {
		k.missing ??= now;
		const { seq, from } = ringKeys(ring)[0]!;
		const fast = from - seq <= RENEWAL_FAST_MS;
		if (now >= k.missing + k.part * (fast ? KEY_RENEW_LOST_MS : KEY_RENEW_SPREAD_MS)) renew(k, { fast });
		return;
	}
	if (waiting.length > soon.length && now >= nextRenewal(k) + k.part * KEY_RENEW_SPREAD_MS) return void renew(k, {});
	if (ring.renewals.length === 0) return;
	// Who hears of a renewal only later has to be able to check the token of its signer. Not all at the same time.
	const ahead = now + KEY_RESIGN_MS - k.part * (KEY_RESIGN_MS / 7);
	const lasting = ring.renewals.filter((x) => countsAt(k.trust, x.renewal, x.entry, ahead)).map((x) => x.renewal);
	if (sayAll(ring, lasting, now, signer) || keyRole(k.trust, ahead).role !== "leads") return;
	const entry = resignRenewal(ring, signer!, now);
	if (takeRenewal(ring, entry, [], now, () => ({ firm: firmIds(k.trust) })) === "ok") k.changed();
}

/** `admin-key-status` (appendix C): never a key, only times and who is excluded, as far as this node knows the peer. */
export function keyStatus(k: KeyRenew): Value {
	const n = k.trust.setup;
	const { ring } = n.keys;
	const now = n.keys.now();
	const known = [...n.keyTodo.peers.map((x) => x.peer), ...loadInviteDevices(dirname(n.path)).devices.map((d) => d.peer)];
	const roots = loadInviteDevices(dirname(n.path)).devices.map((d) => renewalMark(d.rootId));
	const out = ringMarks(ring)
		.filter((m) => m.out && !roots.some((r) => equalBytes(r, m.who)))
		.sort((a, b) => b.at - a.at)
		.map((m) => ({ peer: known.find((p) => equalBytes(renewalMark(p), m.who)) ?? null, time: m.at }));
	const waiting = n.keyTodo.peers.filter((x) => x.state !== "done");
	const future = fromFuture(ring, now);
	return {
		role: keyRole(k.trust).role,
		...keyTimes(ring, now),
		out,
		waiting: waiting.map((x) => ({ peer: x.peer, time: x.since })),
		renews: waiting.some((x) => x.state === "wait") ? Math.max(nextRenewal(k), now) : null,
		...(future === undefined ? {} : { future }),
	};
}

function peersArg(v: Value | undefined, name: string): PeerId[] {
	if (!Array.isArray(v) || v.length > MAX_RENEWAL_MARKS) throw bad(`args[0].${name}: list of peer IDs`);
	return v.map((x, i) => {
		try {
			return parsePeerId(x as Uint8Array);
		} catch {
			throw bad(`args[0].${name}[${i}]: not a valid peer ID`);
		}
	});
}

function requestArg(v: Value | undefined): KeyRenewRequest {
	if (v === undefined) return {};
	if (v === null || typeof v !== "object" || Array.isArray(v) || v instanceof Uint8Array) throw bad("[? {}]");
	const c: KeyRenewRequest = {};
	for (const [name, x] of Object.entries(v)) {
		if (name === "out" || name === "back") c[name] = peersArg(x, name);
		else if (name === "fast" || name === "later") {
			if (typeof x !== "boolean") throw bad(`args[0].${name}: bool`);
			c[name] = x;
		} else throw bad(`args[0].${name}: unknown`);
	}
	return c;
}

/** `admin.key.status []` and `admin.key.renew [? {? fast, ? later, ? out, ? back}]` (11.1). */
export function adminKeyMethods(k: KeyRenew, ids: { status: number; renew: number } = ADMIN_KEY_IDS): ServiceMethod[] {
	return [
		{
			name: "admin.key.status",
			id: ids.status,
			describe: ADMIN_DESCRIBE["admin.key.status"]!,
			handler: (c) => {
				if (c.args.length !== 0) throw bad("[]");
				return keyStatus(k);
			},
		},
		{
			name: "admin.key.renew",
			id: ids.renew,
			describe: ADMIN_DESCRIBE["admin.key.renew"]!,
			handler: (c) => {
				if (c.args.length > 1) throw bad("[? {}]");
				return requestRenewal(k, requestArg(c.args[0]));
			},
		},
	];
}
