/**
 * Accepting an invitation at B (EL16, step 4c.4): redeeming it with `$invite`, with the
 * counter-token for mutual invitations.
 */

import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { bundleFromValue, bundleValue, storePut } from "./access.ts";
import { addToken, checkForeignToken, type TokenBundle } from "./authorizer.ts";
import { equalBytes } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { relayReason } from "./guests.ts";
import type { PeerId } from "./identity.ts";
import { presentHeld } from "./held-watch.ts";
import { INVITE_CODE_LEN, INVITE_DEVICE, INVITE_GUEST, INVITE_MUTUAL, INVITE_VALID_S, inviteCodeHash, parseInvite, type Invite, MAX_INVITE_GROUPS } from "./invite.ts";
import { saveKeyTodo } from "./key-todo.ts";
import { followOnly, followsAnother, followsInviter, goneInviters, isOrphan, noteRole } from "./key-trust.ts";
import { METHOD } from "./manifest.ts";
import { keepForeignToken, type NodeSetup } from "./node.ts";
import { keysNow } from "./node-keys.ts";
import { parseRootIdText, rootIdText } from "./roots.ts";
import { admitIfTokens, callError, fetchTokens, invoke, isCallError, type RpcConn } from "./rpc.ts";
import { issueInviteToken } from "./invites.ts";
import { bad, type InviteRecord, redemptionGroups, saveInviteRecord, loadInviteRecords } from "./invite-records.ts";
import { revokeRedemptions, storeInviteRecord } from "./invite-redeem.ts";
import { refreshKnownPeers, addDevice, devicesArg } from "./invite-devices.ts";

// ---------------------------------------------------------------------------
// Accepting at B (EL16, step 4c.4)

/**
 * What acceptInvite gives back; `conn` is the connection to A, B is admitted there. In a
 * running node it is the node's preferred connection (connection manager): do not close it.
 * `back` says whether A got a counter-token (EL15).
 */
export type InviteAccepted = { conn: RpcConn; peer: PeerId; rootId: Uint8Array; ref: Uint8Array; bundle: TokenBundle; back: boolean; device: boolean; devices: PeerId[] };

/** What accepting needs of the running node. */
export type InviteAcceptor = {
	dial: (peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal) => Promise<RpcConn>;
	setup: NodeSetup;
};

/**
 * Options of accepting: groups of the counter-token for A (EL15, only with the bit mutual). `device`: take
 * the inviting node as an own device (EL23). That is for the caller to decide, not for the invitation: it
 * may use all groups here from then on and report other devices as lost (PLANUNG IW5).
 */
export type InviteAcceptOptions = { backGroups?: string[]; device?: boolean; follow?: boolean; signal?: AbortSignal };

/**
 * The counter-token for A (EL15, PLANUNG IC4): issued with the own invitation root, kept in
 * a record of its own in `invites/` (bit mutual, no uses, the code never shown), so that
 * `admin.invites.ls`, `.revoke` and privacy see it. A still valid one with the same groups
 * is used again. Returns the record and whether it is new.
 */
async function backToken(n: NodeSetup, a: PeerId, groups: string[], nowS: number, device: boolean): Promise<{ r: InviteRecord; fresh: boolean }> {
	const dir = dirname(n.path);
	// for an own device the token holds on all own devices (EL23)
	const flags = device ? INVITE_MUTUAL | INVITE_DEVICE : INVITE_MUTUAL;
	for (const r of loadInviteRecords(dir)) {
		const x = r.redeemed.find((x) => equalBytes(x.peer, a) && x.until > nowS && x.tokens.length > 0);
		if (r.flags === flags && r.uses === 0 && x && redemptionGroups(r, x).join(",") === groups.join(",")) return { r, fresh: false };
	}
	const code = new Uint8Array(randomBytes(INVITE_CODE_LEN));
	const validS = INVITE_VALID_S.default;
	const issued = await issueInviteToken(n.inviteRoot!, { holder: a, groups, ...(device ? {} : { node: n.identity.peerId }), validS }, nowS);
	const r: InviteRecord = {
		codeHash: inviteCodeHash(code),
		groups,
		uses: 0,
		expires: nowS,
		validS,
		flags,
		anywhere: device,
		created: nowS,
		label: null,
		net: null,
		redeemed: [{ peer: a.slice(), time: nowS, until: nowS + validS, tokens: [{ token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) }] }],
	};
	saveInviteRecord(dir, r);
	return { r, fresh: true };
}

