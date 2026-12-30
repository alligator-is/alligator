/**
 * Redeeming at A (EL9–EL15, step 4c.4): arguments and brakes of `$invite`, the hook that
 * answers it, and revoking or forgetting redemptions.
 */

import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleFromValue, bundleValue } from "./access.ts";
import { audit } from "./audit.ts";
import { checkForeignToken, revokeBy, tokenRef, type TokenBundle } from "./authorizer.ts";
import { tokenEndOf, tokenRevocationIds } from "./biscuit.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { encodeValue, type Value } from "./cbor.ts";
import type { PeerId } from "./identity.ts";
import { INVITE_CODE_LEN, INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, inviteCodeHash } from "./invite.ts";
import { heldDir, keepForeignToken, loadHeldFrom, type NodeSetup, removeHeld } from "./node.ts";
import { addRevocation, revocationsSince, revokedIds } from "./revocations.ts";
import { signRevocation } from "./roots.ts";
import { callError, type InviteHook } from "./rpc.ts";
import { INVITE_DIR, issueInviteToken } from "./invites.ts";
import { bad, MAX_INVITE_DEVICES, type InviteRedemption, type RedemptionToken, type InviteRecord, inviteRecordId, decodeInviteRecord, saveInviteRecord, loadInviteRecords, inviteRecordDone, renewedFor } from "./invite-records.ts";
import { noteFounder } from "./key-todo.ts";
import { isExcluded } from "./renewals.ts";
import { INVITE_CONFIRM_MS, type InvitePending, inviteLocked, waitConfirm } from "./invite-confirm.ts";
import { ownDevices, addDevice } from "./invite-devices.ts";
import { refreshChanged } from "./invite-regroup.ts";

// ---------------------------------------------------------------------------
// Redeeming at A: $invite (EL9–EL12, step 4c.4)

/** Brakes of `$invite` (EL11, SPEC 9.2): fixed, not in `limits`. */
export const INVITE_LIMITS = {
	/** failed attempts per IPv4 address, IPv6 /64 or relay peer (a valid code still goes through, RF5, IW7) … */
	failures: 5,
	/** … within this window (ms), then 429 until it ends */
	windowMs: 600_000,
	/** redemptions at the same time in the node, and at each relay on its own */
	concurrent: 4,
	/** attempts with a valid code per minute in the node, and at each relay on its own */
	perMinute: 60,
	/** CBOR size of the arguments without `back` */
	args: 32,
	/** with `back` (token, seal and root-pq-key in profile pq) */
	argsBack: 12_288,
} as const;

/** The one text of every refusal (EL10): no oracle, the reason is only in the audit log. */
export const INVITE_REFUSED = "invite";
/** Text of 429 (EL11). */
export const INVITE_TOO_MANY = "too many invite attempts";

/** Redemptions running and attempts in this minute. */
export type InviteShare = { running: number; minute: { start: number; n: number } };
/** Failed attempts per source; the share of the node and one of its own per relay (RF5). */
export type InviteBrake = { fails: Map<string, { start: number; n: number }>; shares: Map<string, InviteShare> };

/** The empty brake of a node. */
export function createInviteBrake(): InviteBrake {
	return { fails: new Map(), shares: new Map() };
}

/**
 * Removes what brakes nothing any more (13.3): failed attempts whose window is over and shares
 * without a running redemption whose minute is over. Whoever is braked now stays braked.
 */
export function sweepInviteBrake(b: InviteBrake, now = Date.now()): void {
	for (const [k, f] of b.fails) if (now - f.start >= INVITE_LIMITS.windowMs) b.fails.delete(k);
	for (const [k, s] of b.shares) if (s.running === 0 && now - s.minute.start >= 60_000) b.shares.delete(k);
}

/** The counter-token of `back` (EL15, PLANUNG IC1): root ID of B's invitation root and token. */
export type InviteBack = { rootId: Uint8Array; bundle: TokenBundle };

