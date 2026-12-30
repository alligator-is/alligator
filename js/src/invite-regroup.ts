/**
 * Other groups for a single redemption (SPEC 2, PLANUNG GR1): `admin.invites.regroup` at the inviting
 * node A, and `node.invite.changed`, with which A tells the peer B to ask for its new token. Same
 * behaviour as go/invite_regroup.go and rust/src/invite_regroup.rs.
 */
import { dirname } from "node:path";
import { storePut } from "./access.ts";
import { audit } from "./audit.ts";
import { addToken, type TokenBundle, tokenRef } from "./authorizer.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import type { PeerId } from "./identity.ts";
import { INVITE_DEVICE, MAX_INVITE_GROUPS } from "./invite.ts";
import { inviteLocked } from "./invite-confirm.ts";
import { inviterOf, ownDevices } from "./invite-devices.ts";
import { bad, type InviteRedemption, isName, loadInviteRecords, recordArg, redemptionGroups, saveInviteRecord } from "./invite-records.ts";
import { addRedemptionToken, revokeTokens } from "./invite-redeem.ts";
import { renewHeldInvites } from "./invite-renew.ts";
import { issueInviteToken } from "./invites.ts";
import { heldDir, loadHeldFrom, type NodeSetup } from "./node.ts";
import { callError, invokeName, type RpcConn, type ServiceMethod } from "./rpc.ts";

/** Name of the method with which A tells B that its groups were changed (ID 98). */
export const INVITE_CHANGED = "node.invite.changed";

/** What {@link regroupRedemption} did: the number of revocation entries, whether something is different, and whether a group was taken away. */
export type Regrouped = { count: number; changed: boolean; taken: boolean };

/** The groups for {@link regroupRedemption}: 1 to 4 names, none twice, each in `invite.groups`. */
export function regroupArg(n: NodeSetup, v: Value | undefined): string[] {
	if (!n.invite || !n.inviteRoot) throw bad("invitations are off (no invite in node.json)");
	if (!Array.isArray(v) || v.length === 0 || v.length > MAX_INVITE_GROUPS) throw bad(`args[2]: 1 to ${MAX_INVITE_GROUPS} groups`);
	const groups: string[] = [];
	v.forEach((g, i) => {
		if (!isName(g)) throw bad(`args[2][${i}]: not a valid group name`);
		if (groups.includes(g)) throw bad(`args[2][${i}]: duplicate`);
		if (!n.invite!.groups.includes(g)) throw bad(`args[2][${i}]: scope`);
		groups.push(g);
	});
	return groups;
}

/**
 * Gives the running redemption of `peer` in the record `id` these groups, from {@link regroupArg}: a new
 * token, which counts here at once. If a group is taken away, all tokens before it are revoked first and
 * the invitation is closed, for the peer knows its text. If the new token cannot be kept afterwards, the
 * peer has none, never the old rights.
 */
export async function regroupRedemption(n: NodeSetup, id: string, peer: PeerId, groups: string[], conns: Iterable<RpcConn>, nowS: number): Promise<Regrouped> {
	const dir = dirname(n.path);
	const root = n.inviteRoot!;
	return inviteLocked(n.inviteWaiting, id, async () => {
		const r = recordArg(dir, id);
		if (!r) throw bad("invalid invite record");
		const d = r.redeemed.find((x) => equalBytes(x.peer, peer) && x.until > nowS && x.tokens.length > 0);
		if (!d) throw callError(CODE.notFound, "peer has no running redemption");
		if (r.via) throw bad("renewed for another device: change it there");
		if (r.flags & INVITE_DEVICE || ownDevices(dir).some((p) => equalBytes(p, peer))) throw bad("an own device has all groups");
		const before = redemptionGroups(r, d);
		const taken = before.some((g) => !groups.includes(g));
		if (!taken && groups.length === before.length) return { count: 0, changed: false, taken };
		const issued = await issueInviteToken(root, { holder: peer, groups, ...(r.anywhere ? {} : { node: n.identity.peerId }), validS: r.validS }, nowS);
		let count = 0;
		if (taken) {
			count = revokeTokens(n, d.tokens, d.until);
			r.uses = 0;
		}
		count += addRedemptionToken(n, d, { token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) }, nowS);
		d.until = nowS + r.validS;
		d.groups = groups;
		saveInviteRecord(dir, r);
		if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: `regroup ${id}` });
		refreshChanged(n);
		const b = lastToken(n, d);
		if ([...conns].some((c) => !c.closed && c.peer && equalBytes(c.peer, peer)) && addToken(n.authorizer, peer, b) === "ok" && n.rpc.access) storePut(n.rpc.access.store, b);
		return { count, changed: true, taken };
	});
}