/** Groups of the counter-token: names from the own `invite.groups` (EL15). */
function backGroupsArg(n: NodeSetup, groups: string[]): string[] {
	if (!n.invite || !n.inviteRoot) throw bad("invitations are off (no invite in node.json)");
	if (groups.length === 0 || groups.length > MAX_INVITE_GROUPS) throw bad(`back-groups: 1 to ${MAX_INVITE_GROUPS} groups`);
	groups.forEach((g, i) => {
		if (groups.indexOf(g) !== i) throw bad(`back-groups[${i}]: duplicate`);
		if (!n.invite!.groups.includes(g)) throw bad(`back-groups[${i}]: scope`);
	});
	return groups;
}

/** Checks the answer to `$invite`: root ID, a token of it for this node, the other devices of A (EL16). */
function answerOf(n: NodeSetup, v: Value): { rootId: Uint8Array; bundle: TokenBundle; devices: PeerId[] } {
	const answer = Array.isArray(v) && (v.length === 2 || v.length === 3) && v[0] instanceof Uint8Array ? v : undefined;
	const rootId = answer?.[0] as Uint8Array | undefined;
	const bundle = answer ? bundleFromValue(answer[1]!) : undefined;
	let rootOk = false;
	try {
		if (rootId) rootOk = equalBytes(parseRootIdText(rootIdText(rootId)), rootId);
	} catch {
		rootOk = false;
	}
	if (!rootId || !bundle || !rootOk) throw callError(CODE.internal, "invalid answer to $invite");
	const res = checkForeignToken(n.authorizer, rootId, n.identity.peerId, bundle);
	if (res !== "ok") throw callError(CODE.internal, `token of the invitation rejected: ${res}`);
	return { rootId, bundle, devices: devicesArg(answer![2]) };
}

/**
 * Accepts an invitation (EL9, EL14–EL16): dials A with the own identity and tokens (D4),
 * calls `$invite` with the code (with the bit mutual and `backGroups` also with a
 * counter-token), checks the token (precheck, signature with the key from the root ID, seal
 * in profile pq, holder = own peer ID) and keeps it in `held/` with `held/<token-ref>.root`.
 * Errors of A come back unchanged (`403 invite`, `429`, `404`). Whenever accepting fails, also after the
 * answer, a new counter-token is revoked again (PLANUNG IW9). `follow`: from now on this node takes
 * the key of the network from A, whoever it followed before (2.6, PLANUNG NS5).
 */
