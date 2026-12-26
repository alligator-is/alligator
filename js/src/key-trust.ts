/**
 * Who has a say about the `appKey` of the network, and who may have it (SPEC 2.6, PLANUNG GS1, GS13):
 * whose renewals a node accepts, whom it hands the keys, and whether it renews them itself. Same
 * behaviour as go/key_trust.go and rust/src/key_trust.rs.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Authorizer, bundleAllows, type CallFacts, holdsValidToken, rootScopeOf, type TokenBundle, tokenRef } from "./authorizer.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { PeerId } from "./identity.ts";
import { fromGroup, inviterOf, type InviteDevice, knownGroup, loadInviteDevices, readInviteDevices } from "./invite-devices.ts";
import { isInvitation, loadInviteRecords } from "./invite-records.ts";
import { KEY_TODO_FILE, saveKeyTodo } from "./key-todo.ts";
import { type HeldFrom, heldDir, loadHeldFrom, loadHeldRoot, type NodeSetup, saveHeldFrom } from "./node.ts";
import { isExcluded, isMarkedOut, type KnownRenewal, MAX_RENEWAL_PATH, type Renewal, type RenewalEntry, renewalMark, type RenewalSigner, type RenewalTrust, sayAll } from "./renewals.ts";
import { createRoot, inspectToken, tokenExpiry } from "./roots.ts";
import { callError } from "./rpc.ts";

/** The right to renew the key of the network, given by a root without a scope. There is no method of this name. */
export const KEY_RENEW_RIGHT = "node.key.renew";

/** What the node says about itself and its peers, beyond its files. */
export type KeyTrust = {
	setup: NodeSetup;
	/** Root ID of the own key. */
	ownRoot: Uint8Array;
	/** Peers the own node.json names (`peers`, `connect.keep`, `relay.use`), as hex. */
	named: Set<string>;
	/** Calls a token may be limited to: the methods of this node, and `node.forward.open` for each of its targets. */
	calls: () => Array<Pick<CallFacts, "method" | "kind" | "args">>;
};

export const ownRootOf = (n: NodeSetup): Uint8Array => createRoot(n.handshake.seed, n.handshake.profile).rootId;

/** Roots without a scope besides the own key: only their word counts on such a node. */
function strictRoots(az: Authorizer, ownRoot: Uint8Array): Uint8Array[] {
	return az.roots.map((r) => r.id).filter((id) => !equalBytes(id, ownRoot) && rootScopeOf(az, id) === null);
}

const devicesOf = (n: NodeSetup): InviteDevice[] => loadInviteDevices(dirname(n.path)).devices;

type Followed = { bundle: TokenBundle; ref: Uint8Array; from: HeldFrom; rootId: Uint8Array | undefined };

/** The inviting nodes through which this one came into the network (`key` in `.from`), with their invitation root. */
function followed(n: NodeSetup): Followed[] {
	const dir = heldDir(n.path);
	return n.held.flatMap((bundle) => {
		const ref = tokenRef(bundle.token);
		const from = loadHeldFrom(dir, ref);
		return from?.key ? [{ bundle, ref, from, rootId: loadHeldRoot(dir, ref) }] : [];
	});
}

/**
 * The tokens (their ref as hex) through which this node follows somebody who is gone: the token has run
 * out, or the inviting node is excluded and is not only a lost device. Then nothing keeps this node from
 * following another one (2.6, PLANUNG NS5).
 */
export async function goneInviters(n: NodeSetup): Promise<Set<string>> {
	const gone = new Set<string>();
	for (const f of followed(n)) {
		const until = f.rootId && (await inspectToken(f.bundle.token, f.rootId).then(tokenExpiry, () => undefined));
		if (!until || until.getTime() <= n.keys.now() || knownGroup(n, f.from, f.rootId).length === 0) gone.add(toHex(f.ref));
	}
	return gone;
}

/** Those it still follows. */
const stillFollowed = (n: NodeSetup, gone: ReadonlySet<string>): Followed[] => followed(n).filter((f) => !gone.has(toHex(f.ref)));