/**
 * Checks the arguments of `$invite` (EL10, EL11, IC1): `[code: bstr .size 16, ? back:
 * [root-id, token-result]]`. The same messages in TS, Go and Rust (11.1).
 */
export function inviteArgs(args: Value[]): { code: Uint8Array; back?: InviteBack } {
	if (args.length < 1 || args.length > 2) throw bad("[code, ? back]");
	if (encodeValue(args).length > (args.length > 1 ? INVITE_LIMITS.argsBack : INVITE_LIMITS.args)) throw bad("arguments too large");
	const code = args[0];
	if (!(code instanceof Uint8Array) || code.length !== INVITE_CODE_LEN) throw bad(`code must be ${INVITE_CODE_LEN} bytes`);
	if (args.length === 1) return { code };
	const b = args[1];
	const bundle = Array.isArray(b) && b.length === 2 && b[0] instanceof Uint8Array ? bundleFromValue(b[1]!) : undefined;
	if (!bundle) throw bad("back must be [root-id, token-result]");
	return { code, back: { rootId: (b as Value[])[0] as Uint8Array, bundle } };
}

/** The record of an invitation by its code hash; undefined if there is none. */
function recordOf(dir: string, id: string, hash: Uint8Array): InviteRecord | undefined {
	try {
		const r = decodeInviteRecord(new Uint8Array(readFileSync(join(dir, INVITE_DIR, id))));
		return timingSafeEqual(r.codeHash, hash) ? r : undefined;
	} catch {
		return undefined;
	}
}

/** What `peer` got for this invitation, as long as it is valid. */
const redeemedBy = (r: InviteRecord, peer: PeerId, nowS: number) => r.redeemed.find((x) => equalBytes(x.peer, peer) && x.until > nowS && x.tokens.length > 0);

/** Would `peer` get a token for this code now, confirmation aside (RF5)? A used or expired one counts as wrong. */
function redeemable(dir: string, id: string, hash: Uint8Array, peer: PeerId, now: number): boolean {
	const r = recordOf(dir, id, hash);
	const nowS = Math.floor(now / 1000);
	return !!r && ((r.expires > nowS && r.uses > 0) || !!redeemedBy(r, peer, nowS));
}

/** Options of the `$invite` handler; tests shorten the wait. */
export type InviteHookOptions = { now?: () => number; confirmMs?: number };

/**
 * The handler of `$invite` for a node with `invite` (EL9–EL11, EL13–EL15, EL19): order
 * arguments, brake, code hash, expiry, uses, excluded, `back`, confirmation, issue. The same
 * peer gets its token again without a new use while the record exists. Checks and issuing of
 * one invitation run one after the other, so of two with `uses: 1` exactly one wins; the wait
 * for a human runs outside, and after it the record is checked again. An invitation that
 * somebody redeemed who is excluded from the network, or is to be, is closed: that one knows
 * its text and could come back with a new key pair (2.6).
 */
