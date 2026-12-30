/**
 * Renewing invitation tokens (EL17, step 4c.6): node.invite.renew and the renewal of held
 * tokens.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleFromValue, bundleValue, storePut } from "./access.ts";
import { audit } from "./audit.ts";
import { addToken, checkForeignToken, tokenRef, type TokenBundle } from "./authorizer.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import type { PeerId } from "./identity.ts";
import { type HeldFrom, heldDir, keepForeignToken, loadHeldFrom, loadHeldRoot, type NodeSetup, removeHeld } from "./node.ts";
import { inspectToken, tokenExpiry } from "./roots.ts";
import { callError, invoke, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { INVITE_DIR, issueInviteToken } from "./invites.ts";
import { bad, MAX_INVITE_DEVICES, type InviteRecord, type InviteRedemption, inviteRecordId, decodeInviteRecord, saveInviteRecord, loadInviteRecords, redemptionGroups } from "./invite-records.ts";
import { inviteLocked } from "./invite-confirm.ts";
import { ownDevices, fromGroup, inviterOf, refreshKnownPeers, devicesArg, renewForDevice } from "./invite-devices.ts";
import { addRedemptionToken } from "./invite-redeem.ts";
import { changedFor, refreshChanged } from "./invite-regroup.ts";
import { presentHeld } from "./held-watch.ts";

// ---------------------------------------------------------------------------
// Renewing (EL17, step 4c.6)

/** Name and description of `node.invite.renew` (ID 66, PLANUNG EL17, IR1). */
export const INVITE_RENEW = "node.invite.renew";
/**
 * Description of `node.invite.renew` for `$describe` (7.2): argument `[? token-ref]`,
 * result `[root-id, token-result, ? devices]`.
 */
export const INVITE_RENEW_DESCRIBE: { [key: string]: Value } = {
	desc: "renews the caller's token of an invitation in the last third of its validity",
	args: { t: "tuple", elems: [{ t: "bytes", opt: true, desc: "token-ref" }] },
	result: { t: "tuple", elems: [{ t: "bytes", desc: "root-id" }, { t: "array", desc: "token-result" }, { t: "array", items: { t: "bytes" }, opt: true, desc: "devices" }] },
};

/** Is `until − now` at most a third of `validS` (EL17)? */
export const inviteRenewDue = (until: number, validS: number, nowS: number) => (until - nowS) * 3 <= validS;

/** Options of `node.invite.renew`; tests move the clock. */
export type InviteRenewOptions = { now?: () => number };

/**
 * `node.invite.renew [? token-ref]` (EL17, PLANUNG IR1–IR4): for every admitted peer without
 * a right, only on nodes with `invite`. The caller needs a redemption in a record that is
 * not over, with the given token (or, without `token-ref`, the due one that ends first),
 * and at most a third of `valid-s` left; otherwise `403` (`no redemption`, `not due`). Who names one
 * that is not the last of its redemption gets the last: the answer was lost, or the groups were
 * changed (PLANUNG GR1). The new token has the groups of the redemption, the same checks and a new
 * expiry; the redemption keeps all that have not ended, so a revocation hits them. Like `$invite`,
 * the new token counts as presented.
 */