/** A guest whose inviting node is gone: nobody renews its key any more, until it follows another one. */
export const isOrphan = (n: NodeSetup, gone: ReadonlySet<string>): boolean => n.keyTodo.guest && stillFollowed(n, gone).length === 0;

/** From now on this node follows `peer` and its devices only: the others lose `key` and `guest`. */
export function followOnly(n: NodeSetup, peer: PeerId): void {
	for (const { ref, from } of followed(n)) {
		if (among(fromGroup(from), peer)) continue;
		const { key: _key, guest: _guest, ...rest } = from;
		saveHeldFrom(heldDir(n.path), ref, rest);
	}
}

/**
 * Does the inviting node `peer` count for the key from now on? Only the one through which this node
 * comes into the network: not if it already follows another one, and not if others came in through
 * it. Otherwise two nodes that invite each other could exclude each other's devices. That others came
 * in through it is written down (`founder`): the records that show it can go. `gone`: {@link goneInviters}.
 */
export function followsInviter(n: NodeSetup, peer: PeerId, gone: ReadonlySet<string> = new Set()): boolean {
	if (!readInviteDevices(dirname(n.path))) throw callError(CODE.internal, "invites/devices cannot be read");
	const now = stillFollowed(n, gone);
	if (now.length > 0) return now.some((f) => among(fromGroup(f.from), peer));
	return n.keyTodo.guest || (!n.keyTodo.founder && devicesOf(n).length === 0 && !loadInviteRecords(dirname(n.path)).some((r) => r.redeemed.length > 0));
}

/** Does this node follow another inviting node already? Two invitations may be accepted at the same time. */
export function followsAnother(n: NodeSetup, peer: PeerId, gone: ReadonlySet<string> = new Set()): boolean {
	const now = stillFollowed(n, gone);
	return now.length > 0 && !now.some((f) => among(fromGroup(f.from), peer));
}

/**
 * Settles what this node is for the key of the network and writes it down (2.6): at the start, and
 * before it accepts an invitation. A guest stays a guest, and a node that is none never becomes one.
 *
 * - What the own tokens say counts first (`guest` in `.from`, or `key` from a node that is no own
 *   device): also if `renewals.todo` is gone.
 * - A folder from before 0.156 says nothing: no `renewals.todo`, and no `.from` with `key` or
 *   `settled`. There the node came in through the first one whose invitation it accepted, if nobody
 *   had redeemed an invitation of this node before. An own device is never that one, nor is who came
 *   in through this node.
 * - Otherwise a node with own devices, with accepted invitations or with redeemed ones of its own
 *   is a `founder`.
 *
 * After that every `.from` of an invitation says `settled`, so this is never read from the files a
 * second time. A token that is only bound to a node (`.from` without `.root`, as `alligator allow`
 * writes it) is no invitation and says nothing.
 */
export function noteRole(n: NodeSetup): void {
	const dir = dirname(n.path);
	const list = readInviteDevices(dir);
	// without the list an own device could pass for the inviting node
	if (!list) return;
	const t = n.keyTodo;
	const missing = !existsSync(join(dir, KEY_TODO_FILE));
	const before = [t.guest, t.founder];
	const devices = list.devices.map((d) => d.peer);
	const files = n.held.flatMap((b) => {
		const ref = tokenRef(b.token);
		const from = loadHeldRoot(heldDir(n.path), ref) && loadHeldFrom(heldDir(n.path), ref);
		return from && !from.back ? [{ ref, from }] : [];
	});
	if (!t.guest && !t.founder) {
		// who redeemed an invitation of this node; its counter-tokens and what it renewed for a device are none
		const through = loadInviteRecords(dir).filter(isInvitation).flatMap((r) => r.redeemed);
		if (files.some((f) => f.from.guest || (f.from.key && !among(devices, f.from.peer)))) t.guest = true;
		else if (missing && !files.some((f) => f.from.key || f.from.settled)) {
			const own = [...devices, ...through.map((x) => x.peer)];
			const first = files.filter((f) => !among(own, f.from.peer)).sort((a, b) => a.from.at - b.from.at)[0];
			if (first && through.every((x) => first.from.at < x.time)) {
				first.from = { ...first.from, key: true };
				t.guest = true;
			}
		}
		if (!t.guest && (devices.length > 0 || files.length > 0 || through.length > 0)) t.founder = true;
	}
	for (const f of files) {
		const guest = f.from.guest || (t.guest && f.from.key === true);
		if (f.from.settled && guest === (f.from.guest ?? false)) continue;
		saveHeldFrom(heldDir(n.path), f.ref, { ...f.from, ...(guest ? { guest } : {}), settled: true });
	}
	if (t.guest !== before[0] || t.founder !== before[1]) saveKeyTodo(dir, t);
}