export function createInviteHook(n: NodeSetup, o: InviteHookOptions = {}): InviteHook {
	const now = o.now ?? Date.now;
	const confirmMs = o.confirmMs ?? INVITE_CONFIRM_MS;
	const dir = dirname(n.path);
	const brake = n.inviteBrake;
	const locked = <T>(id: string, f: () => Promise<T>): Promise<T> => inviteLocked(n.inviteWaiting, id, f);
	const log = (peer: PeerId, detail: string) => {
		if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail });
	};
	const tooMany = (peer: PeerId) => {
		log(peer, "rate");
		return callError(CODE.tooMany, INVITE_TOO_MANY);
	};
	// excluded from the network, or waiting for the next key to be: then only an invitation made after that is for it (2.6)
	const out = (r: InviteRecord, p: PeerId) => isExcluded(n.keys.ring, p) || n.keyTodo.peers.some((x) => x.state !== "done" && equalBytes(x.peer, p) && r.created * 1000 <= x.since);
	return async ({ peer, from, args, signal }) => {
		const { code, back } = inviteArgs(args);
		const t = now();
		const f = brake.fails.get(from);
		if (f && t - f.start >= INVITE_LIMITS.windowMs) brake.fails.delete(from);
		const hash = inviteCodeHash(code);
		const id = toHex(hash.subarray(0, 8));
		// everyone behind an address or a relay is one source: the wrong codes of one must not lock
		// out the valid code of another, nor use up the share of the node (RF5, PLANUNG IW7)
		const valid = redeemable(dir, id, hash, peer, t);
		const failed = () => {
			const e = brake.fails.get(from);
			if (e) e.n++;
			else brake.fails.set(from, { start: t, n: 1 });
		};
		if (!valid) {
			if ((brake.fails.get(from)?.n ?? 0) >= INVITE_LIMITS.failures) throw tooMany(peer);
			failed(); // at once, so that many at the same time are not more either
		}
		const relay = from.startsWith("relay:") ? from : "";
		const share: InviteShare = (valid ? brake.shares.get(relay) : undefined) ?? { running: 0, minute: { start: 0, n: 0 } };
		if (valid) {
			brake.shares.set(relay, share);
			if (share.running >= INVITE_LIMITS.concurrent) throw tooMany(peer);
			if (t - share.minute.start >= 60_000) share.minute = { start: t, n: 0 };
			if (share.minute.n >= INVITE_LIMITS.perMinute) throw tooMany(peer);
			share.minute.n++;
		}
		const refuse = (reason: string) => {
			if (valid) failed();
			log(peer, reason);
			return callError(CODE.forbidden, INVITE_REFUSED);
		};
		const root = n.inviteRoot!;
		const result = (tok: { token: Uint8Array; seal?: Uint8Array }) => {
			const bundle: TokenBundle = { token: tok.token, ...(tok.seal ? { seal: tok.seal, rootPqKey: root.mldsa!.publicKey } : {}) };
			// the other own devices, so that B reaches them and takes their reports (EL23)
			const devices = ownDevices(dir, peer).slice(0, MAX_INVITE_DEVICES);
			return { value: devices.length ? [root.rootId, bundleValue(bundle), devices] : [root.rootId, bundleValue(bundle)], bundle };
		};
		type Done = { done: { value: Value; bundle: TokenBundle }; device?: InviteBack };
		type Step = Done | { wait: InviteRecord };
		// checks under the lock of the invitation; `confirmed` after a human said yes
		const step = (confirmed: boolean) =>
			locked(id, async (): Promise<Step> => {
				const r = recordOf(dir, id, hash);
				if (!r) throw refuse("unknown");
				const nowS = Math.floor(now() / 1000);
				// without the bit mutual, back is ignored (EL15)
				const b = (r.flags & INVITE_MUTUAL) !== 0 ? back : undefined;
				const device = (r.flags & INVITE_DEVICE) !== 0 ? b : undefined;
				const again = redeemedBy(r, peer, nowS);
				if (again) {
					if (b) keepBack(n, b, id, peer, nowS);
					log(peer, `ok ${id}`);
					return { done: result(again.tokens.at(-1)!), ...(device ? { device } : {}) };
				}
				if (r.expires <= nowS) throw refuse(`expired ${id}`);
				if (r.uses <= 0) throw refuse(`used ${id}`);
				if (out(r, peer) || r.redeemed.some((x) => out(r, x.peer))) {
					r.uses = 0;
					saveInviteRecord(dir, r);
					throw refuse(`closed ${id}`);
				}
				// the groups may have been taken out of node.json since it was created
				const groups = r.groups.filter((g) => n.invite!.groups.includes(g));
				if (groups.length === 0) throw refuse(`scope ${id}`);
				if (b) checkBack(n, b);
				// an own device brings its invitation root (EL23)
				if (r.flags & INVITE_DEVICE && !b) throw bad("device needs back");
				if (r.flags & INVITE_CONFIRM && !confirmed) return { wait: r };
				const issued = await issueInviteToken(root, { holder: peer, groups, ...(r.anywhere ? {} : { node: n.identity.peerId }), validS: r.validS }, nowS);
				const tok = { token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) };
				r.uses--;
				r.redeemed.push({ peer: peer.slice(), time: nowS, until: nowS + r.validS, tokens: [tok] });
				saveInviteRecord(dir, r);
				// somebody came into the network through this node: it never becomes a guest (2.6)
				noteFounder(dir, n.keyTodo);
				if (b) keepBack(n, b, id, peer, nowS);
				log(peer, `ok ${id}`);
				return { done: result(tok), ...(device ? { device } : {}) };
			});
		// the roots are swapped outside the lock of the record (EL23)
		const finish = async (s: Done) => {
			if (s.device) await addDevice(n, peer, s.device.rootId, s.device.bundle.rootPqKey);
			return s.done;
		};
		share.running++;
		try {
			const first = await step(false);
			if ("done" in first) return await finish(first);
			const r = first.wait;
			const p: InvitePending = { id, peer: peer.slice(), label: r.label, groups: r.groups, since: now() };
			if (!(await waitConfirm(n.inviteWaiting, p, confirmMs, signal))) throw refuse(`declined ${id}`);
			const second = await step(true);
			if ("done" in second) return await finish(second);
			throw refuse(`declined ${id}`);
		} finally {
			share.running--;
		}
	};
}