export function inviteRenewMethod(n: NodeSetup, id: number, o: InviteRenewOptions = {}): ServiceMethod {
	const now = o.now ?? Date.now;
	const dir = dirname(n.path);
	return {
		name: INVITE_RENEW,
		id,
		describe: INVITE_RENEW_DESCRIBE,
		handler: async (c) => {
			const [ref] = c.args;
			if (c.args.length > 1 || (ref !== undefined && !(ref instanceof Uint8Array && ref.length === 16))) throw bad("[? token-ref]");
			const peer = c.peer;
			const root = n.inviteRoot;
			if (!peer || !root) throw callError(CODE.forbidden, "no redemption");
			const nowS = () => Math.floor(now() / 1000);
			// without token-ref: the due redemption that ends first, else any (then 403 not due)
			const found = loadInviteRecords(dir)
				.map((r) => ({ r, d: redemptionOf(r, peer, nowS(), ref instanceof Uint8Array ? ref : undefined) }))
				.filter((x) => x.d)
				.sort((a, b) => Number(inviteRenewDue(b.d!.until, b.r.validS, nowS())) - Number(inviteRenewDue(a.d!.until, a.r.validS, nowS())) || a.d!.until - b.d!.until)[0];
			const devices = ownDevices(dir, peer).slice(0, MAX_INVITE_DEVICES);
			const answer = (bundle: TokenBundle): Value => {
				if (addToken(n.authorizer, peer, bundle) === "ok" && n.rpc.access) storePut(n.rpc.access.store, bundle);
				return devices.length ? [root.rootId, bundleValue(bundle), devices] : [root.rootId, bundleValue(bundle)];
			};
			if (!found) {
				// a token of another own device (EL24); one with changed groups goes first, for it is newer (GR1)
				if (ref instanceof Uint8Array) return answer(changedFor(n, peer, c.conn)[0] ?? (await renewForDevice(n, peer, ref, nowS())));
				throw callError(CODE.forbidden, "no redemption");
			}
			return answer(await renewRedemption(n, inviteRecordId(found.r), peer, nowS, ref instanceof Uint8Array ? { ref } : {}));
		},
	};
}

/**
 * A new token for the redemption of `peer` in the record `rid`, with its groups, as far as the node
 * still gives them, and the same checks. If it is not due yet: `403 not due`, or with `again` its last
 * token. If `ref` is an earlier one, the last as well.
 */
export async function renewRedemption(n: NodeSetup, rid: string, peer: PeerId, nowS: () => number, o: { ref?: Uint8Array; again?: boolean } = {}): Promise<TokenBundle> {
	const dir = dirname(n.path);
	const root = n.inviteRoot!;
	return inviteLocked(n.inviteWaiting, rid, async () => {
		const none = () => callError(CODE.forbidden, "no redemption");
		let r: InviteRecord;
		try {
			r = decodeInviteRecord(new Uint8Array(readFileSync(join(dir, INVITE_DIR, rid))));
		} catch {
			throw none();
		}
		const t = nowS();
		const d = redemptionOf(r, peer, t, o.ref);
		if (!d) throw none();
		const bundle = (x: { token: Uint8Array; seal?: Uint8Array }): TokenBundle => ({ token: x.token, ...(x.seal ? { seal: x.seal, rootPqKey: root.mldsa!.publicKey } : {}) });
		const last = d.tokens.at(-1)!;
		if (o.ref && !equalBytes(tokenRef(last.token), o.ref)) return bundle(last);
		if (!inviteRenewDue(d.until, r.validS, t)) {
			if (o.again) return bundle(last);
			throw callError(CODE.forbidden, "not due");
		}
		const groups = redemptionGroups(r, d).filter((g) => n.invite!.groups.includes(g));
		if (groups.length === 0) throw none();
		const issued = await issueInviteToken(root, { holder: peer, groups, ...(r.anywhere ? {} : { node: n.identity.peerId }), validS: r.validS, ...(r.via ? { via: r.via } : {}) }, t);
		const tok = { token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) };
		addRedemptionToken(n, d, tok, t);
		d.until = t + r.validS;
		saveInviteRecord(dir, r);
		if (d.groups) refreshChanged(n);
		if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: `renew ${rid}` });
		return bundle(tok);
	});
}

/** The redemption of `peer` in a record that is not over, with the token `ref` if one is given. */
const redemptionOf = (r: InviteRecord, peer: PeerId, nowS: number, ref?: Uint8Array): InviteRedemption | undefined =>
	r.redeemed.find((d) => equalBytes(d.peer, peer) && d.until > nowS && d.tokens.length > 0 && (!ref || d.tokens.some((t) => equalBytes(tokenRef(t.token), ref))));

/**
 * Renews own tokens of invitations at B (EL17, PLANUNG IR5, IR6): every token in `held/`
 * with `held/<ref>.from` (the inviting node and when the token came) whose remaining time
 * is at most a third of the time it had, if a connection to that node is open; at most once
 * per hour per token. The new token replaces the old one in `held/` and is shown on the open
 * connections. With `only`, a node that says the groups were changed (PLANUNG GR1), it asks there for
 * every token from it, whether due or not. Returns how many were renewed.
 */