/**
 * Peer IDs and roots of lost devices, the own ones and those of inviting nodes. Whom an inviting node
 * names as its device nobody has checked, so its word counts here only for the node that invited, or if
 * this node follows it with the key anyway; about the own devices nobody else decides (PLANUNG IW2).
 */
function lostIds(n: NodeSetup): Uint8Array[] {
	const dir = heldDir(n.path);
	const devices = devicesOf(n);
	const own = devices.filter((d) => !d.lost).map((d) => d.peer);
	const reported = n.held.flatMap((b) => {
		const f = loadHeldFrom(dir, tokenRef(b.token));
		return (f?.lost ?? []).filter((p) => (f!.key || equalBytes(p, inviterOf(f!))) && !among(own, p));
	});
	return [...devices.filter((d) => d.lost).flatMap((d) => [d.peer, d.rootId]), ...reported];
}

/**
 * Is it a lost device? Neither does its word count, nor does it get anything. If the list of the own
 * devices cannot be read, everybody might be one.
 */
const isLost = (n: NodeSetup, id: Uint8Array): boolean => !readInviteDevices(dirname(n.path)) || among(lostIds(n), id);

/** This node and its devices that are not lost: their peer IDs and roots. */
function ownIds(t: KeyTrust): Uint8Array[] {
	const n = t.setup;
	const devices = devicesOf(n).filter((d) => !d.lost);
	return [n.identity.peerId, t.ownRoot, ...(n.inviteRoot ? [n.inviteRoot.rootId] : []), ...devices.flatMap((d) => [d.peer, d.rootId])];
}

const among = (ids: Uint8Array[], id: Uint8Array): boolean => ids.some((x) => equalBytes(x, id));

/** Whose renewals stay here whatever another one says: the roots the settings name, otherwise the node itself. */
export function firmIds(t: KeyTrust): Uint8Array[] {
	const strict = strictRoots(t.setup.authorizer, t.ownRoot);
	return strict.length > 0 ? strict : [t.setup.identity.peerId, t.ownRoot, ...(t.setup.inviteRoot ? [t.setup.inviteRoot.rootId] : [])];
}

/**
 * Does a renewal count here that `from` hands over (GS1), and because of whom? It is asked when the
 * renewal arrives, whatever time it names.
 *
 * - A node with roots without a scope: only one of them may have signed, whatever others say about
 *   it, or a peer whose token from such a root gives it `node.key.renew` now.
 * - Any other node, e.g. that of a person: itself or one of its devices has signed; or the node
 *   through which it came into the network, or a device of that one. It does not know everybody who
 *   may sign there: it is enough if one of these hands it over, who has checked it. Then it counts on
 *   its word and that of those before it (`path`), and only as long as none of them is excluded. But
 *   nobody else excludes this node or its devices.
 */