/** The last token of a redemption. */
function lastToken(n: NodeSetup, d: InviteRedemption): TokenBundle {
	const t = d.tokens.at(-1)!;
	return { token: t.token, ...(t.seal ? { seal: t.seal, rootPqKey: n.inviteRoot!.mldsa!.publicKey } : {}) };
}

/**
 * Reads from the records whose groups were changed here: the last token of such a redemption counts as shown
 * on every connection of its peer (8.10), for with the revoked one it could not come and fetch it.
 */
export function refreshChanged(n: NodeSetup, nowS = Math.floor(Date.now() / 1000)): void {
	const a = n.rpc.access;
	if (!a || !n.inviteRoot) return;
	const changed = new Map<string, TokenBundle[]>();
	for (const r of loadInviteRecords(dirname(n.path))) {
		for (const d of r.redeemed) {
			if (!d.groups || d.until <= nowS || d.tokens.length === 0) continue;
			const key = toHex(d.peer);
			changed.set(key, [...(changed.get(key) ?? []), lastToken(n, d)]);
		}
	}
	a.changed = changed;
}

/** The tokens with changed groups that `peer` has not named in the HELLO of this connection. */
export function changedFor(n: NodeSetup, peer: PeerId, conn: RpcConn | undefined): TokenBundle[] {
	const all = n.rpc.access?.changed?.get(toHex(peer)) ?? [];
	const shown = conn?.sc.remoteHello?.tokenRefs ?? [];
	return all.filter((b) => !shown.some((r) => r instanceof Uint8Array && equalBytes(r, tokenRef(b.token))));
}

/**
 * Tells the peers on these connections that a token with other groups waits for them. The call says no more
 * than "ask"; an older node does not know it, one that does not answer hears it again on the next connection.
 */
export function tellChanged(n: NodeSetup, conns: Iterable<RpcConn>): void {
	for (const c of conns) {
		if (c.closed || !c.peer || changedFor(n, c.peer, c).length === 0) continue;
		void invokeName(c, INVITE_CHANGED, [], AbortSignal.timeout(10_000)).catch(() => {});
	}
}

/**
 * `node.invite.changed []` (98) at B: every admitted peer may call it, but only a node that invited this one or
 * renewed a token for it is heard. B then asks there for its tokens, also if none is due.
 */
export function inviteChangedMethod(n: NodeSetup, id: number, conns: () => Iterable<RpcConn>): ServiceMethod {
	return {
		name: INVITE_CHANGED,
		id,
		describe: { desc: "the inviting node says that the groups of this node were changed: ask for the new token", args: { t: "tuple", elems: [] }, result: { t: "null" } },
		handler: async (c) => {
			if (c.args.length !== 0) throw bad("[]");
			const peer = c.peer;
			const dir = heldDir(n.path);
			const from = n.held.map((b) => loadHeldFrom(dir, tokenRef(b.token)));
			if (!peer || !from.some((f) => f && (equalBytes(f.peer, peer) || equalBytes(inviterOf(f), peer)))) throw callError(CODE.forbidden, "not your inviting node");
			await renewHeldInvites(n, conns(), new Map(), Date.now(), peer);
			return null;
		},
	};
}