/** Checks `back` like admin.tokens.put with a root ID (EL15, EL16): holder = A. */
function checkBack(n: NodeSetup, back: InviteBack): void {
	let res: string;
	try {
		res = checkForeignToken(n.authorizer, back.rootId, n.identity.peerId, back.bundle);
	} catch {
		res = "root";
	}
	if (res !== "ok") throw bad(`back rejected: ${res}`);
}

/**
 * Keeps the checked counter-token of `peer` in `held/` with `.root` (EL15), one per redemption: a new one
 * takes the place of the one before. `.from` binds it to the peer that gave it, so that it takes nobody
 * else's place among the 8 of a connection (PLANUNG IW3). One that is there already for another reason
 * stays as it is.
 */
function keepBack(n: NodeSetup, back: InviteBack, id: string, peer: PeerId, nowS: number): void {
	checkBack(n, back);
	const dir = heldDir(n.path);
	const ref = tokenRef(back.bundle.token);
	const bound = loadHeldFrom(dir, ref);
	if (n.held.some((x) => equalBytes(tokenRef(x.token), ref)) && !bound?.back) return;
	for (const b of [...n.held]) {
		const old = tokenRef(b.token);
		const from = loadHeldFrom(dir, old);
		if (from?.back !== id || !equalBytes(from.peer, peer) || equalBytes(old, ref)) continue;
		removeHeld(dir, old);
		n.held.splice(n.held.indexOf(b), 1);
	}
	keepForeignToken(n, back.rootId, back.bundle, { peer: peer.slice(), at: nowS, back: id });
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
	return d === 0;
}

/**
 * Revokes the tokens of the redemptions `which` of a record with the invitation root (EL18):
 * one entry per token (`seq` after the highest of the root, `until` = expiry of the
 * redemption), taken over at once, then the redemptions leave the record and the invitation is
 * closed: who was revoked still knows the code, and a new peer ID costs nothing (PLANUNG IW4).
 * Returns the number of entries.
 */
export function revokeRedemptions(n: NodeSetup, r: InviteRecord, which: (x: InviteRedemption) => boolean): number {
	if (!n.inviteRoot || !n.rpc.revocations) return 0;
	let count = 0;
	for (const x of r.redeemed.filter(which)) count += revokeTokens(n, x.tokens, x.until);
	const left = r.redeemed.filter((x) => !which(x));
	if (left.length < r.redeemed.length) r.uses = 0;
	r.redeemed = left;
	return count;
}

/**
 * Revokes these tokens of the invitation root at once, those that are not revoked yet: one entry each (`seq`
 * after the highest of the root, `until` as given). Returns the number of entries.
 */