export function trustsRenewal(t: KeyTrust, from: PeerId | undefined, r: Renewal, e: RenewalEntry, path: Uint8Array[] = []): RenewalTrust | false {
	const n = t.setup;
	const firm = firmIds(t);
	const { signer } = r;
	const strict = strictRoots(n.authorizer, t.ownRoot);
	if (among(strict, signer)) return { firm };
	if (isExcluded(n.keys.ring, signer) || isLost(n, signer)) return false;
	if (strict.length > 0) return e.token !== undefined && bundleAllows(n.authorizer, signer, e.token, KEY_RENEW_RIGHT, new Date(n.keys.now()), strict) ? { firm } : false;
	const own = ownIds(t);
	if (among(own, signer)) return { firm };
	if (own.some((id) => r.marks.some((m) => m.out && equalBytes(m.who, renewalMark(id))))) return false;
	const groups = followed(n).map((f) => ({ group: knownGroup(n, f.from, f.rootId), rootId: f.rootId })).filter((g) => g.group.length > 0);
	if (groups.some((g) => among(g.group, signer) || (g.rootId !== undefined && equalBytes(g.rootId, signer)))) return { firm };
	if (!from || !(among(own, from) || groups.some((g) => among(g.group, from)))) return false;
	const by = [renewalMark(from), ...path];
	const lost = lostIds(n).map(renewalMark);
	return by.length <= MAX_RENEWAL_PATH && !by.some((p) => isMarkedOut(n.keys.ring, p) || among(lost, p)) && { by, firm };
}

/**
 * May this peer have the keys of the network from this node, now (GS13)? Not whoever is excluded or
 * lost. Otherwise whoever shows a token that is valid at this moment, the own devices, the inviting
 * nodes, and whom the own node.json names. That a peer is admitted is not enough: it stays so after
 * its token was revoked.
 */
export function mayHaveKeys(t: KeyTrust, peer: PeerId): boolean {
	const n = t.setup;
	if (isExcluded(n.keys.ring, peer) || isLost(n, peer)) return false;
	if (t.named.has(toHex(peer)) || n.rpc.access?.known?.has(toHex(peer))) return true;
	return holdsValidToken(n.authorizer, peer, new Date(n.keys.now()), t.calls());
}

/**
 * Does this node renew the key of the network itself?
 *
 * - `leads`: yes.
 * - `follows`: the node that invited this one does.
 * - `right`: a root manages the network, and no own token gives this node `node.key.renew`.
 * - `alone`: it invites nobody, so nobody would follow it.
 */
export type KeyRole = "leads" | "follows" | "right" | "alone";

/** The role of this node, and with `leads` what it signs with. */
export function keyRole(t: KeyTrust, at = t.setup.keys.now()): { role: KeyRole; signer?: RenewalSigner } {
	const n = t.setup;
	const strict = strictRoots(n.authorizer, t.ownRoot);
	if (strict.length > 0) {
		const self = n.identity.peerId;
		const token = n.held.find((b) => bundleAllows(n.authorizer, self, b, KEY_RENEW_RIGHT, new Date(at), strict));
		return token ? { role: "leads", signer: { identity: n.identity, token } } : { role: "right" };
	}
	if (n.keyTodo.guest) return { role: "follows" };
	return n.inviteRoot ? { role: "leads", signer: { root: n.inviteRoot } } : { role: "alone" };
}

/** Has somebody excluded this node in a network with a root? Then its renewals count nowhere, whatever it says itself. */
export const isShutOut = (t: KeyTrust): boolean =>
	strictRoots(t.setup.authorizer, t.ownRoot).length > 0 && isExcluded(t.setup.keys.ring, t.setup.identity.peerId);

/** Does the word of this renewal count at `at` on nodes that hear of it only then? With a token only while it is valid. */
export function countsAt(t: KeyTrust, r: Renewal, e: RenewalEntry, at: number): boolean {
	const n = t.setup;
	const strict = strictRoots(n.authorizer, t.ownRoot);
	if (among(strict, r.signer)) return true;
	if (isExcluded(n.keys.ring, r.signer) || isLost(n, r.signer)) return false;
	if (strict.length === 0) return true;
	return e.token !== undefined && bundleAllows(n.authorizer, r.signer, e.token, KEY_RENEW_RIGHT, new Date(at), strict);
}

/**
 * What this node hands over. A renewal whose signer no longer counts, e.g. because its token has run
 * out, others would refuse and ask for again and again: it is left out if the rest says the same.
 */
export function offeredRenewals(t: KeyTrust): KnownRenewal[] {
	const { ring, now } = t.setup.keys;
	const at = now();
	const good = ring.renewals.filter((x) => countsAt(t, x.renewal, x.entry, at));
	return good.length === ring.renewals.length || !sayAll(ring, good.map((x) => x.renewal), at) ? ring.renewals : good;
}