export async function acceptInviteWith(o: InviteAcceptor, text: string, opts: InviteAcceptOptions = {}): Promise<InviteAccepted> {
	const { signal } = opts;
	let inv: Invite;
	try {
		inv = parseInvite(text);
	} catch (e) {
		throw bad(e instanceof Error ? e.message : "invalid invite");
	}
	const n = o.setup;
	const other = () => bad("invitation for another network");
	const founder = () => bad("this node renews the network key itself, it follows nobody");
	if (opts.follow && n.keyTodo.founder) throw founder();
	const gone = await goneInviters(n);
	// whoever followed somebody who is gone may have missed the newer keys: then the handshake decides
	const missed = inv.net !== undefined && !keysNow(n.keys).accept.includes(inv.net);
	if (missed && !opts.follow && !isOrphan(n, gone)) throw other();
	// an own device sends its root with all own invite.groups (EL23, PLANUNG IG1)
	const device = (inv.flags & INVITE_DEVICE) !== 0;
	if (device && !opts.device) throw bad("an invitation for an own device: accept it only with device");
	if (!device && opts.device) throw bad("not an invitation for an own device");
	if (device && (!n.invite || !n.inviteRoot)) throw bad("invitations are off (no invite in node.json)");
	const groups = device ? [...n.invite!.groups] : opts.backGroups !== undefined ? backGroupsArg(n, opts.backGroups) : undefined;
	let conn: RpcConn;
	try {
		conn = await o.dial(inv.peerId, inv.addrs, signal);
	} catch (e) {
		if (missed) throw other();
		// if only the relay was in the way, its reason (RF6), also during the waiting time after it (RF17)
		throw callError(CODE.unreachable, relayReason(e) ?? "inviting node unreachable");
	}
	const nowS = Math.floor(Date.now() / 1000);
	// before the own record of `back`: does this node come into the network through this invitation (2.6)?
	noteRole(n);
	if (opts.follow && n.keyTodo.founder) throw founder();
	const first = followsInviter(n, inv.peerId, gone) || opts.follow === true;
	const back = groups && inv.flags & INVITE_MUTUAL ? await backToken(n, inv.peerId, groups, nowS, device) : undefined;
	const backBundle = (r: InviteRecord): TokenBundle => {
		const t = r.redeemed.find((x) => equalBytes(x.peer, inv.peerId))!.tokens.at(-1)!;
		return { token: t.token, ...(t.seal ? { seal: t.seal, rootPqKey: n.inviteRoot!.mldsa!.publicKey } : {}) };
	};
	const args: Value[] = [inv.code];
	if (back) args.push([n.inviteRoot!.rootId, bundleValue(backBundle(back.r))]);
	let got: { rootId: Uint8Array; bundle: TokenBundle; devices: PeerId[] };
	let ref: Uint8Array;
	try {
		let v: Value;
		try {
			v = await invoke(conn, METHOD.invite, args, signal);
		} catch (e) {
			// the connection was being closed ($goaway, e.g. a duplicate after SPEC 5.2): the
			// handler did not run (421); once more over the preferred one (PLANUNG ZBB5)
			if (!isCallError(e, CODE.goingAway)) throw e;
			conn = await o.dial(inv.peerId, inv.addrs, signal);
			v = await invoke(conn, METHOD.invite, args, signal);
		}
		got = answerOf(n, v);
		const key = first && (opts.follow === true || !followsAnother(n, inv.peerId, gone));
		// a node that others came in through never becomes a guest, also not of one it follows already
		const guest = key && !n.keyTodo.founder && (!device || (inv.flags & INVITE_GUEST) !== 0);
		ref = keepForeignToken(n, got.rootId, got.bundle, { peer: inv.peerId, at: Math.floor(Date.now() / 1000), devices: got.devices, ...(key ? { key } : {}), ...(guest ? { guest } : {}), settled: true });
		if (key) followOnly(n, inv.peerId);
		if (guest) n.keyTodo.guest = true;
		saveKeyTodo(dirname(n.path), n.keyTodo);
		if (device) await addDevice(n, inv.peerId, got.rootId, got.bundle.rootPqKey);
	} catch (e) {
		if (back?.fresh) {
			revokeRedemptions(n, back.r, () => true);
			storeInviteRecord(dirname(n.path), back.r, nowS);
		}
		throw e;
	}
	const { rootId, bundle, devices } = got;
	refreshKnownPeers(n);
	// other connections to A may be there already, e.g. a direct one (PLANUNG CI45)
	const others = [...(n.conns?.() ?? [])].filter((c) => c !== conn && c.peer && equalBytes(c.peer, inv.peerId));
	presentHeld(n, others, bundle);
	if (back) {
		// A may call at once: the counter-token counts as presented by A (EL15, IC4)
		const b = backBundle(back.r);
		if (addToken(n.authorizer, inv.peerId, b) === "ok" && n.rpc.access) storePut(n.rpc.access.store, b);
		for (const c of [conn, ...others]) admitIfTokens(c);
	}
	void fetchTokens(conn).catch(() => {}); // it shows its own only now
	// only now does this node follow the one that invited it (2.6)
	n.onAccepted?.(conn);
	return { conn, peer: inv.peerId, rootId, ref, bundle, back: back !== undefined, device, devices };
}