export function revokeTokens(n: NodeSetup, tokens: RedemptionToken[], until: number): number {
	const root = n.inviteRoot;
	const store = n.rpc.revocations;
	if (!root || !store || tokens.length === 0) return 0;
	const known = new Set(revokedIds(store).map(toHex));
	let seq = revocationsSince(store, root.rootId, 0).maxSeq ?? 0;
	let count = 0;
	for (const t of tokens) {
		let ids: Uint8Array[];
		try {
			ids = tokenRevocationIds(t.token);
		} catch {
			continue;
		}
		if (known.has(toHex(ids[0]!))) continue;
		const res = addRevocation(store, signRevocation(root, ++seq, ids[0]!, until));
		if (res.result === "ok") revokeBy(n.authorizer, [res.revocation!]);
		count++;
	}
	return count;
}

/** So many tokens a redemption keeps; an older one that still holds is revoked (SPEC 2, PLANUNG GR1). */
export const MAX_REDEMPTION_TOKENS = 4;

/**
 * Gives a redemption a new token (EL17): it keeps those that have not ended, so that a revocation hits them
 * all. Returns the number of revocation entries for older ones, of which there were too many.
 */
export function addRedemptionToken(n: NodeSetup, d: InviteRedemption, tok: RedemptionToken, nowS: number): number {
	const left = d.tokens.filter((t) => !ended(t.token, nowS));
	const old = left.splice(0, Math.max(0, left.length + 1 - MAX_REDEMPTION_TOKENS));
	d.tokens = [...left, tok];
	return revokeTokens(n, old, d.until);
}

/** Does the token certainly hold no more? */
function ended(token: Uint8Array, nowS: number): boolean {
	try {
		return (tokenEndOf(token) ?? Infinity) <= nowS;
	} catch {
		return false;
	}
}

/** Writes the record back, or deletes it when it is done (EL19). */
export function storeInviteRecord(dir: string, r: InviteRecord, nowS: number): void {
	if (inviteRecordDone(r, nowS)) rmSync(join(dir, INVITE_DIR, inviteRecordId(r)), { force: true });
	else saveInviteRecord(dir, r);
}

/** Redemptions of a peer, for admin.privacy.export (EL19): `{id, label, time, until, ? groups}`. */
export function inviteRedemptionsOf(dir: string, peer: PeerId): Value[] {
	const out: Value[] = [];
	for (const r of loadInviteRecords(dir)) {
		for (const x of r.redeemed) {
			if (equalBytes(x.peer, peer)) out.push({ id: inviteRecordId(r), label: r.label, time: x.time, until: x.until, ...(x.groups ? { groups: x.groups } : {}) });
		}
	}
	return out;
}

/**
 * Deletion for admin.privacy.delete (EL19): the peer's redemptions leave the records,
 * their tokens are revoked first; with `via` also all that were renewed for this own device (EL24).
 * With `of` only those renewed for that own device (PLANUNG GR1). Returns `[redemptions, revocations]`.
 */
export async function forgetInviteRedemptions(n: NodeSetup, peer: PeerId, via = false, of?: PeerId): Promise<[number, number]> {
	const dir = dirname(n.path);
	const nowS = Math.floor(Date.now() / 1000);
	let found = 0;
	let revoked = 0;
	for (const { codeHash } of loadInviteRecords(dir)) {
		const id = toHex(codeHash.subarray(0, 8));
		await inviteLocked(n.inviteWaiting, id, async () => {
			const r = recordOf(dir, id, codeHash);
			if (!r || (of && !renewedFor(r, of))) return;
			const all = via && renewedFor(r, peer);
			const k = r.redeemed.filter((x) => all || equalBytes(x.peer, peer)).length;
			if (k === 0) return;
			found += k;
			revoked += revokeRedemptions(n, r, (x) => all || equalBytes(x.peer, peer));
			storeInviteRecord(dir, r, nowS);
		});
	}
	if (found) refreshChanged(n);
	return [found, revoked];
}