export function renewHeldInvites(n: NodeSetup, conns: Iterable<RpcConn>, attempts: Map<string, number>, nowMs = Date.now(), only?: PeerId): Promise<number> {
	// one after the other: two at once would replace the same token
	return inviteLocked(n.inviteWaiting, "held", () => renewHeld(n, [...conns], attempts, nowMs, only));
}

async function renewHeld(n: NodeSetup, conns: RpcConn[], attempts: Map<string, number>, nowMs: number, only?: PeerId): Promise<number> {
	const dir = heldDir(n.path);
	const nowS = Math.floor(nowMs / 1000);
	let renewed = 0;
	for (const b of [...n.held]) {
		const ref = tokenRef(b.token);
		const key = toHex(ref);
		const from = loadHeldFrom(dir, ref);
		const rootId = loadHeldRoot(dir, ref);
		if (!from || !rootId || (only && !equalBytes(from.peer, only) && !equalBytes(inviterOf(from), only))) continue;
		let expiry: number | undefined;
		try {
			expiry = tokenExpiry(await inspectToken(b.token, rootId))?.getTime();
		} catch {
			continue;
		}
		if (expiry === undefined) continue;
		const e = Math.floor(expiry / 1000);
		if (!only && (e <= nowS || !inviteRenewDue(e, e - from.at, nowS))) continue;
		if (!only && nowMs - (attempts.get(key) ?? -Infinity) < INVITE_RENEW_RETRY_MS) continue;
		// first the inviting node, then its other own devices (EL24); a counter-token only who gave it
		const open = conns.filter((c) => !c.closed && c.peer && (!only || equalBytes(c.peer, only)));
		const candidates = (from.back ? [from.peer] : fromGroup(from)).flatMap((p) => open.filter((c) => equalBytes(c.peer!, p)));
		if (candidates.length === 0) continue;
		attempts.set(key, nowMs);
		for (const conn of candidates) {
			try {
				const v = await invoke(conn, METHOD_INVITE_RENEW, [ref], AbortSignal.timeout(10_000));
				const a = Array.isArray(v) && (v.length === 2 || v.length === 3) && v[0] instanceof Uint8Array ? v : undefined;
				const nb = a ? bundleFromValue(a[1]!) : undefined;
				if (!a || !nb) continue;
				// another device issues with its own root
				const newRoot = a[0] as Uint8Array;
				if (equalBytes(conn.peer!, from.peer) && !equalBytes(newRoot, rootId)) continue;
				if (checkForeignToken(n.authorizer, newRoot, n.identity.peerId, nb) !== "ok") continue;
				// this node has it already, perhaps for another invitation: then the asked one stays
				if (n.held.some((x) => equalBytes(tokenRef(x.token), tokenRef(nb.token)))) continue;
				const devices = devicesArg(a[2]);
				const inviter = equalBytes(conn.peer!, inviterOf(from)) ? {} : { inviter: inviterOf(from) };
				const next: HeldFrom = from.back
					? { peer: from.peer, at: nowS, back: from.back }
					: { peer: conn.peer!.slice(), at: nowS, devices, ...(from.lost ? { lost: from.lost } : {}), ...(from.key ? { key: true } : {}), ...(from.guest ? { guest: true } : {}), settled: true, ...inviter };
				keepForeignToken(n, newRoot, nb, next);
				removeHeld(dir, ref);
				const i = n.held.findIndex((x) => equalBytes(tokenRef(x.token), ref));
				if (i >= 0) n.held.splice(i, 1);
				attempts.delete(key);
				refreshKnownPeers(n);
				presentHeld(n, conns.filter((c) => c !== conn), nb);
				renewed++;
				break;
			} catch {
				// refused or gone: the next one, otherwise again in an hour at the earliest
			}
		}
	}
	return renewed;
}

/** At most one attempt per token and hour (EL17). */
export const INVITE_RENEW_RETRY_MS = 3_600_000;
/** How often a running node looks for due tokens. */
export const INVITE_RENEW_CHECK_MS = 600_000;
/** ID of `node.invite.renew` (EL21). */
export const METHOD_INVITE_RENEW = 66;
